/**
 * 数据概览首页
 * 全部图表使用原生 SVG / CSS 绘制，无外部库、无 CDN（系统离线部署）
 */
const DASH_COLORS = ['#1890ff', '#52c41a', '#722ed1', '#fa8c16', '#13c2c2', '#eb2f96', '#faad14', '#8c8c8c'];

function dashEmpty(msg) {
  return `<div class="empty-state"><div class="icon">📊</div><p>${esc(msg || '暂无数据')}</p></div>`;
}

function svgNode(tag, attrs, text) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.keys(attrs || {}).forEach(k => el.setAttribute(k, attrs[k]));
  if (text !== undefined && text !== null) el.textContent = text;
  return el;
}

/** HTML 属性转义：esc() 不处理引号，data-* 属性需要二次转义 */
function dashAttr(s) {
  return esc(String(s == null ? '' : s)).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** 可点击图表的 data-* 属性（零值与「其他」聚合项不可下钻） */
function dashClickAttrs(dim, value, label, row) {
  if (!dim || !row || row.value <= 0 || row.name === '其他') return '';
  const v = row.dimValue !== undefined ? row.dimValue : value;
  return ` data-dim="${dashAttr(dim)}" data-value="${dashAttr(v)}" data-label="${dashAttr(label)}" role="button" tabindex="0"`;
}

// ---- 周期切换 ----
function setDashboardPeriod(period) {
  if (['year', 'month', 'all'].indexOf(period) === -1) return;
  state.dashboardPeriod = period;
  state.drilldown = null;
  closeModal('drilldown-modal');
  loadDashboard();
}

// ---- 导出概览 / 下钻明细 ----
function exportDashboard() {
  doExport('/api/dashboard/export?period=' + encodeURIComponent(state.dashboardPeriod || 'year'));
}

function drillQuery(extra) {
  const s = state.drilldown || {};
  const params = new URLSearchParams({
    period: state.dashboardPeriod || 'year',
    dimension: s.dim || '',
    value: s.value || '',
    ...(extra || {})
  });
  return params.toString();
}

function exportDrilldown() {
  if (!state.drilldown) return;
  doExport('/api/dashboard/drilldown?' + drillQuery({ export: '1' }));
}

function gotoDrilldownPage(page) {
  loadDrilldown(page);
}

/** 图表点击事件委托：整个 .dash-grid 只绑定一次 */
function bindDashboardDelegation() {
  const grid = document.querySelector('.dash-grid');
  if (!grid || grid.dataset.dashBound) return;
  grid.dataset.dashBound = '1';
  const handler = e => {
    const t = e.target.closest('[data-dim]');
    if (!t || !grid.contains(t)) return;
    openDrilldown(t.dataset.dim, t.dataset.value, t.dataset.label || t.dataset.value);
  };
  grid.addEventListener('click', handler);
  grid.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handler(e); }
  });
}

/** 打开下钻弹窗 */
function openDrilldown(dim, value, label) {
  state.drilldown = { dim, value, label: label || value, page: 1, pageSize: 20 };
  document.getElementById('drilldown-title').textContent = `${label || value} · 明细`;
  document.getElementById('drilldown-summary').textContent = '加载中...';
  document.getElementById('drilldown-table').innerHTML = '';
  document.getElementById('drilldown-pagination').innerHTML = '';
  openModal('drilldown-modal');
  loadDrilldown(1);
}

/** 请求并渲染下钻明细 */
async function loadDrilldown(page) {
  if (!state.drilldown) return;
  state.drilldown.page = page;
  try {
    const d = (await api('/api/dashboard/drilldown?' +
      drillQuery({ page, pageSize: state.drilldown.pageSize }))).data;
    document.getElementById('drilldown-title').textContent = `${d.label} · 明细`;
    document.getElementById('drilldown-summary').textContent = `共 ${d.total} 条记录`;

    const table = document.getElementById('drilldown-table');
    if (!d.items.length) {
      table.innerHTML = `<tbody><tr><td>${dashEmpty('该维度暂无明细')}</td></tr></tbody>`;
    } else {
      const thead = `<thead><tr>${d.columns.map(c => `<th>${esc(c.label)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${d.items.map(row => `<tr>${d.columns.map(c => {
        if (c.key === 'detail') {
          return `<td><button class="btn btn-sm" onclick="viewOrder(${Number(row.detail) || 0})">详情</button></td>`;
        }
        const text = String(row[c.key] == null ? '' : row[c.key]);
        return `<td title="${dashAttr(text)}">${esc(text)}</td>`;
      }).join('')}</tr>`).join('')}</tbody>`;
      table.innerHTML = thead + tbody;
    }
    renderPagination('drilldown-pagination', d, 'gotoDrilldownPage');
  } catch (e) {
    showToast(e.message || '明细加载失败', 'error');
    document.getElementById('drilldown-summary').textContent = '加载失败';
  }
}

// ---- 数据加载 ----
async function loadDashboard() {
  const period = state.dashboardPeriod || 'year';
  document.querySelectorAll('.dash-period-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.period === period);
  });
  bindDashboardDelegation();
  try {
    const d = await api('/api/dashboard/overview?period=' + encodeURIComponent(period));
    const data = d.data;
    state.dashboardData = data;

    renderKpis(data.kpis);

    const m = data.meta;
    document.getElementById('dash-range').textContent = m.period === 'all'
      ? '统计范围：全部数据'
      : `统计范围：${m.rangeStart} 至 ${m.rangeEnd}`;

    const k = data.kpis;
    const hasData = k.acceptedOrders || k.specDocs || k.meetings || k.flowFiles || k.points;
    document.getElementById('dash-empty').style.display = hasData ? 'none' : 'block';
    document.querySelector('.dash-grid').style.display = hasData ? '' : 'none';
    if (hasData) renderAllCharts(data);
  } catch (e) {
    showToast(e.message || '概览数据加载失败', 'error');
    document.getElementById('dash-kpis').innerHTML =
      `<div class="kpi-card">加载失败，请刷新重试（${esc(e.message || '未知错误')}）</div>`;
  }
}

// ---- KPI 卡片 ----
function renderKpis(k) {
  const cards = [
    { label: '受理需求单', value: k.acceptedOrders, sub: '本期提出的需求单', icon: '📄', tone: 'blue' },
    { label: '已排期需求单', value: k.scheduledOrders, sub: `占受理 ${k.scheduleRate}%`, icon: '📅', tone: 'green' },
    { label: '需求点', value: k.points, sub: `已排期 ${k.scheduledPoints} 个`, icon: '🧩', tone: 'purple' },
    { label: '排期覆盖率', value: k.scheduleRate + '%', sub: `需求点覆盖率 ${k.pointScheduleRate}%`, icon: '🎯', tone: 'cyan' },
    { label: '需规文档', value: k.specDocs, sub: `版本覆盖 ${k.specVersionCoverage}%`, icon: '📋', tone: 'orange' },
    { label: 'CCB 会议', value: k.meetings, sub: `流转文件 ${k.flowFiles} 份`, icon: '🤝', tone: 'pink' }
  ];
  document.getElementById('dash-kpis').innerHTML = cards.map(c => `
    <div class="kpi-card kpi-${c.tone}">
      <div class="kpi-top"><span class="kpi-icon">${c.icon}</span><span class="kpi-label">${esc(c.label)}</span></div>
      <div class="kpi-value">${esc(String(c.value))}</div>
      <div class="kpi-sub">${esc(c.sub)}</div>
    </div>`).join('');
}

function renderAllCharts(d) {
  renderDepartmentChart(document.getElementById('chart-department'), d.byDepartment);
  renderTrendChart(document.getElementById('chart-trend'), d.monthlyTrend);
  renderDonut(document.getElementById('chart-spec'),
    d.specDocsByVersion.map(r => ({
      name: r.version, value: r.count,
      dimValue: r.version === '未标注' ? '__EMPTY__' : r.version
    })), DASH_COLORS, '文档', 'spec_version');
  renderSimpleBars(document.getElementById('chart-systems'),
    d.topSystems.map(r => ({ ...r, dim: 'system', dimValue: r.name })), '#722ed1');
  renderCoverage(document.getElementById('chart-coverage'), d.kpis);
  renderSimpleBars(document.getElementById('chart-status'),
    d.statusDistribution.map(r => ({ ...r, dim: 'status', dimValue: r.code })), '#fa8c16');
}

// ---- 部门分组横条 ----
function renderDepartmentChart(el, groups) {
  el.classList.remove('donut-chart');
  const accepted = groups.accepted || [];
  const scheduled = groups.scheduled || [];
  const scheduledMap = new Map(scheduled.map(r => [r.name, r.value]));
  const names = Array.from(new Set(accepted.map(r => r.name).concat(scheduled.map(r => r.name))));
  if (!names.length) { el.innerHTML = dashEmpty('暂无部门数据'); return; }
  const max = Math.max(1, ...accepted.map(r => r.value), ...scheduled.map(r => r.value));
  const bar = (label, value, color, dim, row) => `
    <div class="bar-row"${dashClickAttrs(dim, row.name, row.name, { ...row, value })}><span class="bar-label">${label}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.round(value / max * 100)}%;background:${color}"></div></div>
      <span class="bar-value">${value}</span></div>`;
  el.innerHTML = names.map(name => `
    <div class="bar-group">
      <div class="bar-group-title">${esc(name)}</div>
      ${bar('受理', accepted.find(r => r.name === name)?.value || 0, '#1890ff', 'dept_accepted', { name })}
      ${bar('已排期', scheduledMap.get(name) || 0, '#52c41a', 'dept_scheduled', { name })}
    </div>`).join('') +
    '<div class="chart-legend"><span><i style="background:#1890ff"></i>受理</span><span><i style="background:#52c41a"></i>已排期</span></div>';
}

// ---- 通用横条 ----
function renderSimpleBars(el, rows, color) {
  el.classList.remove('donut-chart');
  if (!rows || !rows.length) { el.innerHTML = dashEmpty('暂无数据'); return; }
  const max = Math.max(1, ...rows.map(r => r.value));
  el.innerHTML = rows.map(r => `
    <div class="bar-row"${dashClickAttrs(r.dim, r.dimValue, r.name, r)}><span class="bar-label" title="${dashAttr(r.name)}">${esc(r.name)}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.round(r.value / max * 100)}%;background:${color}"></div></div>
      <span class="bar-value">${r.value}</span></div>`).join('');
}

// ---- 环形图 ----
function renderDonut(el, rows, colors, centerLabel, dim) {
  el.innerHTML = '';
  el.classList.add('donut-chart');
  const total = rows.reduce((s, r) => s + r.value, 0);
  if (!total) { el.innerHTML = dashEmpty('暂无数据'); return; }

  const C = 2 * Math.PI * 52;
  const svgEl = svgNode('svg', { viewBox: '0 0 140 140', class: 'donut-svg' });
  svgEl.appendChild(svgNode('circle', { cx: 70, cy: 70, r: 52, fill: 'none', stroke: '#f0f0f0', 'stroke-width': 16 }));
  let offset = 0;
  rows.forEach((r, i) => {
    const len = C * r.value / total;
    const attrs = {
      cx: 70, cy: 70, r: 52, fill: 'none',
      stroke: colors[i % colors.length], 'stroke-width': 16,
      'stroke-dasharray': `${len} ${C - len}`, 'stroke-dashoffset': -offset,
      transform: 'rotate(-90 70 70)'
    };
    if (dim && r.value > 0) {
      attrs['data-dim'] = dim;
      attrs['data-value'] = r.dimValue !== undefined ? r.dimValue : r.name;
      attrs['data-label'] = r.name;
      attrs.class = 'chart-clickable';
    }
    svgEl.appendChild(svgNode('circle', attrs));
    offset += len;
  });
  svgEl.appendChild(svgNode('text', { x: 70, y: 68, 'text-anchor': 'middle', class: 'donut-value' }, String(total)));
  svgEl.appendChild(svgNode('text', { x: 70, y: 86, 'text-anchor': 'middle', class: 'donut-label' }, centerLabel || '合计'));
  el.appendChild(svgEl);

  const legend = document.createElement('div');
  legend.className = 'donut-legend';
  legend.innerHTML = rows.map((r, i) => `
    <div class="legend-row"${dashClickAttrs(dim, r.dimValue, r.name, r)}>
      <span class="legend-dot" style="background:${colors[i % colors.length]}"></span>
      <span class="legend-name" title="${dashAttr(r.name)}">${esc(r.name)}</span>
      <span class="legend-value">${r.value}</span></div>`).join('');
  el.appendChild(legend);
}

// ---- 月度趋势折线 ----
function renderTrendChart(el, rows) {
  el.classList.remove('donut-chart');
  el.innerHTML = '';
  if (!rows || !rows.length) { el.innerHTML = dashEmpty('暂无趋势数据'); return; }
  if (rows.length === 1) {
    renderSimpleBars(el, [
      { name: '受理需求单', value: rows[0].accepted, dim: 'trend_accepted', dimValue: rows[0].month },
      { name: '已排期需求单', value: rows[0].scheduled, dim: 'trend_scheduled', dimValue: rows[0].month }
    ], '#1890ff');
    return;
  }

  const W = 720, H = 220, l = 38, r = 14, t = 14, b = 30;
  const max = Math.max(1, ...rows.reduce((a, x) => a.concat([x.accepted, x.scheduled]), []));
  // 刻度取整数步长，避免小数最大值时出现 5/4/3/1/0 这类跳号
  const ticks = Math.min(4, max);
  const stepY = Math.ceil(max / ticks);
  const yMax = stepY * ticks;
  const svgEl = svgNode('svg', { viewBox: `0 0 ${W} ${H}`, class: 'trend-svg', preserveAspectRatio: 'none' });

  for (let i = 0; i <= ticks; i++) {
    const y = t + (H - t - b) * i / ticks;
    svgEl.appendChild(svgNode('line', { x1: l, y1: y, x2: W - r, y2: y, stroke: '#eee', 'stroke-width': 1 }));
    svgEl.appendChild(svgNode('text', { x: l - 6, y: y + 4, 'text-anchor': 'end', class: 'axis-label' },
      String((ticks - i) * stepY)));
  }

  const step = (W - l - r) / (rows.length - 1);
  const points = key => rows.map((row, i) => [
    l + i * step,
    t + (H - t - b) * (1 - row[key] / yMax)
  ]);
  [['accepted', '#1890ff', 'trend_accepted', '受理'], ['scheduled', '#52c41a', 'trend_scheduled', '已排期']]
    .forEach(([key, color, dim, label]) => {
      const pts = points(key);
      svgEl.appendChild(svgNode('polyline', {
        points: pts.map(p => p.join(',')).join(' '), fill: 'none',
        stroke: color, 'stroke-width': 2.5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round'
      }));
      pts.forEach((p, idx) => {
        const attrs = { cx: p[0], cy: p[1], r: 3, fill: '#fff', stroke: color, 'stroke-width': 2 };
        if (rows[idx][key] > 0) {
          attrs['data-dim'] = dim;
          attrs['data-value'] = rows[idx].month;
          attrs['data-label'] = `${rows[idx].month} ${label}`;
          attrs.class = 'chart-clickable';
        }
        svgEl.appendChild(svgNode('circle', attrs));
      });
    });
  rows.forEach((row, i) => {
    if (rows.length <= 12 || i % 2 === 0) {
      const attrs = { x: l + i * step, y: H - 8, 'text-anchor': 'middle', class: 'axis-label' };
      if (row.accepted > 0) {
        attrs['data-dim'] = 'trend';
        attrs['data-value'] = row.month;
        attrs['data-label'] = row.month;
        attrs.class = 'chart-clickable';
      }
      svgEl.appendChild(svgNode('text', attrs, row.month.slice(5) + '月'));
    }
  });
  el.appendChild(svgEl);
  const legend = document.createElement('div');
  legend.className = 'chart-legend';
  legend.innerHTML = '<span><i style="background:#1890ff"></i>受理</span><span><i style="background:#52c41a"></i>已排期</span>';
  el.appendChild(legend);
}

// ---- 覆盖率仪表条 ----
function renderCoverage(el, k) {
  el.classList.remove('donut-chart');
  const items = [
    { label: '排期覆盖率', value: k.scheduleRate, sub: `${k.scheduledOrders} / ${k.acceptedOrders} 单`, color: '#1890ff' },
    { label: '立项率', value: k.projectRate, sub: `${k.projects} / ${k.scheduledOrders} 单`, color: '#52c41a' },
    { label: '需规版本覆盖', value: k.specVersionCoverage, sub: '已归档需规的排期版本占比', color: '#722ed1' },
    { label: '需求点排期率', value: k.pointScheduleRate, sub: `${k.scheduledPoints} / ${k.points} 点`, color: '#fa8c16' }
  ];
  el.innerHTML = items.map(it => `
    <div class="gauge-row">
      <div class="gauge-head"><span>${esc(it.label)}</span><b>${it.value}%</b></div>
      <div class="gauge-track"><div class="gauge-fill" style="width:${Math.min(100, Math.max(0, it.value))}%;background:${it.color}"></div></div>
      <div class="gauge-sub">${esc(it.sub)}</div>
    </div>`).join('');
}
