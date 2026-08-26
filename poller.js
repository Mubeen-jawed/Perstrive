const https = require('https');
const db = require('./db');
const { loadClients } = require('./config-loader');

const API_VERSION = process.env.META_API_VERSION || 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${API_VERSION}`;

const PRIORITY_ACTIONS = [
  'onsite_web_lead',
  'offsite_conversion.fb_pixel_lead',
  'onsite_conversion.lead_grouped',
  'lead',
  'purchase',
];

const FIELDS = 'spend,impressions,clicks,reach,frequency,cpm,cpc,ctr,actions';
const MAX_RETRIES = 4;
const DAILY_WINDOW = 30;

function log(msg) {
  const ts = new Date().toISOString();
  console.log(`[poller ${ts}] ${msg}`);
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 30000 }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 400) {
          reject(new Error(`HTTP ${res.statusCode}: ${data}`));
        } else {
          try { resolve(JSON.parse(data)); }
          catch (e) { reject(new Error(`JSON parse error: ${e.message}`)); }
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
  });
}

async function apiGet(path, params) {
  const token = process.env.META_ACCESS_TOKEN;
  if (!token) throw new Error('META_ACCESS_TOKEN is not set');
  const qs = new URLSearchParams({ ...params, access_token: token }).toString();
  const url = `${GRAPH_BASE}/${path}?${qs}`;

  let lastErr;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await httpGet(url);
    } catch (err) {
      lastErr = err;
      let code = null;
      try {
        const body = JSON.parse(err.message.split(': ').slice(1).join(': '));
        code = body?.error?.code;
      } catch (_) {}
      if ([4, 17, 32, 613].includes(code) && attempt < MAX_RETRIES) {
        const delay = 5000 * attempt;
        log(`Rate limited (code ${code}), retry in ${delay}ms...`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function extractLeads(actions, conversionEvent) {
  if (!actions) return 0;
  const byType = {};
  for (const a of actions) {
    if (a.action_type && a.value) byType[a.action_type] = parseFloat(a.value);
  }
  if (conversionEvent && conversionEvent !== 'auto') {
    return byType[conversionEvent] || 0;
  }
  for (const t of PRIORITY_ACTIONS) {
    if (byType[t]) return byType[t];
  }
  return 0;
}

async function fetchDailyInsights(accountId, sinceStr, untilStr) {
  const data = await apiGet(`${accountId}/insights`, {
    level: 'account',
    fields: FIELDS,
    time_range: JSON.stringify({ since: sinceStr, until: untilStr }),
    time_increment: '1',
  });
  return data.data || [];
}

function parseDay(raw, accountId, conversionEvent) {
  const spend = parseFloat(raw.spend || 0);
  const impressions = parseInt(raw.impressions || 0, 10);
  const clicks = parseInt(raw.clicks || 0, 10);
  const reach = parseInt(raw.reach || 0, 10);
  const leads = extractLeads(raw.actions, conversionEvent);
  const cpl = leads > 0 ? spend / leads : null;
  return {
    account_id: accountId,
    date: raw.date_start,
    spend,
    impressions,
    clicks,
    reach,
    leads,
    cpl,
    cpm: parseFloat(raw.cpm || 0),
    cpc: parseFloat(raw.cpc || 0),
    ctr: parseFloat(raw.ctr || 0),
    frequency: raw.frequency != null && raw.frequency !== '' ? parseFloat(raw.frequency) : null,
    fetched_at: new Date().toISOString(),
  };
}

async function pollAccount(client) {
  const { ad_account_id, conversion_event } = client;
  const now = new Date();
  const today = now.toISOString().split('T')[0];
  const since = new Date(now);
  since.setDate(since.getDate() - DAILY_WINDOW);
  const sinceStr = since.toISOString().split('T')[0];

  const rawDays = await fetchDailyInsights(ad_account_id, sinceStr, today);
  const rows = rawDays.map(r => parseDay(r, ad_account_id, conversion_event));
  if (rows.length > 0) {
    db.upsertBatch(rows);
  }
  return rows.length;
}

async function pollAll() {
  const clients = loadClients();
  const active = clients.filter(c => c.status === 'active');
  log(`Starting poll for ${active.length} active accounts`);

  const runId = db.startPollRun();
  let ok = 0;
  let failed = 0;

  for (const client of active) {
    try {
      const count = await pollAccount(client);
      log(`OK ${client.name} (${client.ad_account_id}): ${count} days`);
      ok++;
    } catch (err) {
      log(`FAIL ${client.name} (${client.ad_account_id}): ${err.message}`);
      failed++;
    }
  }

  const status = failed === 0 ? 'ok' : failed === active.length ? 'error' : 'partial';
  db.finishPollRun(runId, ok, failed, status);
  log(`Poll complete: ${ok} ok, ${failed} failed (${status})`);
  return { ok, failed, status };
}

module.exports = { pollAll, pollAccount, log };
