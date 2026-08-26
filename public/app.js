(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => document.querySelectorAll(s);
  const fmt = (n, d = 2) => n == null ? '—' : n.toLocaleString(undefined, { maximumFractionDigits: d });
  const fmtM = (n) => n == null ? '—' : '$' + n.toLocaleString(undefined, { maximumFractionDigits: 0 });
  const fmtM2 = (n) => n == null ? '—' : '$' + n.toLocaleString(undefined, { maximumFractionDigits: 2 });

  let data = null;
  let filter = 'all';
  let search = '';
  let sort = 'status';

  // ── Auth ──
  async function checkAuth() {
    try {
      const res = await fetch('/api/auth/check');
      const json = await res.json();
      return json.authenticated;
    } catch { return false; }
  }

  async function login(password) {
    const res = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    return res.ok;
  }

  async function logout() {
    await fetch('/api/auth/logout', { method: 'POST' });
    $('#dashboard').classList.add('hidden');
    $('#authGate').style.display = 'flex';
    $('#authPassword').value = '';
    $('#authPassword').focus();
  }

  // ── Data ──
  async function fetchOverview() {
    const res = await fetch('/api/overview');
    if (res.status === 401) { logout(); return null; }
    return res.json();
  }

  async function fetchAccount(id) {
    const res = await fetch(`/api/account/${id}`);
    if (res.status === 401) { logout(); return null; }
    return res.json();
  }

  // ── Helpers ──
  function pctChange(current, prior) {
    if (prior == null || prior === 0 || current == null) return null;
    return ((current - prior) / prior) * 100;
  }

  function changeHtml(current, prior, invertColor) {
    const pct = pctChange(current, prior);
    if (pct == null) return '<span class="kpi-change neutral">—</span>';
    const sign = pct > 0 ? '+' : '';
    const isUp = pct > 0;
    let cls;
    if (invertColor) {
      cls = isUp ? 'down' : pct < 0 ? 'up' : 'neutral';
    } else {
      cls = isUp ? 'up' : pct < 0 ? 'down' : 'neutral';
    }
    return `<span class="kpi-change ${cls}">${sign}${pct.toFixed(1)}% vs prior 7d</span>`;
  }

  // ── Sparkline ──
  function sparkline(values, width = 80, height = 24, target = null) {
    const valid = values.filter(v => v != null);
    if (valid.length < 2) return '<span class="sparkline" style="width:' + width + 'px;height:' + height + 'px"></span>';

    const min = Math.min(...valid) * 0.85;
    const max = Math.max(...valid) * 1.15 || 1;
    const range = max - min || 1;
    const step = width / (values.length - 1);

    const points = values.map((v, i) => {
      if (v == null) return null;
      return { x: i * step, y: height - ((v - min) / range) * height };
    }).filter(Boolean);

    let pathD = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const lastVal = valid[valid.length - 1];
    const isOver = target != null && lastVal > target;
    const color = isOver ? 'var(--red)' : 'var(--green)';
    const fillColor = isOver ? 'rgba(239,68,68,0.08)' : 'rgba(34,197,94,0.08)';

    const areaD = pathD + ` L${points[points.length - 1].x.toFixed(1)},${height} L${points[0].x.toFixed(1)},${height} Z`;

    let targetLine = '';
    if (target != null && target >= min && target <= max) {
      const ty = (height - ((target - min) / range) * height).toFixed(1);
      targetLine = `<line x1="0" y1="${ty}" x2="${width}" y2="${ty}" stroke="var(--text-dim)" stroke-width="0.5" stroke-dasharray="2,2"/>`;
    }

    const lastPt = points[points.length - 1];

    return `<span class="sparkline"><svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" fill="none" xmlns="http://www.w3.org/2000/svg">
      ${targetLine}
      <path d="${areaD}" fill="${fillColor}"/>
      <path d="${pathD}" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="${lastPt.x.toFixed(1)}" cy="${lastPt.y.toFixed(1)}" r="2" fill="${color}"/>
    </svg></span>`;
  }

  // ── Render KPI Cards ──
  function renderKpi(s) {
    $('#kpiAccounts').textContent = s.total_accounts;
    $('#kpiSpend').textContent = fmtM(s.total_spend_7d);
    $('#kpiLeads').textContent = s.total_leads_7d != null ? Math.round(s.total_leads_7d) : '—';
    $('#kpiCpl').textContent = fmtM(s.avg_cpl_7d);
    $('#kpiChurn').textContent = (s.red || 0);

    $('#kpiSpendChange').innerHTML = changeHtml(s.total_spend_7d, s.total_spend_prior, false);
    $('#kpiLeadsChange').innerHTML = changeHtml(s.total_leads_7d, s.total_leads_prior, false);
    $('#kpiCplChange').innerHTML = changeHtml(s.avg_cpl_7d, s.avg_cpl_prior, true);
  }

  // ── Render Alerts ──
  function renderAlerts(accounts) {
    const container = $('#alertsContainer');
    const alerts = accounts.filter(a => a.status.level === 'red' || a.status.level === 'yellow');
    if (alerts.length === 0) { container.innerHTML = ''; return; }

    container.innerHTML = alerts.slice(0, 5).map(a => {
      const color = a.status.level;
      const icon = color === 'red' ? '!' : '?';
      return `
        <div class="alert-banner ${color}" data-id="${a.id}">
          <div class="alert-icon ${color}">${icon}</div>
          <div class="alert-text">
            <span class="alert-label">${color === 'red' ? 'CHURN RISK' : 'WATCH'}</span>
            <span class="alert-name"> ${a.name}</span>
            <span class="alert-detail"> — ${a.status.reason}</span>
          </div>
        </div>
      `;
    }).join('');

    container.querySelectorAll('.alert-banner[data-id]').forEach(el => {
      el.addEventListener('click', () => openDetail(el.dataset.id));
    });
  }

  // ── Render Table ──
  function renderTable(accounts) {
    let list = [...accounts];

    if (filter !== 'all') {
      list = list.filter(a => a.status.level === filter);
    }

    if (search) {
      const q = search.toLowerCase();
      list = list.filter(a => a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q));
    }

    const sortOrder = { red: 0, yellow: 1, green: 2, gray: 3 };
    switch (sort) {
      case 'status':
        list.sort((a, b) => (sortOrder[a.status.level] ?? 9) - (sortOrder[b.status.level] ?? 9));
        break;
      case 'spend':
        list.sort((a, b) => (b.seven_day.spend || 0) - (a.seven_day.spend || 0));
        break;
      case 'cpl':
        list.sort((a, b) => (b.seven_day.cpl || 0) - (a.seven_day.cpl || 0));
        break;
      case 'leads':
        list.sort((a, b) => (b.seven_day.leads || 0) - (a.seven_day.leads || 0));
        break;
      case 'name':
        list.sort((a, b) => a.name.localeCompare(b.name));
        break;
    }

    const tbody = $('#tableBody');
    const empty = $('#tableEmpty');

    if (list.length === 0) {
      tbody.innerHTML = '';
      empty.classList.remove('hidden');
      renderCards([]);
      updatePillCounts(accounts);
      return;
    }
    empty.classList.add('hidden');

    tbody.innerHTML = list.map(a => {
      const s7 = a.seven_day;
      const prior = a.prior_7d || {};
      const cplClass = s7.cpl == null ? 'cpl-neutral'
        : s7.cpl > a.cpl_target * 1.15 ? 'cpl-over'
        : s7.cpl <= a.cpl_target ? 'cpl-ok'
        : 'cpl-neutral';

      const deltaCpl = (s7.cpl != null && prior.cpl != null) ? s7.cpl - prior.cpl : null;
      const deltaPct = pctChange(s7.cpl, prior.cpl);
      let deltaHtml = '—';
      if (deltaCpl != null) {
        const sign = deltaCpl > 0 ? '+' : '';
        const cls = deltaCpl > 0 ? 'delta-up' : deltaCpl < 0 ? 'delta-down' : '';
        deltaHtml = `<span class="${cls}">${sign}${deltaPct.toFixed(0)}%</span>`;
      }

      const statusLabel = { green: 'Stable', yellow: 'Watch', red: 'Churn', gray: 'No data' };
      const badgeColor = a.status.level;

      return `
        <tr data-id="${a.id}">
          <td>
            <div class="acc-cell">
              <span class="acc-name">${a.name}</span>
              <span class="acc-sub">${a.id}</span>
            </div>
          </td>
          <td class="col-num">${fmtM(s7.spend)}</td>
          <td class="col-num">${s7.leads != null ? Math.round(s7.leads) : '—'}</td>
          <td class="col-num ${cplClass}">${fmtM(s7.cpl)}</td>
          <td class="col-num" style="color:var(--text-muted)">${fmtM(prior.cpl)}</td>
          <td class="col-num">${deltaHtml}</td>
          <td class="col-status-cell">
            <span class="status-badge ${badgeColor}"><span class="badge-dot"></span>${statusLabel[badgeColor] || 'Unknown'}</span>
          </td>
        </tr>
      `;
    }).join('');

    tbody.querySelectorAll('tr[data-id]').forEach(row => {
      row.addEventListener('click', () => openDetail(row.dataset.id));
    });

    renderCards(list);
    updatePillCounts(accounts);
  }

  // ── Mobile Card View ──
  function renderCards(list) {
    const grid = $('#cardsGrid');
    if (!grid) return;

    if (list.length === 0) {
      grid.innerHTML = '<div class="table-empty">No accounts match your filters</div>';
      return;
    }

    const levelLabel = { green: 'Stable', yellow: 'Watch', red: 'Churn', gray: 'No data' };

    grid.innerHTML = list.map(a => {
      const s7 = a.seven_day;
      const prior = a.prior_7d || {};
      const cplClass = s7.cpl == null ? 'cpl-neutral'
        : s7.cpl > a.cpl_target * 1.15 ? 'cpl-over'
        : s7.cpl <= a.cpl_target ? 'cpl-ok'
        : 'cpl-neutral';

      const deltaCpl = (s7.cpl != null && prior.cpl != null) ? s7.cpl - prior.cpl : null;
      let deltaStr = '—';
      let deltaCls = '';
      if (deltaCpl != null) {
        const pct = pctChange(s7.cpl, prior.cpl);
        const sign = deltaCpl > 0 ? '+' : '';
        deltaCls = deltaCpl > 0 ? 'delta-up' : deltaCpl < 0 ? 'delta-down' : '';
        deltaStr = `${sign}${pct.toFixed(0)}%`;
      }

      return `
        <div class="account-card ${a.status.level}" data-id="${a.id}">
          <div class="card-header">
            <span class="card-name">${a.name}</span>
            <span class="card-badge ${a.status.level}">${levelLabel[a.status.level] || 'Unknown'}</span>
          </div>
          <div class="card-reason">${a.status.reason}</div>
          <div class="card-metrics">
            <div class="card-metric">
              <div class="card-metric-label">Spend</div>
              <div class="card-metric-value">${fmtM(s7.spend)}</div>
            </div>
            <div class="card-metric">
              <div class="card-metric-label">Leads</div>
              <div class="card-metric-value">${s7.leads != null ? Math.round(s7.leads) : '—'}</div>
            </div>
            <div class="card-metric">
              <div class="card-metric-label">CPL</div>
              <div class="card-metric-value ${cplClass}">${fmtM(s7.cpl)}</div>
            </div>
            <div class="card-metric">
              <div class="card-metric-label">&Delta; CPL</div>
              <div class="card-metric-value"><span class="${deltaCls}">${deltaStr}</span></div>
            </div>
          </div>
        </div>
      `;
    }).join('');

    grid.querySelectorAll('.account-card[data-id]').forEach(card => {
      card.addEventListener('click', () => openDetail(card.dataset.id));
    });
  }

  function updatePillCounts(accounts) {
    const counts = { all: accounts.length, red: 0, yellow: 0, green: 0 };
    accounts.forEach(a => { if (counts[a.status.level] != null) counts[a.status.level]++; });
    $$('.pill').forEach(pill => {
      const f = pill.dataset.filter;
      const count = counts[f] ?? 0;
      const existing = pill.querySelector('.pill-count');
      if (existing) existing.textContent = count;
      else {
        const span = document.createElement('span');
        span.className = 'pill-count';
        span.textContent = count;
        pill.appendChild(span);
      }
    });
  }

  // ── Detail Panel ──
  function drawChart(canvas, days, key, color, targetVal) {
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const values = days.map(d => d[key]);
    const valid = values.filter(v => v != null && v > 0);
    if (!valid.length) {
      ctx.fillStyle = '#52525b';
      ctx.font = '12px sans-serif';
      ctx.fillText('No data', 12, h / 2);
      return;
    }

    const pad = { t: 8, r: 12, b: 24, l: 50 };
    const cw = w - pad.l - pad.r;
    const ch = h - pad.t - pad.b;
    const min = Math.min(...valid) * 0.85;
    const max = Math.max(...valid) * 1.15 || 1;
    const range = max - min || 1;
    const stepX = cw / Math.max(values.length - 1, 1);

    ctx.strokeStyle = '#1e1e22';
    ctx.lineWidth = 0.5;
    for (let i = 0; i <= 4; i++) {
      const y = pad.t + (ch / 4) * i;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
      const val = max - (range / 4) * i;
      ctx.fillStyle = '#52525b';
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(val >= 1000 ? Math.round(val / 1000) + 'K' : val.toFixed(val < 10 ? 1 : 0), pad.l - 6, y + 3);
    }

    if (targetVal != null && targetVal >= min && targetVal <= max) {
      const ty = pad.t + ch - ((targetVal - min) / range) * ch;
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = '#dc2626';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.l, ty);
      ctx.lineTo(w - pad.r, ty);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#dc2626';
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('target $' + targetVal, w - pad.r + 4, ty + 3);
    }

    for (let i = 0; i < days.length; i++) {
      if (days.length <= 14 || i % Math.ceil(days.length / 10) === 0) {
        const x = pad.l + i * stepX;
        ctx.fillStyle = '#52525b';
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'center';
        const parts = days[i].date.split('-');
        ctx.fillText(parts[1] + '/' + parts[2], x, h - 4);
      }
    }

    const pts = values.map((v, i) => v != null ? { x: pad.l + i * stepX, y: pad.t + ch - ((v - min) / range) * ch } : null).filter(Boolean);
    if (pts.length > 1) {
      ctx.beginPath();
      pts.forEach((p, i) => i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
      ctx.lineTo(pts[pts.length - 1].x, pad.t + ch);
      ctx.lineTo(pts[0].x, pad.t + ch);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ch);
      grad.addColorStop(0, color + '20');
      grad.addColorStop(1, 'transparent');
      ctx.fillStyle = grad;
      ctx.fill();
    }

    ctx.beginPath();
    pts.forEach((p, i) => i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();

    pts.forEach(p => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2.5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    });
  }

  async function openDetail(id) {
    const detail = await fetchAccount(id);
    if (!detail) return;

    const { account, daily, trend } = detail;
    const days = daily || [];
    const days7 = days.slice(-7);
    const s7spend = days7.reduce((s, d) => s + d.spend, 0);
    const s7leads = days7.reduce((s, d) => s + d.leads, 0);
    const s7cpl = s7leads > 0 ? s7spend / s7leads : null;

    const panel = $('#detailPanel');
    panel.innerHTML = `
      <div class="detail-header">
        <div>
          <div class="detail-title">${account.name}</div>
          <div class="detail-sub">${account.id}</div>
          <div style="margin-top: 8px">
            <span class="detail-status-badge ${account.status.level}">
              <span class="badge-dot"></span>
              ${account.status.level === 'green' ? 'Stable' : account.status.level === 'yellow' ? 'Watch' : account.status.level === 'red' ? 'Churn risk' : 'Inactive'}
            </span>
          </div>
        </div>
        <button class="detail-close" id="detailClose">&times;</button>
      </div>

      <div class="detail-reason ${account.status.level}">${account.status.reason}</div>

      <div class="detail-metrics">
        <div class="detail-metric">
          <div class="dm-label">Spend (7d)</div>
          <div class="dm-value">${fmtM(s7spend)}</div>
        </div>
        <div class="detail-metric">
          <div class="dm-label">Leads (7d)</div>
          <div class="dm-value">${Math.round(s7leads)}</div>
        </div>
        <div class="detail-metric">
          <div class="dm-label">CPL (7d)</div>
          <div class="dm-value ${s7cpl != null && s7cpl > account.cpl_target ? 'cpl-over' : 'cpl-ok'}">${fmtM2(s7cpl)}</div>
        </div>
        <div class="detail-metric">
          <div class="dm-label">Target</div>
          <div class="dm-value" style="color:var(--accent)">${fmtM(account.cpl_target)}</div>
        </div>
        <div class="detail-metric">
          <div class="dm-label">3d CPL</div>
          <div class="dm-value">${fmtM2(trend.cpl_3d)}</div>
          <div class="dm-change ${trend.cpl_3d_vs_target != null ? (trend.cpl_3d_vs_target > 0 ? 'down' : 'up') : ''}">${trend.cpl_3d_vs_target != null ? (trend.cpl_3d_vs_target > 0 ? '+' : '') + trend.cpl_3d_vs_target.toFixed(0) + '% vs target' : ''}</div>
        </div>
      </div>

      <div class="detail-section">
        <div class="detail-section-title">CPL Trend</div>
        <div class="detail-chart-wrap">
          <canvas id="chartCpl" style="width:100%;height:180px"></canvas>
        </div>
      </div>

      <div class="detail-section">
        <div class="detail-section-title">Daily Spend</div>
        <div class="detail-chart-wrap">
          <canvas id="chartSpend" style="width:100%;height:160px"></canvas>
        </div>
      </div>

      <div class="detail-section">
        <div class="detail-section-title">Daily Breakdown</div>
        <div class="table-wrap">
          <table class="detail-table">
            <thead><tr><th>Date</th><th>Spend</th><th>Leads</th><th>CPL</th><th>CTR</th><th>CPM</th></tr></thead>
            <tbody>
              ${days.slice(-14).reverse().map(d => `
                <tr>
                  <td>${d.date}</td>
                  <td>${fmtM2(d.spend)}</td>
                  <td>${d.leads != null ? Math.round(d.leads) : '—'}</td>
                  <td class="${d.cpl != null && d.cpl > account.cpl_target ? 'cpl-over' : ''}">${fmtM2(d.cpl)}</td>
                  <td>${d.ctr != null ? d.ctr.toFixed(2) + '%' : '—'}</td>
                  <td>${fmtM2(d.cpm)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;

    const overlay = $('#detailOverlay');
    overlay.classList.add('open');

    requestAnimationFrame(() => {
      const chartDays = days.slice(-30);
      if (chartDays.length > 0) {
        const cplVals = chartDays.map(d => d.leads > 0 ? d.spend / d.leads : null);
        const cplDays = chartDays.map((d, i) => ({ ...d, cpl_calc: cplVals[i] }));
        drawChart($('#chartCpl'), cplDays, 'cpl_calc', '#22c55e', account.cpl_target);
        drawChart($('#chartSpend'), chartDays, 'spend', '#dc2626', null);
      }
    });

    $('#detailClose').addEventListener('click', () => overlay.classList.remove('open'));
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.classList.remove('open');
    });
  }

  // ── Init ──
  async function loadDashboard() {
    const skeleton = $('#loadingSkeleton');
    skeleton.classList.remove('hidden');

    data = await fetchOverview();
    if (!data) return;

    skeleton.classList.add('hidden');

    renderKpi(data.summary);
    renderAlerts(data.accounts);
    renderTable(data.accounts);

    const sub = $('#headerSub');
    if (sub) {
      sub.textContent = data.poller.last_run
        ? 'Last synced ' + new Date(data.poller.last_run).toLocaleString()
        : data.summary.total_accounts + ' accounts tracked';
    }
  }

  async function init() {
    const authed = await checkAuth();
    if (authed) {
      $('#authGate').style.display = 'none';
      $('#dashboard').classList.remove('hidden');
      loadDashboard();
    }

    $('#authForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pw = $('#authPassword').value;
      if (!pw) return;
      const ok = await login(pw);
      if (ok) {
        $('#authGate').style.display = 'none';
        $('#dashboard').classList.remove('hidden');
        loadDashboard();
      } else {
        $('#authError').textContent = 'Invalid password';
        $('#authPassword').value = '';
        $('#authPassword').focus();
      }
    });

    $('#logoutBtn').addEventListener('click', logout);

    $('#refreshBtn').addEventListener('click', async () => {
      const btn = $('#refreshBtn');
      btn.classList.add('spinning');
      btn.disabled = true;
      await loadDashboard();
      btn.classList.remove('spinning');
      btn.disabled = false;
    });

    $$('.pill').forEach(pill => {
      pill.addEventListener('click', () => {
        $$('.pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        filter = pill.dataset.filter;
        if (data) renderTable(data.accounts);
      });
    });

    $('#searchInput').addEventListener('input', (e) => {
      search = e.target.value;
      if (data) renderTable(data.accounts);
    });

    $('#sortSelect').addEventListener('change', (e) => {
      sort = e.target.value;
      if (data) renderTable(data.accounts);
    });

    setInterval(loadDashboard, 300000);
  }

  init();
})();
