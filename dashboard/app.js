const LATEST_URL = "../data/latest.json";
const DAILY_URL = "../data/daily.json";
const SUMMARY_URL = "../data/summary.json";
const HISTORY_URL = "../data/history.jsonl";
const POLL_MS = 60000;

const fmt = (n, d = 2) => (n == null ? "—" : n.toLocaleString(undefined, { maximumFractionDigits: d }));
const fmtM = (n) => (n == null ? "—" : "$" + n.toLocaleString(undefined, { maximumFractionDigits: 2 }));
const fmtK = (n) => {
  if (n == null) return "—";
  if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "K";
  return n.toLocaleString();
};

const AVATAR_COLORS = [
  "#6c8cff", "#a78bfa", "#34d399", "#fbbf24", "#f87171",
  "#60a5fa", "#c084fc", "#4ade80", "#fb923c", "#f472b6"
];

function avatarColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) & 0xffffffff;
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
}

function avatarInitials(name) {
  const parts = name.replace(/[^a-zA-Z0-9 ]/g, "").split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (name.slice(0, 2)).toUpperCase();
}

let latestData = null;
let dailyData = {};
let summaryData = {};
let historyCache = [];
let analysisCache = {};
let showInactive = false;
let searchQuery = "";
let sortField = "spend";

function analyzeAccount(id) {
  const acc = latestData.accounts.find((a) => a.id === id);
  const sm = summaryData[id];
  const daily = dailyData[id];
  if (!acc || !sm || (acc.spend || 0) <= 0) return null;

  const cur = sm.current || {};
  const pri = sm.prior || {};
  const ch = sm.changes || {};
  const days = daily?.days || [];
  const last7 = days.filter((d) => d.date >= "2026-06-27");

  let score = 80;
  const risks = [];
  const recs = [];

  // --- Churn Risk ---
  let churnRisk = "low";
  let churnScore = 0;
  if (ch.spend != null && ch.spend < -20) { churnScore += 3; }
  else if (ch.spend != null && ch.spend < -10) { churnScore += 1; }
  if (ch.cpl != null && ch.cpl > 40) { churnScore += 3; }
  else if (ch.cpl != null && ch.cpl > 20) { churnScore += 2; }
  if (ch.conversions != null && ch.conversions < -30) { churnScore += 2; }
  else if (ch.conversions != null && ch.conversions < -15) { churnScore += 1; }
  if (cur.conversions != null && cur.conversions < 5 && (acc.spend || 0) > 200) { churnScore += 2; }

  if (last7.length >= 3) {
    const recentSpend = last7.slice(-3).reduce((s, d) => s + (d.spend || 0), 0);
    const earlySpend = last7.slice(0, 3).reduce((s, d) => s + (d.spend || 0), 0);
    if (earlySpend > 0 && recentSpend / earlySpend < 0.5) { churnScore += 2; }
  }

  if (churnScore >= 6) { churnRisk = "critical"; score -= 30; risks.push({ tag: "churn", label: "CHURN" }); }
  else if (churnScore >= 4) { churnRisk = "high"; score -= 20; risks.push({ tag: "churn", label: "CHURN" }); }
  else if (churnScore >= 2) { churnRisk = "medium"; score -= 8; }

  // --- CPL Criticality ---
  let cplStatus = "healthy";
  let cplDesc = "";
  if (cur.cpl != null) {
    if (ch.cpl != null && ch.cpl > 50) {
      cplStatus = "critical"; score -= 20;
      risks.push({ tag: "cpl-critical", label: "CPL CRITICAL" });
      cplDesc = `CPL spiked ${ch.cpl.toFixed(0)}% to ${fmtM(cur.cpl)} — was ${fmtM(pri.cpl)} last week`;
      recs.push("Pause worst-performing ad sets and relaunch with new creative angles");
    } else if (ch.cpl != null && ch.cpl > 25) {
      cplStatus = "warning"; score -= 10;
      cplDesc = `CPL up ${ch.cpl.toFixed(0)}% — monitor closely for continued rise`;
      recs.push("Review ad set level CPLs to isolate the underperformer");
    } else if (ch.cpl != null && ch.cpl < -15) {
      cplStatus = "improving";
      cplDesc = `CPL improved ${Math.abs(ch.cpl).toFixed(0)}% — down to ${fmtM(cur.cpl)}`;
      score += 5;
    } else {
      cplDesc = `CPL stable at ${fmtM(cur.cpl)}`;
    }
  } else {
    cplStatus = "no_data";
    cplDesc = "No conversions tracked — can't evaluate CPL health";
    score -= 5;
  }

  // --- Creative Fatigue ---
  let fatigueStatus = "fresh";
  let fatigueDesc = "";
  const freq = cur.frequency;
  const ctrDrop = ch.clicks != null && ch.impressions != null
    ? ((cur.clicks || 0) / (cur.impressions || 1)) / ((pri.clicks || 1) / (pri.impressions || 1)) - 1
    : null;

  if (freq != null && freq > 3.0) {
    fatigueStatus = "severe"; score -= 15;
    risks.push({ tag: "fatigue", label: "FATIGUE" });
    fatigueDesc = `Frequency at ${freq.toFixed(1)} — audience is oversaturated`;
    recs.push("Rotate creatives immediately and expand audience targeting");
  } else if (freq != null && freq > 2.0) {
    fatigueStatus = "moderate"; score -= 8;
    risks.push({ tag: "fatigue", label: "FATIGUE" });
    fatigueDesc = `Frequency at ${freq.toFixed(1)} — early fatigue signal`;
    recs.push("Prepare fresh creative variations to prevent further decay");
  } else if (ctrDrop != null && ctrDrop < -0.2) {
    fatigueStatus = "early"; score -= 5;
    fatigueDesc = `CTR dropped ${(Math.abs(ctrDrop) * 100).toFixed(0)}% — possible early fatigue`;
  } else {
    fatigueDesc = freq != null ? `Frequency at ${freq.toFixed(1)} — no fatigue signals` : "Frequency data unavailable";
  }

  // --- Spend Trajectory ---
  let trajectory = "stable";
  let trajectoryDesc = "";
  if (ch.spend != null) {
    if (ch.spend > 15) {
      trajectory = "scaling";
      risks.push({ tag: "scaling", label: "SCALING" });
      trajectoryDesc = `Spend up ${ch.spend.toFixed(0)}% — actively scaling`;
      score += 3;
    } else if (ch.spend > 5) {
      trajectory = "growing";
      trajectoryDesc = `Spend up ${ch.spend.toFixed(0)}% — gradual growth`;
    } else if (ch.spend < -20) {
      trajectory = "declining";
      trajectoryDesc = `Spend down ${Math.abs(ch.spend).toFixed(0)}% — may signal client pullback or budget cut`;
      recs.push("Check with client if budget reduction is intentional or a pacing issue");
    } else if (ch.spend < -5) {
      trajectory = "contracting";
      trajectoryDesc = `Spend down ${Math.abs(ch.spend).toFixed(0)}% — slight contraction`;
    } else {
      trajectoryDesc = "Spend is stable week-over-week";
    }
  }

  // --- Delivery Consistency (daily variance) ---
  if (last7.length >= 5) {
    const spendVals = last7.map((d) => d.spend).filter((v) => v > 0);
    if (spendVals.length >= 3) {
      const mean = spendVals.reduce((a, b) => a + b, 0) / spendVals.length;
      const variance = spendVals.reduce((a, v) => a + (v - mean) ** 2, 0) / spendVals.length;
      const cv = Math.sqrt(variance) / mean;
      if (cv > 0.5) {
        score -= 8;
        recs.push("Delivery is very inconsistent day-to-day — consider CBO or check for learning-limited status");
      }
    }
    const zeroDays = last7.filter((d) => (d.spend || 0) === 0).length;
    if (zeroDays >= 2) {
      score -= 10;
      recs.push(`Account had ${zeroDays} zero-spend days in the last week — check ad approval status`);
    }
  }

  score = Math.max(0, Math.min(100, score));

  let healthLabel, healthCls;
  if (score >= 85) { healthLabel = "Excellent"; healthCls = "excellent"; }
  else if (score >= 70) { healthLabel = "Good"; healthCls = "good"; }
  else if (score >= 50) { healthLabel = "Fair"; healthCls = "fair"; }
  else if (score >= 30) { healthLabel = "Poor"; healthCls = "poor"; }
  else { healthLabel = "Critical"; healthCls = "critical"; }

  if (!recs.length) recs.push("Account is performing well — maintain current strategy");

  return {
    score, healthLabel, healthCls, churnRisk, churnScore,
    cplStatus, cplDesc, fatigueStatus, fatigueDesc,
    trajectory, trajectoryDesc, risks, recs,
  };
}

function runAnalysis() {
  analysisCache = {};
  for (const acc of latestData.accounts) {
    const a = analyzeAccount(acc.id);
    if (a) analysisCache[acc.id] = a;
  }
}

function renderAIInsights() {
  const panel = document.getElementById("aiInsightsPanel");
  const analyses = Object.entries(analysisCache);
  if (!analyses.length) { panel.innerHTML = ""; return; }

  const criticalAccounts = analyses.filter(([, a]) => a.healthCls === "critical" || a.healthCls === "poor");
  const churnRisks = analyses.filter(([, a]) => a.churnRisk === "critical" || a.churnRisk === "high");
  const cplCritical = analyses.filter(([, a]) => a.cplStatus === "critical");
  const fatigued = analyses.filter(([, a]) => a.fatigueStatus === "severe" || a.fatigueStatus === "moderate");
  const scaling = analyses.filter(([, a]) => a.trajectory === "scaling");

  const avgScore = Math.round(analyses.reduce((s, [, a]) => s + a.score, 0) / analyses.length);
  const scoreCls = avgScore >= 70 ? "good" : avgScore >= 50 ? "warning" : "critical";

  let alertsHtml = "";

  if (cplCritical.length) {
    const names = cplCritical.slice(0, 3).map(([id]) => {
      const acc = latestData.accounts.find((a) => a.id === id);
      return acc?.name || id;
    });
    alertsHtml += `
      <div class="ai-alert">
        <div class="ai-alert-icon critical">!!</div>
        <div class="ai-alert-body">
          <div class="ai-alert-title critical">CPL Critical — ${cplCritical.length} account${cplCritical.length > 1 ? "s" : ""}</div>
          <div class="ai-alert-desc">${names.join(", ")}${cplCritical.length > 3 ? ` +${cplCritical.length - 3} more` : ""} — cost per lead spiked 50%+ vs last week. Review ad set performance and pause underperformers.</div>
        </div>
      </div>`;
  }

  if (churnRisks.length) {
    const names = churnRisks.slice(0, 3).map(([id]) => {
      const acc = latestData.accounts.find((a) => a.id === id);
      return acc?.name || id;
    });
    alertsHtml += `
      <div class="ai-alert">
        <div class="ai-alert-icon warning">!!</div>
        <div class="ai-alert-body">
          <div class="ai-alert-title warning">Churn Risk — ${churnRisks.length} account${churnRisks.length > 1 ? "s" : ""}</div>
          <div class="ai-alert-desc">${names.join(", ")} — declining spend + rising costs signal potential client churn. Proactively reach out with optimization plan.</div>
        </div>
      </div>`;
  }

  if (fatigued.length) {
    alertsHtml += `
      <div class="ai-alert">
        <div class="ai-alert-icon warning">!!</div>
        <div class="ai-alert-body">
          <div class="ai-alert-title warning">Creative Fatigue — ${fatigued.length} account${fatigued.length > 1 ? "s" : ""}</div>
          <div class="ai-alert-desc">High frequency (2.0+) detected. Audience is being shown the same ads repeatedly. Rotate creatives to prevent CPL inflation.</div>
        </div>
      </div>`;
  }

  if (scaling.length) {
    alertsHtml += `
      <div class="ai-alert">
        <div class="ai-alert-icon good">+</div>
        <div class="ai-alert-body">
          <div class="ai-alert-title good">Scaling Up — ${scaling.length} account${scaling.length > 1 ? "s" : ""}</div>
          <div class="ai-alert-desc">Spend increasing 15%+ week-over-week. Monitor CPL closely as higher spend can raise auction pressure.</div>
        </div>
      </div>`;
  }

  if (!alertsHtml) {
    alertsHtml = `
      <div class="ai-alert">
        <div class="ai-alert-icon good">OK</div>
        <div class="ai-alert-body">
          <div class="ai-alert-title good">All Clear</div>
          <div class="ai-alert-desc">No critical issues detected across the portfolio. All accounts performing within normal parameters.</div>
        </div>
      </div>`;
  }

  panel.innerHTML = `
    <div class="ai-panel">
      <div class="ai-panel-header">
        <div class="ai-icon">AI</div>
        <h3>AI Analysis</h3>
        <span class="ai-badge">Auto-analyzed</span>
      </div>
      <div class="ai-summary-bar">
        <div class="ai-summary-item">
          <div class="ai-s-label">Portfolio Health</div>
          <div class="ai-s-val ${scoreCls}">${avgScore}/100</div>
        </div>
        <div class="ai-summary-item">
          <div class="ai-s-label">Churn Risk</div>
          <div class="ai-s-val ${churnRisks.length ? "critical" : "good"}">${churnRisks.length || "None"}</div>
        </div>
        <div class="ai-summary-item">
          <div class="ai-s-label">CPL Critical</div>
          <div class="ai-s-val ${cplCritical.length ? "critical" : "good"}">${cplCritical.length || "None"}</div>
        </div>
        <div class="ai-summary-item">
          <div class="ai-s-label">Fatigued</div>
          <div class="ai-s-val ${fatigued.length ? "warning" : "good"}">${fatigued.length || "None"}</div>
        </div>
        <div class="ai-summary-item">
          <div class="ai-s-label">Scaling</div>
          <div class="ai-s-val good">${scaling.length || "None"}</div>
        </div>
      </div>
      <div class="ai-alerts">${alertsHtml}</div>
    </div>`;
}

async function loadAll() {
  const [latestRes, dailyRes, summaryRes] = await Promise.all([
    fetch(LATEST_URL, { cache: "no-store" }),
    fetch(DAILY_URL, { cache: "no-store" }),
    fetch(SUMMARY_URL, { cache: "no-store" }),
  ]);
  latestData = await latestRes.json();
  dailyData = await dailyRes.json();
  summaryData = await summaryRes.json();

  try {
    const histRes = await fetch(HISTORY_URL, { cache: "no-store" });
    const text = await histRes.text();
    historyCache = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch (e) {
    historyCache = [];
  }
}

function changeBadge(val, invert) {
  if (val == null) return "";
  const isUp = val > 0;
  let cls;
  if (invert) cls = isUp ? "cost-up" : "cost-down";
  else cls = isUp ? "up" : "down";
  const arrow = isUp ? "+" : "";
  return `<span class="change-badge ${cls}">${arrow}${val.toFixed(1)}%</span>`;
}

function metricChange(val, invert) {
  if (val == null) return `<span class="metric-change neutral">—</span>`;
  const isUp = val > 0;
  let cls;
  if (invert) cls = isUp ? "cost-up" : "cost-down";
  else cls = isUp ? "up" : "down";
  const arrow = isUp ? "+" : "";
  return `<span class="metric-change ${cls}">${arrow}${val.toFixed(1)}%</span>`;
}

function renderMetricCards() {
  const container = document.getElementById("metricCards");
  const g = { spend: 0, impressions: 0, clicks: 0, reach: 0, conversions: 0 };
  const gp = { spend: 0, impressions: 0, clicks: 0, reach: 0, conversions: 0 };

  for (const s of Object.values(summaryData)) {
    for (const k in g) {
      g[k] += s.current[k] || 0;
      gp[k] += s.prior[k] || 0;
    }
  }

  const activeCount = latestData.accounts.filter((a) => (a.spend || 0) > 0).length;
  const spikes = latestData.accounts.filter((a) => a.spike?.active).length;

  const cpm = g.impressions ? (g.spend / g.impressions) * 1000 : null;
  const pCpm = gp.impressions ? (gp.spend / gp.impressions) * 1000 : null;
  const cpc = g.clicks ? g.spend / g.clicks : null;
  const pCpc = gp.clicks ? gp.spend / gp.clicks : null;
  const cpl = g.conversions ? g.spend / g.conversions : null;
  const pCpl = gp.conversions ? gp.spend / gp.conversions : null;
  const ctr = g.impressions ? (g.clicks / g.impressions) * 100 : null;

  const pct = (c, p) => (p ? ((c - p) / p) * 100 : null);

  container.innerHTML = `
    <div class="metric-card blue">
      <div class="metric-label">Total Spend</div>
      <div class="metric-value">${fmtM(g.spend)}</div>
      ${metricChange(pct(g.spend, gp.spend), false)}
      <div class="metric-sub">vs prior 7 days</div>
    </div>
    <div class="metric-card purple">
      <div class="metric-label">Impressions</div>
      <div class="metric-value">${fmtK(g.impressions)}</div>
      ${metricChange(pct(g.impressions, gp.impressions), false)}
    </div>
    <div class="metric-card green">
      <div class="metric-label">Results</div>
      <div class="metric-value">${fmtK(g.conversions)}</div>
      ${metricChange(pct(g.conversions, gp.conversions), false)}
    </div>
    <div class="metric-card orange">
      <div class="metric-label">CPL</div>
      <div class="metric-value">${fmtM(cpl)}</div>
      ${metricChange(pct(cpl, pCpl), true)}
      <div class="metric-sub">cost per result</div>
    </div>
    <div class="metric-card blue">
      <div class="metric-label">CPM</div>
      <div class="metric-value">${fmtM(cpm)}</div>
      ${metricChange(pct(cpm, pCpm), true)}
    </div>
    <div class="metric-card green">
      <div class="metric-label">CTR</div>
      <div class="metric-value">${ctr != null ? ctr.toFixed(2) + "%" : "—"}</div>
    </div>
    <div class="metric-card ${spikes ? "red" : ""}">
      <div class="metric-label">Active Accounts</div>
      <div class="metric-value">${activeCount} <span style="font-size:13px;color:var(--text-muted)">/ ${latestData.accounts.length}</span></div>
      <div class="metric-sub">${spikes ? spikes + " spiking" : "0 spikes"}</div>
    </div>
  `;
}

function drawLine(canvas, labels, datasets) {
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  if (!labels.length) {
    ctx.fillStyle = "#5d6478";
    ctx.font = "12px sans-serif";
    ctx.fillText("No data", 12, h / 2);
    return;
  }

  const pad = { t: 8, r: 12, b: 22, l: 48 };
  const cw = w - pad.l - pad.r;
  const ch = h - pad.t - pad.b;

  let allVals = [];
  for (const ds of datasets) allVals.push(...ds.data.filter((v) => v != null));
  if (!allVals.length) return;

  const min = Math.min(...allVals) * 0.9;
  const max = Math.max(...allVals) * 1.1 || 1;
  const range = max - min || 1;
  const stepX = cw / Math.max(labels.length - 1, 1);

  ctx.strokeStyle = "#252a3a";
  ctx.lineWidth = 0.5;
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + (ch / 4) * i;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(w - pad.r, y);
    ctx.stroke();
    const val = max - (range / 4) * i;
    ctx.fillStyle = "#5d6478";
    ctx.font = "10px sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(val >= 1000 ? fmtK(Math.round(val)) : val.toFixed(val < 10 ? 2 : 0), pad.l - 6, y + 3);
  }

  for (let i = 0; i < labels.length; i++) {
    if (labels.length <= 14 || i % 2 === 0) {
      const x = pad.l + i * stepX;
      ctx.fillStyle = "#5d6478";
      ctx.font = "10px sans-serif";
      ctx.textAlign = "center";
      const parts = labels[i].split("-");
      ctx.fillText(parts[1] + "/" + parts[2], x, h - 4);
    }
  }

  for (const ds of datasets) {
    const pts = ds.data.map((v, i) => v != null ? { x: pad.l + i * stepX, y: pad.t + ch - ((v - min) / range) * ch } : null);

    if (ds.fill) {
      ctx.beginPath();
      let started = false;
      pts.forEach((p) => {
        if (!p) return;
        if (!started) { ctx.moveTo(p.x, p.y); started = true; }
        else ctx.lineTo(p.x, p.y);
      });
      const lastPt = pts.filter(Boolean).pop();
      const firstPt = pts.find(Boolean);
      if (lastPt && firstPt) {
        ctx.lineTo(lastPt.x, pad.t + ch);
        ctx.lineTo(firstPt.x, pad.t + ch);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ch);
        grad.addColorStop(0, ds.fill);
        grad.addColorStop(1, "transparent");
        ctx.fillStyle = grad;
        ctx.fill();
      }
    }

    ctx.beginPath();
    let started = false;
    pts.forEach((p) => {
      if (!p) return;
      if (!started) { ctx.moveTo(p.x, p.y); started = true; }
      else ctx.lineTo(p.x, p.y);
    });
    ctx.strokeStyle = ds.color;
    ctx.lineWidth = 2;
    ctx.stroke();

    pts.forEach((p) => {
      if (!p) return;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2.5, 0, Math.PI * 2);
      ctx.fillStyle = ds.color;
      ctx.fill();
    });
  }
}

function renderCharts() {
  const allDates = new Set();
  for (const info of Object.values(dailyData)) {
    for (const d of info.days) allDates.add(d.date);
  }
  const dates = [...allDates].sort();
  if (!dates.length) return;

  const last14 = dates.slice(-14);

  const agg = {};
  for (const date of last14) agg[date] = { spend: 0, impressions: 0, clicks: 0, cpmNum: 0, cpmDen: 0, cplNum: 0, cplDen: 0 };

  for (const info of Object.values(dailyData)) {
    for (const d of info.days) {
      if (!agg[d.date]) continue;
      agg[d.date].spend += d.spend || 0;
      agg[d.date].impressions += d.impressions || 0;
      agg[d.date].clicks += d.clicks || 0;
      agg[d.date].cpmNum += d.spend || 0;
      agg[d.date].cpmDen += d.impressions || 0;
      agg[d.date].cplNum += d.spend || 0;
      agg[d.date].cplDen += d.conversions || 0;
    }
  }

  const spendData = last14.map((d) => agg[d].spend);
  const cpmData = last14.map((d) => agg[d].cpmDen ? (agg[d].cpmNum / agg[d].cpmDen) * 1000 : null);
  const cplData = last14.map((d) => agg[d].cplDen ? agg[d].cplNum / agg[d].cplDen : null);
  const imprData = last14.map((d) => agg[d].impressions);
  const clickData = last14.map((d) => agg[d].clicks);

  drawLine(document.getElementById("chartSpend"), last14, [
    { data: spendData, color: "#6c8cff", fill: "rgba(108,140,255,0.15)" }
  ]);
  document.getElementById("spendChartTotal").textContent = "Total: " + fmtM(spendData.reduce((a, b) => a + b, 0));

  drawLine(document.getElementById("chartCpm"), last14, [
    { data: cpmData, color: "#fbbf24", fill: "rgba(251,191,36,0.1)" }
  ]);
  const avgCpm = cpmData.filter(Boolean);
  document.getElementById("cpmChartAvg").textContent = avgCpm.length ? "Avg: " + fmtM(avgCpm.reduce((a, b) => a + b, 0) / avgCpm.length) : "";

  drawLine(document.getElementById("chartCpl"), last14, [
    { data: cplData, color: "#34d399", fill: "rgba(52,211,153,0.1)" }
  ]);
  const avgCpl = cplData.filter(Boolean);
  document.getElementById("cplChartAvg").textContent = avgCpl.length ? "Avg: " + fmtM(avgCpl.reduce((a, b) => a + b, 0) / avgCpl.length) : "";

  drawLine(document.getElementById("chartImprClicks"), last14, [
    { data: imprData, color: "#a78bfa", fill: "rgba(167,139,250,0.08)" },
    { data: clickData, color: "#60a5fa" }
  ]);
  document.getElementById("imprChartTotal").textContent = "Impressions: " + fmtK(imprData.reduce((a, b) => a + b, 0));
}

function renderTable() {
  const accounts = latestData.accounts.slice();
  const active = accounts.filter((a) => (a.spend || 0) > 0);
  const inactive = accounts.filter((a) => !((a.spend || 0) > 0));

  let list = showInactive ? [...active, ...inactive] : active;

  if (searchQuery) {
    const q = searchQuery.toLowerCase();
    list = list.filter((a) => a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q));
  }

  list.sort((a, b) => {
    const sa = a.spike?.active ? 1 : 0;
    const sb = b.spike?.active ? 1 : 0;
    if (sa !== sb) return sb - sa;

    const sm = summaryData[a.id];
    const smb = summaryData[b.id];

    switch (sortField) {
      case "cpl":
        return ((smb?.current?.cpl) || 0) - ((sm?.current?.cpl) || 0);
      case "cpm":
        return ((smb?.current?.cpm) || 0) - ((sm?.current?.cpm) || 0);
      case "conversions":
        return ((smb?.current?.conversions) || 0) - ((sm?.current?.conversions) || 0);
      case "ctr":
        return ((smb?.current?.ctr) || 0) - ((sm?.current?.ctr) || 0);
      case "change_spend":
        return ((smb?.changes?.spend) || 0) - ((sm?.changes?.spend) || 0);
      case "health":
        return ((analysisCache[a.id]?.score) || 0) - ((analysisCache[b.id]?.score) || 0);
      case "churn":
        return ((analysisCache[b.id]?.churnScore) || 0) - ((analysisCache[a.id]?.churnScore) || 0);
      default:
        return (b.spend || 0) - (a.spend || 0);
    }
  });

  const tbody = document.getElementById("tbody");
  tbody.innerHTML = list.map((a) => {
    const sm = summaryData[a.id];
    const ch = sm?.changes || {};
    const cur = sm?.current || {};
    const isLow = a.below_min_spend_guard;
    const isSpiking = a.spike?.active;

    const analysis = analysisCache[a.id];
    const color = avatarColor(a.name);
    const initials = avatarInitials(a.name);

    let healthHtml = '<span class="health-badge" style="opacity:0.5">—</span>';
    if (analysis) {
      healthHtml = `<span class="health-badge ${analysis.healthCls}">${analysis.score}</span>`;
    }

    let riskHtml = '<span class="risk-tags">—</span>';
    if (analysis && analysis.risks.length) {
      riskHtml = `<span class="risk-tags">${analysis.risks.map((r) => `<span class="risk-tag ${r.tag}">${r.label}</span>`).join("")}</span>`;
    } else if (analysis) {
      riskHtml = '<span class="risk-tags"><span class="risk-tag" style="background:rgba(52,211,153,0.1);color:#34d399">OK</span></span>';
    }

    return `
      <tr class="${isSpiking ? "spiking" : ""}" data-id="${a.id}">
        <td>
          <div class="acc-cell">
            <div class="acc-avatar" style="background:${color}">${initials}</div>
            <div class="acc-info">
              <span class="acc-name">${a.name}</span>
              <span class="acc-id">${a.id.replace("act_", "")}</span>
            </div>
          </div>
        </td>
        <td class="cell-val">${fmtM(a.spend)}${changeBadge(ch.spend, false)}</td>
        <td class="cell-val">${fmtK(a.impressions)}</td>
        <td class="cell-val">${fmtK(a.clicks)}</td>
        <td class="cell-val">${a.ctr != null ? fmt(a.ctr) + "%" : "—"}</td>
        <td class="cell-val">${fmtM(a.cpm)}${changeBadge(ch.cpm, true)}</td>
        <td class="cell-val">${fmtM(a.cpc)}${changeBadge(ch.cpc, true)}</td>
        <td class="cell-val">${a.conversions ?? "—"}</td>
        <td class="cell-val">${fmtM(a.cost_per_result)}${changeBadge(ch.cpl, true)}</td>
        <td class="cell-val">${fmtK(a.reach)}</td>
        <td class="cell-val">${cur.frequency != null ? fmt(cur.frequency, 2) : "—"}</td>
        <td>${healthHtml}</td>
        <td>${riskHtml}</td>
      </tr>
    `;
  }).join("");

  tbody.querySelectorAll("tr[data-id]").forEach((row) => {
    row.addEventListener("click", () => openDetail(row.dataset.id));
  });

  const footer = document.getElementById("tableFooter");
  footer.innerHTML = `
    <span>Showing ${list.length} account${list.length === 1 ? "" : "s"}</span>
    ${inactive.length ? `<span class="toggle-inactive" id="toggleInactive">${showInactive ? `Hide ${inactive.length} inactive ▲` : `Show ${inactive.length} inactive ▼`}</span>` : ""}
  `;

  const toggle = document.getElementById("toggleInactive");
  if (toggle) toggle.addEventListener("click", () => { showInactive = !showInactive; renderTable(); });
}

function renderDetailAI(id) {
  const a = analysisCache[id];
  if (!a) return "";

  const recsHtml = a.recs.map((r) => `
    <div class="detail-ai-rec">
      <span class="rec-icon">→</span>
      <span>${r}</span>
    </div>
  `).join("");

  return `
    <div class="detail-ai">
      <h4>AI Analysis</h4>
      <div class="detail-ai-grid">
        <div class="detail-ai-card">
          <div class="dai-label">Health Score</div>
          <div class="dai-val"><span class="health-badge ${a.healthCls}">${a.score}</span> ${a.healthLabel}</div>
        </div>
        <div class="detail-ai-card">
          <div class="dai-label">Churn Risk</div>
          <div class="dai-val ${a.churnRisk === "critical" || a.churnRisk === "high" ? "text-red" : a.churnRisk === "medium" ? "text-yellow" : "text-green"}">${a.churnRisk.charAt(0).toUpperCase() + a.churnRisk.slice(1)}</div>
        </div>
        <div class="detail-ai-card">
          <div class="dai-label">CPL Status</div>
          <div class="dai-val ${a.cplStatus === "critical" ? "text-red" : a.cplStatus === "warning" ? "text-yellow" : "text-green"}">${a.cplDesc}</div>
        </div>
        <div class="detail-ai-card">
          <div class="dai-label">Creative Fatigue</div>
          <div class="dai-val ${a.fatigueStatus === "severe" ? "text-red" : a.fatigueStatus === "moderate" ? "text-yellow" : "text-green"}">${a.fatigueDesc}</div>
        </div>
        <div class="detail-ai-card">
          <div class="dai-label">Spend Trajectory</div>
          <div class="dai-val">${a.trajectoryDesc}</div>
        </div>
      </div>
      <div class="detail-ai-recs">
        <h5>Recommendations</h5>
        ${recsHtml}
      </div>
    </div>
  `;
}

function openDetail(id) {
  const acc = latestData.accounts.find((a) => a.id === id);
  if (!acc) return;
  const sm = summaryData[id] || {};
  const daily = dailyData[id];
  const hist = historyCache.filter((h) => h.id === id).sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  const ch = sm.changes || {};
  const cur = sm.current || {};

  const panel = document.getElementById("detailPanel");
  panel.innerHTML = `
    <div class="detail-header">
      <div>
        <h2>${acc.name}</h2>
        <div class="sub">${id} · ${daily ? daily.days.length + " days of data" : "no daily data"} · ${hist.length} snapshot${hist.length === 1 ? "" : "s"}</div>
      </div>
      <button class="close-btn" id="closeBtn">Close</button>
    </div>
    <div class="detail-metrics">
      <div class="detail-metric">
        <div class="dm-label">Spend (7d)</div>
        <div class="dm-val">${fmtM(acc.spend)}</div>
        ${metricChange(ch.spend, false)}
      </div>
      <div class="detail-metric">
        <div class="dm-label">Results</div>
        <div class="dm-val">${acc.conversions ?? "—"}</div>
        ${metricChange(ch.conversions, false)}
      </div>
      <div class="detail-metric">
        <div class="dm-label">CPL</div>
        <div class="dm-val">${fmtM(acc.cost_per_result)}</div>
        ${metricChange(ch.cpl, true)}
      </div>
      <div class="detail-metric">
        <div class="dm-label">CPM</div>
        <div class="dm-val">${fmtM(acc.cpm)}</div>
        ${metricChange(ch.cpm, true)}
      </div>
      <div class="detail-metric">
        <div class="dm-label">CPC</div>
        <div class="dm-val">${fmtM(acc.cpc)}</div>
        ${metricChange(ch.cpc, true)}
      </div>
      <div class="detail-metric">
        <div class="dm-label">CTR</div>
        <div class="dm-val">${cur.ctr != null ? cur.ctr + "%" : "—"}</div>
      </div>
    </div>
    ${renderDetailAI(id)}
    <div class="detail-charts">
      <div class="detail-chart"><h4>Daily Spend</h4><canvas id="dcSpend"></canvas></div>
      <div class="detail-chart"><h4>Daily CPM</h4><canvas id="dcCpm"></canvas></div>
      <div class="detail-chart"><h4>Daily CPL</h4><canvas id="dcCpl"></canvas></div>
      <div class="detail-chart"><h4>Daily Clicks &amp; Impressions</h4><canvas id="dcClicks"></canvas></div>
    </div>
  `;

  document.getElementById("overlay").classList.add("open");
  document.getElementById("closeBtn").addEventListener("click", () => {
    document.getElementById("overlay").classList.remove("open");
  });

  if (daily && daily.days.length) {
    const days = daily.days;
    const dates = days.map((d) => d.date);
    drawLine(document.getElementById("dcSpend"), dates, [
      { data: days.map((d) => d.spend), color: "#6c8cff", fill: "rgba(108,140,255,0.15)" }
    ]);
    drawLine(document.getElementById("dcCpm"), dates, [
      { data: days.map((d) => d.cpm), color: "#fbbf24", fill: "rgba(251,191,36,0.1)" }
    ]);
    drawLine(document.getElementById("dcCpl"), dates, [
      { data: days.map((d) => d.conversions ? d.spend / d.conversions : null), color: "#34d399", fill: "rgba(52,211,153,0.1)" }
    ]);
    drawLine(document.getElementById("dcClicks"), dates, [
      { data: days.map((d) => d.impressions), color: "#a78bfa", fill: "rgba(167,139,250,0.08)" },
      { data: days.map((d) => d.clicks), color: "#60a5fa" }
    ]);
  }
}

document.getElementById("overlay").addEventListener("click", (e) => {
  if (e.target.id === "overlay") e.target.classList.remove("open");
});

document.getElementById("searchInput").addEventListener("input", (e) => {
  searchQuery = e.target.value;
  renderTable();
});

document.getElementById("sortSelect").addEventListener("change", (e) => {
  sortField = e.target.value;
  renderTable();
});

async function refresh() {
  try {
    await loadAll();
    document.getElementById("lastRefresh").textContent =
      "Updated " + new Date(latestData.generated_at).toLocaleString();
    runAnalysis();
    renderMetricCards();
    renderAIInsights();
    renderCharts();
    renderTable();
  } catch (e) {
    console.error("Refresh failed:", e);
    document.getElementById("lastRefresh").textContent = "Error loading data: " + e.message;
  }
}

refresh();
setInterval(refresh, POLL_MS);
