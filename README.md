# Perstrive Monitor

Live monitoring dashboard for Perstrive concrete coating Meta Ads accounts.
Shows CPL status, sparkline trends, and alerts for accounts going off-track.

## Quick Start

```bash
cd perstrive-dashboard
cp .env.example .env
# Edit .env — set META_ACCESS_TOKEN and DASHBOARD_PASSWORD
chmod 600 .env
npm install
npm start
# Open http://localhost:3800
```

## Architecture

```
server.js         Express app — serves API + frontend, runs scheduled poller
poller.js         Fetches daily insights from Meta Graph API, stores in SQLite
alerts.js         Computes green/yellow/red status per account based on CPL targets
config-loader.js  Reads clients.yaml, supports hot-reload on file change
db.js             SQLite layer (better-sqlite3), stores daily_snapshots + poll_runs
public/           Static frontend — dark-mode dashboard with sparklines
clients.yaml      Client account list (hand-edited, version-controlled)
```

## Managing Clients

Edit `clients.yaml` to add, remove, or pause clients:

```yaml
clients:
  - name: "New Client Name"
    ad_account_id: "act_XXXXXXXXXXXXX"
    cpl_target: 35.00          # CPL threshold for alerts
    status: active             # active | paused | churned
    # conversion_event: lead   # optional, default: auto-detect
```

**Status values:**
- `active` — monitored and shown on dashboard
- `paused` — hidden from dashboard, data not polled
- `churned` — hidden from dashboard, kept for records

After editing, the config auto-reloads on the next poll cycle, or hit:
```bash
curl -X POST http://localhost:3800/api/reload -H 'Cookie: session=YOUR_TOKEN'
```

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `META_ACCESS_TOKEN` | Yes | — | Meta API token (from Pipeboard or System User) |
| `DASHBOARD_PASSWORD` | Yes | `perstrive` | Password for the dashboard login |
| `PORT` | No | `3800` | HTTP server port |
| `POLL_CRON` | No | `0 * * * *` | Cron expression for poll schedule |
| `META_API_VERSION` | No | `v21.0` | Meta Graph API version |

## Alert Logic

| Status | Condition |
|--------|-----------|
| **Green** | CPL within 15% of target |
| **Yellow** | CPL 15–30% above target for 2+ consecutive days |
| **Red** | CPL 30%+ above target for 2+ days, or no leads for 24+ hours |

Each alert includes a plain-English reason explaining what's happening
(e.g., "CPL $52 is 48% above $35 target for 3 consecutive days — likely creative fatigue").

## API Endpoints

| Endpoint | Auth | Description |
|----------|------|-------------|
| `GET /api/health` | No | Health check — poller status, uptime |
| `GET /api/overview` | Yes | All accounts with status + sparkline data |
| `GET /api/account/:id` | Yes | Single account detail with daily breakdown |
| `POST /api/reload` | Yes | Reload clients.yaml |
| `POST /api/poll` | Yes | Trigger manual poll |
| `POST /api/auth` | No | Login (body: `{"password": "..."}`) |
| `GET /api/auth/check` | No | Check if session is valid |

## Deployment (Contabo VPS with nginx + pm2)

### 1. Upload code to VPS

```bash
rsync -avz --exclude node_modules --exclude .env --exclude data/ \
  ./perstrive-dashboard/ root@YOUR_VPS_IP:/var/www/perstrive-dashboard/
```

### 2. Install on VPS

```bash
ssh root@YOUR_VPS_IP
cd /var/www/perstrive-dashboard
cp .env.example .env
nano .env   # Set META_ACCESS_TOKEN, DASHBOARD_PASSWORD
chmod 600 .env
npm install --production
```

### 3. Run with pm2

```bash
npm install -g pm2
cd /var/www/perstrive-dashboard
pm2 start server.js --name perstrive
pm2 save
pm2 startup   # follow instructions to enable boot persistence
```

### 4. nginx reverse proxy

Add to `/etc/nginx/sites-available/perstrive.blendfoldmedia.com`:

```nginx
server {
    listen 80;
    server_name perstrive.blendfoldmedia.com;

    location / {
        proxy_pass http://127.0.0.1:3800;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
```

```bash
ln -s /etc/nginx/sites-available/perstrive.blendfoldmedia.com /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
```

### 5. SSL with Certbot

```bash
apt install certbot python3-certbot-nginx
certbot --nginx -d perstrive.blendfoldmedia.com
```

### 6. DNS

Add an **A record** for `perstrive.blendfoldmedia.com` pointing to your VPS IP in Google Workspace DNS settings.

### 7. Verify

```bash
curl https://perstrive.blendfoldmedia.com/api/health
```

## Rotating the Meta Token

1. Generate a new token in Pipeboard or Meta Business Settings
2. On the VPS: `nano /var/www/perstrive-dashboard/.env` — update `META_ACCESS_TOKEN`
3. `pm2 restart perstrive`

## Extending Later

### Migrating clients.yaml to Airtable
Replace `config-loader.js` to fetch from Airtable API instead of reading YAML.
The rest of the app (poller, alerts, frontend) stays the same — they consume
the same `{ name, ad_account_id, cpl_target, status }` shape.

### Slack alerts when an account flips to red
Add a webhook call in `alerts.js` after computing status. Compare with the
previous status (stored in a simple `status_cache` table in SQLite) and POST
to a Slack webhook URL when the level changes to red.

```js
// In alerts.js, after computeStatus:
if (newLevel === 'red' && previousLevel !== 'red') {
  fetch(process.env.SLACK_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: `🔴 ${name}: ${reason}` }),
  });
}
```
