/**
 * 数据概览首页
 * 全部图表使用原生 SVG / CSS 绘制，无外部库、无 CDN（系统离线部署）
 */
const DASH_COLORS = ['#1890ff', '#52c41a', '#722ed1', '#fa8c16', '#13c2c2', '#eb2f96', '#faad14', '#8c8c8c'];
const DASH_PRESETS = ['year', 'month', 'all'];
const MAX_CUSTOM_MONTHS = 120;

function dashPad2(n) { return String(n).padStart(2, '0'); }

/** 与后端 customRangeError 同口径的轻量校验，避免无效请求 */
function dashRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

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
/** 统一拼接周期参数：custom 时带 start/end，保证概览/下钻/导出口径一致 */
function dashboardParams(extra) {
  const params = new URLSearchParams({ period: state.dashboardPeriod || 'year', ...(extra || {}) });
  if (state.dashboardPeriod === 'custom' && state.dashboardRange) {
    params.set('start', state.dashboardRange.start);
    params.set('end', state.dashboardRange.end);
  }
  // 全选等价于不限部门，不传参；未选则传哨兵值以得到空结果
  const opts = state.dashboardDeptOptions || [];
  const sel = state.dashboardDepartments || [];
  if (opts.length && sel.length < opts.length) {
    params.set('departments', sel.length ? sel.join(',') : '__NONE__');
  }
  return params;
}

// ---- 提出部门多选（统计范围的一部分）----
function toggleDashDeptPanel() {
  const p = document.getElementById('dash-dept-panel');
  if (!p) return;
  const open = p.style.display !== 'none';
  p.style.display = open ? 'none' : 'block';
  if (!open) renderDashDeptOptions();
}

function closeDashDeptPanel() {
  const p = document.getElementById('dash-dept-panel');
  if (p) p.style.display = 'none';
}

function updateDashDeptLabel() {
  const el = document.getElementById('dash-dept-label');
  if (!el) return;
  const opts = state.dashboardDeptOptions || [];
  const sel = state.dashboardDepartments || [];
  if (!opts.length || sel.length === opts.length) el.textContent = '全部';
  else if (!sel.length) el.textContent = '未选';
  else if (sel.length <= 2) el.textContent = sel.join('、');
  else el.textContent = sel.length + ' 个';
}

function renderDashDeptOptions() {
  const list = document.getElementById('dash-dept-list');
  if (!list) return;
  const opts = state.dashboardDeptOptions || [];
  const sel = state.dashboardDepartments || [];
  list.innerHTML = opts.length
    ? opts.map(d => `<label class="dash-dept-option"><input type="checkbox" value="${dashAttr(d)}"${sel.indexOf(d) !== -1 ? ' checked' : ''} data-on="change" data-action="onDashDeptChange"> <span>${esc(d)}</span></label>`).join('')
    : '<div class="dash-dept-empty">暂无可选部门</div>';
  const all = document.getElementById('dash-dept-all');
  if (all) all.checked = opts.length > 0 && sel.length === opts.length;
  updateDashDeptLabel();
}

function onDashDeptChange() {
  const sel = [];
  document.querySelectorAll('#dash-dept-list input[type=checkbox]:checked').forEach(cb => sel.push(cb.value));
  state.dashboardDepartments = sel;
  const all = document.getElementById('dash-dept-all');
  if (all) all.checked = sel.length === (state.dashboardDeptOptions || []).length;
  updateDashDeptLabel();
  loadDashboard();
}

function toggleAllDashDepts(checked) {
  document.querySelectorAll('#dash-dept-list input[type=checkbox]').forEach(cb => { cb.checked = checked; });
  state.dashboardDepartments = checked ? (state.dashboardDeptOptions || []).slice() : [];
  updateDashDeptLabel();
  loadDashboard();
}

function setDashboardPeriod(period) {
  if (DASH_PRESETS.indexOf(period) === -1) return;
  state.dashboardPeriod = period;
  state.dashboardRange = null;
  state.drilldown = null;
  closeModal('drilldown-modal');
  loadDashboard();
}

// ---- 自定义统计范围 ----
function openCustomRangeModal() {
  const now = new Date();
  const today = `${now.getFullYear()}-${dashPad2(now.getMonth() + 1)}-${dashPad2(now.getDate())}`;
  const r = state.dashboardRange;
  document.getElementById('dash-date-start').value = r ? r.start : `${now.getFullYear()}-01-01`;
  document.getElementById('dash-date-end').value = r ? r.end : today;
  document.getElementById('dash-range-error').textContent = '';
  openModal('custom-range-modal');
}

function confirmCustomRange() {
  const start = document.getElementById('dash-date-start').value;
  const end = document.getElementById('dash-date-end').value;
  const err = document.getElementById('dash-range-error');
  if (!dashRealDate(start) || !dashRealDate(end)) {
    err.textContent = '请选择完整的开始与结束日期';
    return;
  }
  if (start > end) { err.textContent = '开始日期不能晚于结束日期'; return; }
  const months = (+end.slice(0, 4) - +start.slice(0, 4)) * 12 + (+end.slice(5, 7) - +start.slice(5, 7));
  if (months > MAX_CUSTOM_MONTHS) {
    err.textContent = `统计范围不能超过 ${MAX_CUSTOM_MONTHS} 个月`;
    return;
  }
  state.dashboardPeriod = 'custom';
  state.dashboardRange = { start, end };
  state.drilldown = null;
  closeModal('custom-range-modal');
  closeModal('drilldown-modal');
  loadDashboard();
}

// ---- 导出概览 / 下钻明细 ----
function exportDashboard() {
  doExport('/api/dashboard/export?' + dashboardParams().toString());
}

function drillQuery(extra) {
  const s = state.drilldown || {};
  return dashboardParams({ dimension: s.dim || '', value: s.value || '', ...(extra || {}) }).toString();
}

function exportDrilldown() {
  if (!state.drilldown) return;
  doExport('/api/dashboard/drilldown?' + drillQuery({ export: '1' }));
}

function gotoDrilldownPage(page) {
  loadDrilldown(page);
}

/** 图表点击事件委托：分组后有多个 .dash-grid，每个只绑定一次 */
function bindDashboardDelegation() {
  const handler = e => {
    const grid = e.currentTarget;
    const t = e.target.closest('[data-dim]');
    if (!t || !grid.contains(t)) return;
    openDrilldown(t.dataset.dim, t.dataset.value, t.dataset.label || t.dataset.value);
  };
  document.querySelectorAll('.dash-grid').forEach(grid => {
    if (grid.dataset.dashBound) return;
    grid.dataset.dashBound = '1';
    grid.addEventListener('click', handler);
    grid.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handler(e); }
    });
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
          return `<td><button class="btn btn-sm" data-action="viewOrder" data-args='[${Number(row.detail) || 0}]'>详情</button></td>`;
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
  document.querySelectorAll('.dash-toolbar [data-period]').forEach(b => {
    b.classList.toggle('active', b.dataset.period === period);
  });
  bindDashboardDelegation();
  try {
    const d = await api('/api/dashboard/overview?' + dashboardParams().toString());
    const data = d.data;
    state.dashboardData = data;

    // 首次加载用后端返回的可选部门初始化多选，默认全选（全选即不限部门）
    if (!(state.dashboardDeptOptions || []).length && Array.isArray(d.filters?.departments)) {
      state.dashboardDeptOptions = d.filters.departments.slice();
      state.dashboardDepartments = state.dashboardDeptOptions.slice();
      renderDashDeptOptions();
    }

    renderKpis(data.kpis);

    const m = data.meta;
    let rangeText = m.period === 'all'
      ? '统计范围：全部数据'
      : `统计范围：${m.rangeStart} 至 ${m.rangeEnd}`;
    const opts = state.dashboardDeptOptions || [];
    const sel = state.dashboardDepartments || [];
    if (opts.length && sel.length !== opts.length) {
      rangeText += ` · 提出部门：${sel.length ? sel.join('、') : '未选'}`;
    }
    document.getElementById('dash-range').textContent = rangeText;

    const k = data.kpis;
    const hasData = k.acceptedOrders || k.specDocs || k.meetings || k.flowFiles || k.points;
    document.getElementById('dash-empty').style.display = hasData ? 'none' : 'block';
    document.getElementById('dash-sections').style.display = hasData ? '' : 'none';
    if (hasData) renderAllCharts(data);
  } catch (e) {
    showToast(e.message || '概览数据加载失败', 'error');
    document.getElementById('dash-kpis').innerHTML =
      `<div class="kpi-card">加载失败，请刷新重试（${esc(e.message || '未知错误')}）</div>`;
  }
}

// ---- KPI 卡片 ----
function renderKpis(k) {
  // 覆盖率类指标全部写明分子/分母；版本覆盖因跨实体、可超 100% 不再展示
  const cards = [
    { label: '受理需求单', value: k.acceptedOrders, sub: '本期提出的需求单', icon: '📄', tone: 'blue' },
    {
      label: '已排期需求单', value: k.scheduledOrders, sub: `占受理 ${k.scheduleRate}%`, icon: '📅', tone: 'green',
      tip: '已排期需求单数 ÷ 受理需求单数；已排期含部分排期'
    },
    { label: '需求点', value: k.points, sub: `已排期 ${k.scheduledPoints} 个`, icon: '🧩', tone: 'purple' },
    {
      label: '排期覆盖率', value: k.scheduleRate + '%', sub: `${k.scheduledOrders} / ${k.acceptedOrders} 单`,
      icon: '🎯', tone: 'cyan', tip: '排期覆盖率 = 已排期需求单数 ÷ 受理需求单数'
    },
    { label: '需规文档', value: k.specDocs, sub: '当前库存 · 不受周期过滤', icon: '📋', tone: 'orange' },
    { label: 'CCB 会议', value: k.meetings, sub: `流转文件 ${k.flowFiles} 份`, icon: '🤝', tone: 'pink' }
  ];
  document.getElementById('dash-kpis').innerHTML = cards.map(c => `
    <div class="kpi-card kpi-${c.tone}"${c.tip ? ` title="${dashAttr(c.tip)}"` : ''}>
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

// ---- 部门分组柱状图：部门为横轴，受理/已排期为柱高 ----
function renderDepartmentChart(el, groups) {
  el.classList.remove('donut-chart');
  const accepted = groups.accepted || [];
  const scheduled = groups.scheduled || [];
  const scheduledMap = new Map(scheduled.map(r => [r.name, r.value]));
  const names = Array.from(new Set(accepted.map(r => r.name).concat(scheduled.map(r => r.name))));
  if (!names.length) { el.innerHTML = dashEmpty('暂无部门数据'); return; }

  const H = 250, l = 38, r = 14, t = 16, b = 36;
  // viewBox 宽度贴合实际容器，避免 preserveAspectRatio=none 把文字横向拉伸放大；
  // 与趋势图共用同一套边距，按 96px/部门预留 10px 轴标签的显示空间
  const W = Math.max(el.clientWidth || 0, names.length * 96, 720);
  const max = Math.max(1, ...accepted.map(r => r.value), ...scheduled.map(r => r.value));
  const ticks = Math.min(4, max);
  const stepY = Math.ceil(max / ticks);
  const yMax = stepY * ticks;
  const svgEl = svgNode('svg', { viewBox: `0 0 ${W} ${H}`, class: 'dept-bar-svg', preserveAspectRatio: 'none' });
  if (W > 720) svgEl.style.minWidth = W + 'px';

  // Y 轴刻度
  for (let i = 0; i <= ticks; i++) {
    const y = t + (H - t - b) * i / ticks;
    svgEl.appendChild(svgNode('line', { x1: l, y1: y, x2: W - r, y2: y, stroke: '#eee', 'stroke-width': 1 }));
    svgEl.appendChild(svgNode('text', { x: l - 6, y: y + 4, 'text-anchor': 'end', class: 'axis-label' },
      String((ticks - i) * stepY)));
  }

  const step = (W - l - r) / names.length;
  const plotH = H - t - b;
  const barW = Math.min(18, step * 0.3);
  names.forEach((name, i) => {
    const cx = l + (i + 0.5) * step;
    const av = accepted.find(x => x.name === name)?.value || 0;
    const sv = scheduledMap.get(name) || 0;
    [['受理', av, '#1890ff', 'dept_accepted'], ['已排期', sv, '#52c41a', 'dept_scheduled']]
      .forEach(([label, value, color, dim], j) => {
        const x = cx + (j === 0 ? -barW - 2 : 2);
        const h = plotH * value / yMax;
        const attrs = { x, y: t + plotH - h, width: barW, height: Math.max(0, h), rx: 2, fill: color };
        if (value > 0) {
          attrs['data-dim'] = dim;
          attrs['data-value'] = name;
          attrs['data-label'] = `${name} ${label}`;
          attrs.class = 'chart-clickable';
          svgEl.appendChild(svgNode('text', {
            x: x + barW / 2, y: t + plotH - h - 4, 'text-anchor': 'middle', class: 'bar-value-label', fill: color
          }, String(value)));
        }
        svgEl.appendChild(svgNode('rect', attrs));
      });
    // 部门名水平居中，与趋势图 X 轴使用同一标签样式；完整名称保留在 title 中
    const xLabel = svgNode('text', {
      x: cx, y: H - 10, 'text-anchor': 'middle', class: 'axis-label'
    }, name);
    xLabel.appendChild(svgNode('title', {}, name));
    svgEl.appendChild(xLabel);
  });
  el.innerHTML = '';
  el.appendChild(svgEl);
  const legend = document.createElement('div');
  legend.className = 'chart-legend';
  legend.innerHTML = '<span><i style="background:#1890ff"></i>受理</span><span><i style="background:#52c41a"></i>已排期</span>';
  el.appendChild(legend);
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

  // 与部门图一致：viewBox 宽度贴合容器，避免 preserveAspectRatio=none 拉伸轴标签字体；
  // 自定义范围可跨越多年，按每月 36px 撑开画布并横向滚动
  const W = Math.max(el.clientWidth || 0, rows.length * 36, 720), H = 220, l = 38, r = 14, t = 16, b = 36;
  const max = Math.max(1, ...rows.reduce((a, x) => a.concat([x.accepted, x.scheduled]), []));
  // 刻度取整数步长，避免小数最大值时出现 5/4/3/1/0 这类跳号
  const ticks = Math.min(4, max);
  const stepY = Math.ceil(max / ticks);
  const yMax = stepY * ticks;
  const svgEl = svgNode('svg', { viewBox: `0 0 ${W} ${H}`, class: 'trend-svg', preserveAspectRatio: 'none' });
  if (W > 720) svgEl.style.minWidth = W + 'px';

  for (let i = 0; i <= ticks; i++) {
    const y = t + (H - t - b) * i / ticks;
    svgEl.appendChild(svgNode('line', { x1: l, y1: y, x2: W - r, y2: y, stroke: '#eee', 'stroke-width': 1 }));
    svgEl.appendChild(svgNode('text', { x: l - 6, y: y + 4, 'text-anchor': 'end', class: 'axis-label' },
      String((ticks - i) * stepY)));
  }

  const step = (W - l - r) / (rows.length - 1);
  // 桶多时按步长抽稀，最多约 12 个标签/数值，最后一个始终保留
  const labelStep = Math.max(1, Math.ceil(rows.length / 12));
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
        // 曲线上直接标注数值，便于读取具体数字
        if (rows[idx][key] > 0 && (idx % labelStep === 0 || idx === rows.length - 1)) {
          svgEl.appendChild(svgNode('text', {
            x: p[0], y: p[1] - 8, 'text-anchor': 'middle', class: 'trend-value-label', fill: color
          }, String(rows[idx][key])));
        }
      });
    });
  rows.forEach((row, i) => {
    if (i % labelStep === 0 || i === rows.length - 1) {
      const attrs = { x: l + i * step, y: H - 10, 'text-anchor': 'middle', class: 'axis-label' };
      if (row.accepted > 0) {
        attrs['data-dim'] = 'trend';
        attrs['data-value'] = row.month;
        attrs['data-label'] = row.month;
        attrs.class = 'axis-label chart-clickable';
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
  // 只保留口径清晰的三个比率，并写明分子/分母；版本覆盖跨实体且可超 100%，已移除
  const items = [
    {
      label: '排期覆盖率', value: k.scheduleRate, sub: `${k.scheduledOrders} / ${k.acceptedOrders} 单`,
      tip: '已排期需求单数 ÷ 受理需求单数', color: '#1890ff'
    },
    {
      label: '立项率', value: k.projectRate, sub: `${k.projects} / ${k.scheduledOrders} 单`,
      tip: '立项需求单数 ÷ 已排期需求单数', color: '#52c41a'
    },
    {
      label: '需求点排期率', value: k.pointScheduleRate, sub: `${k.scheduledPoints} / ${k.points} 点`,
      tip: '已排期需求点数 ÷ 需求点数', color: '#fa8c16'
    }
  ];
  el.innerHTML = items.map(it => `
    <div class="gauge-row" title="${dashAttr(it.tip)}">
      <div class="gauge-head"><span>${esc(it.label)}</span><b>${it.value}%</b></div>
      <div class="gauge-track"><div class="gauge-fill" style="width:${Math.min(100, Math.max(0, it.value))}%;background:${it.color}"></div></div>
      <div class="gauge-sub">${esc(it.sub)} · ${esc(it.tip)}</div>
    </div>`).join('');
}
