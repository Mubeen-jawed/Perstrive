const db = require('./db');

function computeStatus(client) {
  const { ad_account_id, cpl_target, name } = client;
  const days = db.getRecentDays(ad_account_id, 7);

  if (days.length === 0) {
    return {
      level: 'red',
      reason: `No data available — check if account is active and pixel is firing`,
    };
  }

  const today = new Date().toISOString().split('T')[0];
  const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];
  const recentDays = days.filter(d => d.date >= yesterday);
  const hasRecentLeads = recentDays.some(d => d.leads > 0);
  const hasRecentSpend = recentDays.some(d => d.spend > 0);

  if (hasRecentSpend && !hasRecentLeads) {
    const lastLeadDay = [...days].reverse().find(d => d.leads > 0);
    const hoursSince = lastLeadDay
      ? Math.round((Date.now() - new Date(lastLeadDay.date + 'T23:59:59Z').getTime()) / 3600000)
      : 48;
    if (hoursSince >= 24) {
      return {
        level: 'red',
        reason: `No leads in ${hoursSince}+ hours despite active spend — check pixel/CAPI`,
      };
    }
  }

  const daysWithCpl = days.filter(d => d.cpl != null && d.spend > 5);
  if (daysWithCpl.length === 0) {
    if (!hasRecentSpend) {
      return { level: 'gray', reason: 'No spend in the last 7 days — account may be paused' };
    }
    return { level: 'yellow', reason: 'Spending but no leads tracked yet — may be ramping up or pixel issue' };
  }

  const consecutiveOverTarget = [];
  for (let i = daysWithCpl.length - 1; i >= 0; i--) {
    const d = daysWithCpl[i];
    const overPct = ((d.cpl - cpl_target) / cpl_target) * 100;
    if (overPct > 0) {
      consecutiveOverTarget.push({ date: d.date, cpl: d.cpl, overPct });
    } else {
      break;
    }
  }

  const streakLen = consecutiveOverTarget.length;
  const avgOverPct = streakLen > 0
    ? consecutiveOverTarget.reduce((s, d) => s + d.overPct, 0) / streakLen
    : 0;
  const latestCpl = daysWithCpl[daysWithCpl.length - 1]?.cpl;

  if (streakLen >= 2 && avgOverPct >= 30) {
    const spendTrend = diagnoseSpendTrend(days);
    let detail = '';
    if (spendTrend === 'normal') detail = ' — likely creative fatigue';
    else if (spendTrend === 'rising') detail = ' — rising spend may be increasing auction pressure';
    else if (spendTrend === 'falling') detail = ' — declining spend with worsening efficiency';
    return {
      level: 'red',
      reason: `CPL $${latestCpl.toFixed(0)} is ${avgOverPct.toFixed(0)}% above $${cpl_target} target for ${streakLen} consecutive days${detail}`,
    };
  }

  if (streakLen >= 2 && avgOverPct >= 15) {
    return {
      level: 'yellow',
      reason: `CPL $${latestCpl.toFixed(0)} is ${avgOverPct.toFixed(0)}% above $${cpl_target} target for ${streakLen} days — monitor closely`,
    };
  }

  if (latestCpl != null && latestCpl > cpl_target) {
    const overPct = ((latestCpl - cpl_target) / cpl_target) * 100;
    if (overPct > 15) {
      return {
        level: 'yellow',
        reason: `CPL $${latestCpl.toFixed(0)} is ${overPct.toFixed(0)}% above $${cpl_target} target today — watching for trend`,
      };
    }
  }

  const cpl7d = daysWithCpl.reduce((s, d) => s + d.spend, 0) / daysWithCpl.reduce((s, d) => s + d.leads, 0);
  if (cpl7d <= cpl_target) {
    return {
      level: 'green',
      reason: `CPL $${cpl7d.toFixed(0)} is within $${cpl_target} target`,
    };
  }

  const overPct7d = ((cpl7d - cpl_target) / cpl_target) * 100;
  if (overPct7d <= 15) {
    return {
      level: 'green',
      reason: `CPL $${cpl7d.toFixed(0)} is slightly above target but within tolerance`,
    };
  }

  return {
    level: 'yellow',
    reason: `7-day blended CPL $${cpl7d.toFixed(0)} is ${overPct7d.toFixed(0)}% above $${cpl_target} target`,
  };
}

function diagnoseSpendTrend(days) {
  if (days.length < 4) return 'unknown';
  const half = Math.floor(days.length / 2);
  const firstHalf = days.slice(0, half);
  const secondHalf = days.slice(half);
  const avgFirst = firstHalf.reduce((s, d) => s + d.spend, 0) / firstHalf.length;
  const avgSecond = secondHalf.reduce((s, d) => s + d.spend, 0) / secondHalf.length;
  if (avgFirst === 0) return 'unknown';
  const change = (avgSecond - avgFirst) / avgFirst;
  if (change > 0.15) return 'rising';
  if (change < -0.15) return 'falling';
  return 'normal';
}

function computeAllStatuses(clients) {
  const results = {};
  for (const client of clients) {
    if (client.status !== 'active') continue;
    results[client.ad_account_id] = computeStatus(client);
  }
  return results;
}

module.exports = { computeStatus, computeAllStatuses };
