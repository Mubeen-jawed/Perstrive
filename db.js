const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'perstrive.db');

let db;

function getDb() {
  if (db) return db;
  const fs = require('fs');
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_snapshots (
      account_id TEXT NOT NULL,
      date TEXT NOT NULL,
      spend REAL DEFAULT 0,
      impressions INTEGER DEFAULT 0,
      clicks INTEGER DEFAULT 0,
      reach INTEGER DEFAULT 0,
      leads REAL DEFAULT 0,
      cpl REAL,
      cpm REAL DEFAULT 0,
      cpc REAL DEFAULT 0,
      ctr REAL DEFAULT 0,
      frequency REAL,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (account_id, date)
    );

    CREATE INDEX IF NOT EXISTS idx_snapshots_account_date
      ON daily_snapshots(account_id, date DESC);

    CREATE TABLE IF NOT EXISTS poll_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      accounts_ok INTEGER DEFAULT 0,
      accounts_failed INTEGER DEFAULT 0,
      status TEXT DEFAULT 'running'
    );
  `);
}

function upsertDailySnapshot(row) {
  const stmt = getDb().prepare(`
    INSERT INTO daily_snapshots (account_id, date, spend, impressions, clicks, reach, leads, cpl, cpm, cpc, ctr, frequency, fetched_at)
    VALUES (@account_id, @date, @spend, @impressions, @clicks, @reach, @leads, @cpl, @cpm, @cpc, @ctr, @frequency, @fetched_at)
    ON CONFLICT(account_id, date) DO UPDATE SET
      spend=@spend, impressions=@impressions, clicks=@clicks, reach=@reach,
      leads=@leads, cpl=@cpl, cpm=@cpm, cpc=@cpc, ctr=@ctr, frequency=@frequency,
      fetched_at=@fetched_at
  `);
  stmt.run(row);
}

function upsertBatch(rows) {
  const d = getDb();
  const tx = d.transaction((items) => {
    for (const row of items) upsertDailySnapshot(row);
  });
  tx(rows);
}

function getDailySnapshots(accountId, days = 30) {
  return getDb().prepare(`
    SELECT * FROM daily_snapshots
    WHERE account_id = ?
    ORDER BY date DESC
    LIMIT ?
  `).all(accountId, days);
}

function getRecentDays(accountId, days) {
  return getDb().prepare(`
    SELECT * FROM daily_snapshots
    WHERE account_id = ?
    ORDER BY date DESC
    LIMIT ?
  `).all(accountId, days).reverse();
}

function getTodaySnapshot(accountId, todayStr) {
  return getDb().prepare(`
    SELECT * FROM daily_snapshots
    WHERE account_id = ? AND date = ?
  `).get(accountId, todayStr);
}

function getWindowAggregate(accountId, sinceDate, untilDate) {
  return getDb().prepare(`
    SELECT
      SUM(spend) as spend,
      SUM(impressions) as impressions,
      SUM(clicks) as clicks,
      SUM(reach) as reach,
      SUM(leads) as leads,
      AVG(cpm) as cpm,
      AVG(frequency) as frequency
    FROM daily_snapshots
    WHERE account_id = ? AND date >= ? AND date <= ?
  `).get(accountId, sinceDate, untilDate);
}

function startPollRun() {
  const result = getDb().prepare(`
    INSERT INTO poll_runs (started_at, status) VALUES (datetime('now'), 'running')
  `).run();
  return result.lastInsertRowid;
}

function finishPollRun(runId, ok, failed, status) {
  getDb().prepare(`
    UPDATE poll_runs SET finished_at = datetime('now'), accounts_ok = ?, accounts_failed = ?, status = ?
    WHERE id = ?
  `).run(ok, failed, status, runId);
}

function getLastPollRun() {
  return getDb().prepare(`
    SELECT * FROM poll_runs ORDER BY id DESC LIMIT 1
  `).get();
}

function getAllAccountIds() {
  return getDb().prepare(`
    SELECT DISTINCT account_id FROM daily_snapshots
  `).all().map(r => r.account_id);
}

module.exports = {
  getDb,
  upsertDailySnapshot,
  upsertBatch,
  getDailySnapshots,
  getRecentDays,
  getTodaySnapshot,
  getWindowAggregate,
  startPollRun,
  finishPollRun,
  getLastPollRun,
  getAllAccountIds,
};
