require('dotenv').config();

const express = require('express');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');
const cron = require('node-cron');
const path = require('path');

const db = require('./db');
const { loadClients, reloadConfig, getDefaults } = require('./config-loader');
const { computeAllStatuses } = require('./alerts');
const { pollAll, log } = require('./poller');

const app = express();
app.use(express.json());
app.use(cookieParser());

const PORT = process.env.PORT || 3800;
const PASSWORD = process.env.DASHBOARD_PASSWORD || 'perstrive';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const POLL_CRON = process.env.POLL_CRON || '0 * * * *';

const sessions = new Set();

function authMiddleware(req, res, next) {
  const token = req.cookies?.session;
  if (token && sessions.has(token)) return next();
  const authHeader = req.headers.authorization;
  if (authHeader) {
    const [scheme, cred] = authHeader.split(' ');
    if (scheme === 'Bearer' && sessions.has(cred)) return next();
  }
  res.status(401).json({ error: 'unauthorized' });
}

app.post('/api/auth', (req, res) => {
  const { password } = req.body || {};
  if (password !== PASSWORD) {
    return res.status(401).json({ error: 'invalid password' });
  }
  const token = crypto.randomBytes(24).toString('hex');
  sessions.add(token);
  res.cookie('session', token, { httpOnly: true, maxAge: 7 * 86400 * 1000, sameSite: 'lax' });
  res.json({ ok: true });
});

app.get('/api/auth/check', (req, res) => {
  const token = req.cookies?.session;
  res.json({ authenticated: !!(token && sessions.has(token)) });
});

app.post('/api/auth/logout', (req, res) => {
  const token = req.cookies?.session;
  if (token) sessions.delete(token);
  res.clearCookie('session');
  res.json({ ok: true });
});

app.get('/api/health', (req, res) => {
  const lastRun = db.getLastPollRun();
  const clients = loadClients();
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    last_poll: lastRun || null,
    active_clients: clients.filter(c => c.status === 'active').length,
    db_accounts: db.getAllAccountIds().length,
  });
});

app.get('/api/overview', authMiddleware, (req, res) => {
  const clients = loadClients();
  const active = clients.filter(c => c.status === 'active');
  const statuses = computeAllStatuses(active);
  const lastRun = db.getLastPollRun();
  const today = new Date().toISOString().split('T')[0];

  let totalSpendToday = 0;
  let totalLeadsToday = 0;
  let totalSpend7d = 0;
  let totalLeads7d = 0;
  let greenCount = 0;
  let yellowCount = 0;
  let redCount = 0;
  let grayCount = 0;

  let totalSpendPrior = 0;
  let totalLeadsPrior = 0;

  const accounts = active.map(client => {
    const id = client.ad_account_id;
    const status = statuses[id] || { level: 'gray', reason: 'No data' };
    const days14 = db.getRecentDays(id, 14);
    const days7 = days14.slice(-7);
    const prior7 = days14.slice(0, Math.max(0, days14.length - 7));
    const todaySnap = db.getTodaySnapshot(id, today);

    const spend7d = days7.reduce((s, d) => s + d.spend, 0);
    const leads7d = days7.reduce((s, d) => s + d.leads, 0);
    const cpl7d = leads7d > 0 ? spend7d / leads7d : null;
    const ctr7d = days7.reduce((s, d) => s + d.impressions, 0) > 0
      ? (days7.reduce((s, d) => s + d.clicks, 0) / days7.reduce((s, d) => s + d.impressions, 0)) * 100
      : null;
    const cpm7d = days7.reduce((s, d) => s + d.impressions, 0) > 0
      ? (spend7d / days7.reduce((s, d) => s + d.impressions, 0)) * 1000
      : null;
    const freq7d = days7.filter(d => d.frequency != null);
    const avgFreq = freq7d.length > 0 ? freq7d.reduce((s, d) => s + d.frequency, 0) / freq7d.length : null;

    const spendPrior = prior7.reduce((s, d) => s + d.spend, 0);
    const leadsPrior = prior7.reduce((s, d) => s + d.leads, 0);
    const cplPrior = leadsPrior > 0 ? spendPrior / leadsPrior : null;

    const cplTrend = days7.map(d => d.cpl);
    const spendTrend = days7.map(d => d.spend);

    const todaySpend = todaySnap?.spend || 0;
    const todayLeads = todaySnap?.leads || 0;
    const todayCpl = todayLeads > 0 ? todaySpend / todayLeads : null;

    totalSpendToday += todaySpend;
    totalLeadsToday += todayLeads;
    totalSpend7d += spend7d;
    totalLeads7d += leads7d;
    totalSpendPrior += spendPrior;
    totalLeadsPrior += leadsPrior;

    if (status.level === 'green') greenCount++;
    else if (status.level === 'yellow') yellowCount++;
    else if (status.level === 'red') redCount++;
    else grayCount++;

    return {
      id,
      name: client.name,
      cpl_target: client.cpl_target,
      status,
      today: { spend: todaySpend, leads: todayLeads, cpl: todayCpl },
      seven_day: { spend: spend7d, leads: leads7d, cpl: cpl7d, ctr: ctr7d, cpm: cpm7d, frequency: avgFreq },
      prior_7d: { spend: spendPrior, leads: leadsPrior, cpl: cplPrior },
      cpl_trend: cplTrend,
      spend_trend: spendTrend,
      last_updated: days7.length > 0 ? days7[days7.length - 1].fetched_at : null,
    };
  });

  const sortOrder = { red: 0, yellow: 1, green: 2, gray: 3 };
  accounts.sort((a, b) => (sortOrder[a.status.level] ?? 9) - (sortOrder[b.status.level] ?? 9));

  res.json({
    generated_at: new Date().toISOString(),
    poller: {
      last_run: lastRun?.finished_at || lastRun?.started_at || null,
      status: lastRun?.status || 'never',
    },
    summary: {
      total_accounts: active.length,
      green: greenCount,
      yellow: yellowCount,
      red: redCount,
      gray: grayCount,
      total_spend_today: totalSpendToday,
      total_leads_today: totalLeadsToday,
      avg_cpl_today: totalLeadsToday > 0 ? totalSpendToday / totalLeadsToday : null,
      total_spend_7d: totalSpend7d,
      total_leads_7d: totalLeads7d,
      avg_cpl_7d: totalLeads7d > 0 ? totalSpend7d / totalLeads7d : null,
      total_spend_prior: totalSpendPrior,
      total_leads_prior: totalLeadsPrior,
      avg_cpl_prior: totalLeadsPrior > 0 ? totalSpendPrior / totalLeadsPrior : null,
    },
    accounts,
  });
});

app.get('/api/account/:id', authMiddleware, (req, res) => {
  const id = req.params.id;
  const clients = loadClients();
  const client = clients.find(c => c.ad_account_id === id);
  if (!client) return res.status(404).json({ error: 'account not found' });

  const days = db.getDailySnapshots(id, 60).reverse();
  const { computeStatus } = require('./alerts');
  const status = computeStatus(client);

  const days3 = days.slice(-3);
  const days7 = days.slice(-7);
  const cpl3d = days3.reduce((s, d) => s + d.leads, 0) > 0
    ? days3.reduce((s, d) => s + d.spend, 0) / days3.reduce((s, d) => s + d.leads, 0)
    : null;
  const cpl7d = days7.reduce((s, d) => s + d.leads, 0) > 0
    ? days7.reduce((s, d) => s + d.spend, 0) / days7.reduce((s, d) => s + d.leads, 0)
    : null;

  res.json({
    account: {
      id,
      name: client.name,
      cpl_target: client.cpl_target,
      status,
    },
    daily: days,
    trend: {
      cpl_3d: cpl3d,
      cpl_7d: cpl7d,
      cpl_target: client.cpl_target,
      cpl_3d_vs_target: cpl3d != null ? ((cpl3d - client.cpl_target) / client.cpl_target) * 100 : null,
      cpl_7d_vs_target: cpl7d != null ? ((cpl7d - client.cpl_target) / client.cpl_target) * 100 : null,
    },
  });
});

app.post('/api/reload', authMiddleware, (req, res) => {
  try {
    const clients = reloadConfig();
    res.json({ ok: true, active: clients.filter(c => c.status === 'active').length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/poll', authMiddleware, async (req, res) => {
  try {
    const result = await pollAll();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

db.getDb();

if (process.env.META_ACCESS_TOKEN) {
  cron.schedule(POLL_CRON, async () => {
    log('Scheduled poll starting...');
    try { await pollAll(); }
    catch (err) { log(`Scheduled poll error: ${err.message}`); }
  });
  log(`Poller scheduled: ${POLL_CRON}`);
} else {
  log('META_ACCESS_TOKEN not set — poller disabled, serving cached data only');
}

app.listen(PORT, () => {
  log(`Perstrive dashboard running on port ${PORT}`);
});
