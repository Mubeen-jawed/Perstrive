const fs = require('fs');
const db = require('./db');

const PRIORITY_ACTIONS = [
  'onsite_web_lead',
  'offsite_conversion.fb_pixel_lead',
  'onsite_conversion.lead_grouped',
  'lead',
  'purchase',
];

function extractLeads(actions) {
  if (!actions || !Array.isArray(actions)) return 0;
  const byType = {};
  for (const a of actions) {
    if (a.action_type && a.value) byType[a.action_type] = parseFloat(a.value);
  }
  for (const t of PRIORITY_ACTIONS) {
    if (byType[t]) return byType[t];
  }
  return 0;
}

function processFile(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  const data = typeof raw.result === 'string' ? JSON.parse(raw.result) : raw;
  const rawRows = [];

  const results = data.results || data;
  const list = Array.isArray(results) ? results : [results];

  for (const acc of list) {
    if (acc.status && acc.status !== 'success') continue;
    const segments = acc.segmented_metrics || acc.data || [];
    if (!segments.length) continue;

    const accountId = acc.account_id || acc.ad_account_id;
    if (!accountId) continue;

    for (const seg of segments) {
      const m = seg.metrics || seg;
      const spend = parseFloat(m.spend || 0);
      const impressions = parseInt(m.impressions || 0);
      const clicks = parseInt(m.clicks || 0);
      const reach = parseInt(m.reach || 0);
      const leads = extractLeads(m.actions);
      const date = seg.period_start || m.date_start || seg.date;

      if (!date) continue;

      rawRows.push({
        account_id: accountId.startsWith('act_') ? accountId : 'act_' + accountId,
        date,
        spend,
        impressions,
        clicks,
        reach,
        leads,
        cpm: parseFloat(m.cpm || 0),
        cpc: parseFloat(m.cpc || 0),
        ctr: parseFloat(m.ctr || 0),
        frequency: m.frequency != null ? parseFloat(m.frequency) : null,
      });
    }
  }

  // Aggregate by account_id + date (handles campaign-level data)
  const grouped = {};
  for (const r of rawRows) {
    const key = `${r.account_id}|${r.date}`;
    if (!grouped[key]) {
      grouped[key] = { ...r };
    } else {
      const g = grouped[key];
      g.spend += r.spend;
      g.impressions += r.impressions;
      g.clicks += r.clicks;
      g.reach += r.reach;
      g.leads += r.leads;
    }
  }

  const rows = Object.values(grouped).map(g => {
    g.cpl = g.leads > 0 ? g.spend / g.leads : null;
    g.cpm = g.impressions > 0 ? (g.spend / g.impressions) * 1000 : 0;
    g.cpc = g.clicks > 0 ? g.spend / g.clicks : 0;
    g.ctr = g.impressions > 0 ? (g.clicks / g.impressions) * 100 : 0;
    g.fetched_at = new Date().toISOString();
    return g;
  });

  return rows;
}

const files = process.argv.slice(2);
let total = 0;
for (const f of files) {
  const rows = processFile(f);
  if (rows.length > 0) {
    db.upsertBatch(rows);
    total += rows.length;
    const accounts = [...new Set(rows.map(r => r.account_id))];
    console.log(`Imported ${rows.length} rows for ${accounts.length} accounts from ${f}`);
  }
}
console.log(`Total: ${total} rows imported`);
