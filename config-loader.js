const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const CONFIG_PATH = process.env.CONFIG_PATH || path.join(__dirname, 'clients.yaml');

let cachedClients = null;
let cachedDefaults = null;
let lastMtime = null;

function loadConfig() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
  const cfg = yaml.load(raw);
  cachedDefaults = cfg.defaults || {};
  cachedClients = (cfg.clients || []).map(c => ({
    name: c.name,
    ad_account_id: c.ad_account_id,
    cpl_target: c.cpl_target ?? cachedDefaults.cpl_target ?? 35,
    conversion_event: c.conversion_event ?? cachedDefaults.conversion_event ?? 'auto',
    status: c.status || 'active',
  }));
  lastMtime = fs.statSync(CONFIG_PATH).mtimeMs;
  return cachedClients;
}

function loadClients() {
  if (!cachedClients) return loadConfig();
  try {
    const mtime = fs.statSync(CONFIG_PATH).mtimeMs;
    if (mtime !== lastMtime) {
      console.log(`[config] clients.yaml changed, reloading`);
      return loadConfig();
    }
  } catch (_) {}
  return cachedClients;
}

function reloadConfig() {
  cachedClients = null;
  return loadConfig();
}

function getDefaults() {
  if (!cachedDefaults) loadConfig();
  return cachedDefaults;
}

module.exports = { loadClients, reloadConfig, getDefaults };
