// ---- 公共 UI 组件 ----

/** 填充下拉框 */
function fillSelect(id, items, placeholder) {
  const el = document.getElementById(id); if (!el) return;
  el.innerHTML = `<option value="">${placeholder}</option>`;
  items.forEach(i => { const o = document.createElement('option'); o.value = i; o.textContent = i; el.appendChild(o); });
}

/** 会议展示文案：兜底会议 '-' 只显示标识，不显示占位日期 */
function formatMeetingLabel(name, date) {
  return name === '-' ? '-（未开会排期）' : `${name} (${date || ''})`;
}

/** 渲染系统多选复选框 */
function renderSystemCheckboxes(containerId, systems, selectedArr) {
  const container = document.getElementById(containerId); if (!container) return;
  container.innerHTML = '';
  (systems||[]).forEach(s => {
    const label = document.createElement('label');
    label.style.cssText = 'display:inline-flex;align-items:center;gap:4px;padding:6px 10px;margin:3px;border:1px solid #d9d9d9;border-radius:4px;cursor:pointer;font-size:13px';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.value = s; cb.className = 'system-cb';
    if (selectedArr && selectedArr.includes(s)) cb.checked = true;
    label.appendChild(cb); label.appendChild(document.createTextNode(s));
    label.onmouseover = () => label.style.borderColor = '#1890ff';
    label.onmouseout = () => label.style.borderColor = '#d9d9d9';
    container.appendChild(label);
  });
}

/** 获取选中的系统列表 */
function getSelectedSystems(containerId) {
  const root = containerId ? document.getElementById(containerId) : document;
  return Array.from(root.querySelectorAll('.system-cb:checked')).map(cb => cb.value);
}

/** 参数配置折叠/展开 */
function toggleConfigGroup(header) {
  const body = header.nextElementSibling;
  const arrow = header.querySelector('.arrow');
  body.classList.toggle('open');
  arrow.classList.toggle('open');
}

/** 显示导入/导出结果弹窗 */
function showResultModal(options) {
  const { title, type, stats, warnings, filename } = options;
  document.getElementById('result-modal-title').textContent = title || '📊 结果';
  let html = '';
  const icon = type === 'success' ? '✅' : type === 'error' ? '❌' : 'ℹ️';
  html += `<div style="text-align:center;font-size:16px;font-weight:600;margin-bottom:16px">${icon} ${type === 'success' ? '操作成功' : type === 'error' ? '操作失败' : ''}</div>`;
  if (stats && stats.length) {
    html += '<div style="background:#f6ffed;border:1px solid #b7eb8f;border-radius:6px;padding:12px;margin-bottom:12px;display:flex;flex-wrap:wrap;gap:8px">';
    stats.forEach(s => {
      html += `<div style="flex:1;min-width:100px;text-align:center"><div style="font-size:22px;font-weight:700;color:#52c41a">${s.count}</div><div style="font-size:12px;color:#666">${s.label}</div></div>`;
    });
    html += '</div>';
  }
  if (filename) {
    html += `<div style="background:#fff7e6;border:1px solid #ffd591;border-radius:6px;padding:10px 12px;margin-bottom:12px;font-size:13px;color:#666">📎 ${esc(filename)}</div>`;
  }
  if (warnings && warnings.length) {
    html += `<div style="background:#fffbe6;border:1px solid #ffe58f;border-radius:6px;padding:10px 12px">`;
    html += `<div style="font-weight:600;font-size:13px;color:#d48806;margin-bottom:6px">⚠️ 警告（${warnings.length}条）</div>`;
    html += `<div style="max-height:200px;overflow-y:auto;font-size:13px;color:#666">`;
    warnings.forEach(w => { html += `<div style="padding:2px 0">• ${esc(w)}</div>`; });
    html += '</div></div>';
  }
  document.getElementById('result-modal-body').innerHTML = html;
  openModal('result-modal');
}

/** 填充筛选下拉框（排期查询页用）：与 fillSelect 实现一致，保留旧调用名 */
const fillFilter = fillSelect;

// ---- 通用多选筛选下拉（隐藏 select multiple 为唯一状态源）----
function msGetValues(id) {
  const sel = document.getElementById(id);
  return sel ? Array.from(sel.selectedOptions || []).map(o => o.value) : [];
}

function msOptionLabel(sel, value) {
  const opt = Array.from(sel.options || []).find(o => o.value === value);
  return opt ? (opt.textContent || opt.value) : value;
}

function msUpdateLabel(id) {
  const sel = document.getElementById(id);
  const label = document.getElementById(id + '-label');
  if (!sel || !label) return;
  const vals = msGetValues(id);
  const placeholder = sel.dataset.placeholder || '全部';
  const labels = vals.map(v => msOptionLabel(sel, v));
  if (!vals.length || (sel.options.length && vals.length === sel.options.length)) label.textContent = placeholder;
  else if (labels.length <= 2) label.textContent = labels.join('、');
  else label.textContent = labels.length + ' 个';
  label.title = labels.join('、');
}

function msRenderPanel(id) {
  const sel = document.getElementById(id);
  const list = document.getElementById(id + '-list');
  if (!sel || !list) return;
  const vals = msGetValues(id);
  list.innerHTML = '';
  Array.from(sel.options).forEach(o => {
    const label = document.createElement('label');
    label.className = 'ms-option';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = o.value;
    cb.checked = vals.indexOf(o.value) !== -1;
    cb.onchange = () => msOnOptionChange(id, o.value, cb.checked);
    const span = document.createElement('span');
    span.textContent = o.textContent || o.value;
    label.appendChild(cb);
    label.appendChild(span);
    list.appendChild(label);
  });
  if (!sel.options.length) {
    const empty = document.createElement('div');
    empty.className = 'ms-empty';
    empty.textContent = '暂无可选项';
    list.appendChild(empty);
  }
  const all = document.getElementById(id + '-all');
  if (all) all.checked = sel.options.length > 0 && vals.length === sel.options.length;
}

function msOnOptionChange(id, value, checked) {
  const sel = document.getElementById(id);
  if (!sel) return;
  const opt = Array.from(sel.options).find(o => o.value === value);
  if (opt) opt.selected = checked;
  const all = document.getElementById(id + '-all');
  if (all) all.checked = sel.options.length > 0 && msGetValues(id).length === sel.options.length;
  msUpdateLabel(id);
}

function msSetValues(id, values) {
  const sel = document.getElementById(id);
  if (!sel) return;
  const set = new Set(values || []);
  Array.from(sel.options).forEach(o => { o.selected = set.has(o.value); });
  msRenderPanel(id);
  msUpdateLabel(id);
}

function msSetOptions(id, options, placeholder) {
  const sel = document.getElementById(id);
  if (!sel) return;
  const prev = msGetValues(id);
  sel.innerHTML = '';
  (options || []).forEach(v => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = v;
    if (prev.indexOf(v) !== -1) o.selected = true;
    sel.appendChild(o);
  });
  if (placeholder) sel.dataset.placeholder = placeholder;
  msRenderPanel(id);
  msUpdateLabel(id);
}

function msToggleAll(id, checked) {
  const sel = document.getElementById(id);
  if (!sel) return;
  Array.from(sel.options).forEach(o => { o.selected = checked; });
  msRenderPanel(id);
  msUpdateLabel(id);
}

function msClosePanels(exceptId) {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  document.querySelectorAll('.ms-panel').forEach(p => {
    if (!exceptId || p.id !== exceptId + '-panel') p.style.display = 'none';
  });
}

function msTogglePanel(id) {
  const panel = document.getElementById(id + '-panel');
  if (!panel) return;
  const open = panel.style.display !== 'none';
  msClosePanels();
  if (!open) { panel.style.display = 'block'; msRenderPanel(id); }
}

/** 将筛选参数对象拼为查询串；数组值输出重复参数，与后端多选口径一致 */
function buildFilterQuery(params) {
  const parts = [];
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v == null || v === '') return;
    if (Array.isArray(v)) {
      v.forEach(item => { if (item != null && item !== '') parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(item)}`); });
    } else {
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    }
  });
  return parts.join('&');
}

/** 通用折叠：流转文件分组（同步箭头状态） */
function toggleFileGroup(el) {
  if (!el) return;
  el.nextElementSibling?.classList.toggle('collapsed');
  el.querySelector('.group-arrow')?.classList.toggle('collapsed');
}

/** 通用折叠：需求点批次正文 */
function toggleBatchCollapsed(el) {
  el?.nextElementSibling?.classList.toggle('batch-collapsed');
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('click', e => {
    if (e.target && e.target.closest && e.target.closest('.ms-wrap')) return;
    msClosePanels();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') msClosePanels(); });
}
