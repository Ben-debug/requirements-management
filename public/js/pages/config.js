/**
 * 配置管理页面
 * 配置项 CRUD、路径设置、模板管理
 */

// ---- 业务参数 / 系统配置 Tab 切换 ----
function switchConfigTab(tab) {
  document.querySelectorAll('#page-config .tab-item').forEach(el => el.classList.toggle('active', el.dataset.tab === tab));
  document.querySelectorAll('#page-config .tab-content').forEach(el => el.style.display = el.id === 'tab-' + tab ? 'block' : 'none');
}

// ---- 配置分区折叠与搜索 ----
function toggleConfigSection(header) {
  const section = header.closest('.config-section');
  if (!section) return;
  const collapsed = section.classList.toggle('collapsed');
  const arrow = header.querySelector('.arrow');
  if (arrow) arrow.classList.toggle('open', !collapsed);
}

function filterConfigGroups() {
  const input = document.getElementById('config-search');
  const status = document.getElementById('config-search-status');
  const kw = String(input?.value || '').trim().toLowerCase();
  let hitGroups = 0;
  document.querySelectorAll('#page-config .config-section').forEach(section => {
    let sectionHit = false;
    section.querySelectorAll('.config-group').forEach(group => {
      const title = (group.querySelector('.config-group-header .title')?.textContent || '').toLowerCase();
      const titleHit = !!kw && title.includes(kw);
      let itemHits = 0;
      group.querySelectorAll('.config-item').forEach(item => {
        const hit = !!kw && (titleHit || (item.textContent || '').toLowerCase().includes(kw));
        item.classList.toggle('config-search-hidden', !!kw && !hit);
        item.classList.toggle('config-search-hit', hit && !titleHit);
        if (hit) itemHits++;
      });
      const groupHit = !!kw && (titleHit || itemHits > 0);
      group.classList.toggle('config-search-hidden', !!kw && !groupHit);
      if (groupHit) {
        hitGroups++;
        sectionHit = true;
        const body = group.querySelector('.config-group-body');
        const arrow = group.querySelector('.config-group-header .arrow');
        if (body) body.classList.add('open');
        if (arrow) arrow.classList.add('open');
      }
    });
    section.classList.toggle('config-search-hidden', !!kw && !sectionHit);
    if (kw && sectionHit) section.classList.remove('collapsed');
  });
  if (status) status.textContent = kw ? `找到 ${hitGroups} 个匹配分组` : '';
}

function clearConfigSearch() {
  const input = document.getElementById('config-search');
  if (!input) return;
  input.value = '';
  filterConfigGroups();
}

// ---- 加载下拉选项（页面初始化用）----
async function loadDropdowns() {
  try {
    const [depts, vers, sys, ftypes] = await Promise.all([
      api('/api/config/department'), api('/api/config/version'), api('/api/config/system'), api('/api/config/file_type')
    ]);
    fillSelect('department', depts.data, '请选择业务部门');
    fillSelect('detail-schedule-version', vers.data, '请选择版本');
    fillSelect('edit-schedule-version', vers.data, '请选择版本');
    fillSelect('file-type', ftypes.data, '选择文件类型');
  } catch (e) { console.error("loadDropdowns error:", e); }
}

// ---- 导航菜单显示模块 ----
const NAV_MODULE_LABELS = {
  dashboard: '📊 数据概览（始终显示）',
  orders: '📄 需求单管理',
  meetings: '📅 排期管理',
  files: '📎 流转文件',
  specs: '📋 需规归档',
  ledgers: '🗂️ 工作台账',
  dbinspect: '🗃️ 源表查询（只读）',
  config: '⚙️ 参数配置（始终显示）'
};

async function loadNavModules() {
  const list = document.getElementById('nav-modules-list');
  if (!list) return;
  try {
    const d = await api('/api/nav-modules');
    const selected = d.data || [];
    list.innerHTML = Object.keys(NAV_MODULE_LABELS).map(key => {
      const locked = key === 'config' || key === 'dashboard';
      const checked = locked || selected.includes(key);
      return `<label class="nav-module-item${locked ? ' disabled' : ''}"><input type="checkbox" data-module="${key}"${checked ? ' checked' : ''}${locked ? ' disabled' : ''}> ${esc(NAV_MODULE_LABELS[key])}</label>`;
    }).join('');
    const status = document.getElementById('nav-modules-status');
    if (status) status.textContent = `已显示 ${selected.length} 个模块`;
  } catch (e) { /* 读取失败时保留已有界面，不阻断配置页 */ }
}

async function saveNavModules() {
  const list = document.getElementById('nav-modules-list');
  if (!list) return;
  const modules = Array.from(list.querySelectorAll('input[data-module]:checked')).map(el => el.dataset.module);
  try {
    const d = await api('/api/nav-modules', { method: 'PUT', body: JSON.stringify({ modules }) });
    showToast(d.message || '导航菜单已更新', 'success');
    applyNavVisibility(d.data);
    const status = document.getElementById('nav-modules-status');
    if (status) status.textContent = `已显示 ${d.data.length} 个模块`;
    if (!isNavModuleVisible(state.currentPage)) navigate(getFirstVisibleModule());
  } catch (e) { showToast(e.message, 'error'); }
}

// ---- 加载配置 ----
function escAttr(s) { return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
const CONFIG_LABELS = { department: '业务部门', version: '上线版本', system: '涉及改造系统', file_type: '流转文件类型', project: '项目', tag: '需求单标签', system_alias: '系统别名（格式：标准系统名=别名1,别名2）' };
let editingConfigLabel = null;

async function loadConfig() {
  try {
    const d = await api('/api/config');
    const data = d.data;
    const configPathEl = document.getElementById('config-file-path');
    if (configPathEl && d.config_path) {
      configPathEl.innerHTML = `📄 配置文件路径：<code style="background:#f5f5f5;padding:2px 8px;border-radius:4px;font-size:12px;word-break:break-all">${esc(d.config_path)}</code>`;
    }
    const hints = { system_alias: '<p style="font-size:13px;color:#999;margin-bottom:12px">格式：<code>标准系统名=别名1,别名2</code>，例如 <code>清算系统=清算,清算平台</code>；文件名含别名即自动匹配到标准系统。支持「修改」，仅影响后续扫描。</p>' };
    ['department', 'version', 'system', 'file_type', 'project', 'tag', 'system_alias'].forEach(cat => {
      const body = document.getElementById(`config-body-${cat}`);
      const count = document.getElementById(`config-${cat}-count`);
      const items = data[cat] || [];
      const hint = hints[cat] || '';
      if (count) count.textContent = `${items.length}项`;
      if (!body) return;
      if (!items.length) {
        body.innerHTML = hint + '<div class="empty-state"><div class="icon">⚙️</div><p>暂无配置</p></div><div style="margin-top:8px"><button class="btn btn-sm btn-primary" onclick="showAddConfig(\'' + cat + '\')">＋ 添加</button></div>';
        return;
      }
      const editable = ['system_alias', 'department', 'project', 'version'].indexOf(cat) !== -1;
      body.innerHTML = hint + items.map(item =>
        `<div class="config-item" draggable="true" data-cat="${escAttr(cat)}" data-label="${escAttr(item)}" ondragstart="configDragStart(event)" ondragover="configDragOver(event)" ondrop="configDrop(event)" ondragend="configDragEnd(event)">`
        + `<span><span class="config-drag-handle" title="按住拖拽调整顺序">⠿</span>${esc(item)}</span>`
        + `<span style="display:flex;gap:4px">${editable ? '<button class="btn btn-sm" onclick="editConfigItemFromEvent(event)">修改</button>' : ''}<button class="btn btn-sm btn-danger" onclick="deleteConfigItemFromEvent(event)">删除</button></span></div>`
      ).join('') + `<div style="margin-top:8px"><button class="btn btn-sm btn-primary" onclick="showAddConfig('${cat}')">＋ 添加</button></div>`;
    });
  } catch (e) { console.error(e); }
  loadPaths();
  loadTemplateStatus();
  loadBackups();
  loadNavModules();
  loadDbInspectTables();
  filterConfigGroups();
}

function showAddConfig(cat) {
  editingConfigLabel = null;
  document.getElementById('config-modal-title').textContent = `添加${CONFIG_LABELS[cat] || '配置项'}`;
  document.getElementById('config-label-text').textContent = `${CONFIG_LABELS[cat] || '配置项'}名称 *`;
  document.getElementById('config-category-input').value = cat;
  document.getElementById('config-item-input').value = '';
  document.getElementById('config-rename-options').style.display = 'none';
  openModal('config-modal');
  document.getElementById('config-item-input').focus();
}

// 系统别名只影响后续扫描；部门/项目/版本可选择是否同步更新历史数据
function showEditConfig(cat, label) {
  editingConfigLabel = label;
  document.getElementById('config-modal-title').textContent = `修改${CONFIG_LABELS[cat] || '配置项'}`;
  document.getElementById('config-label-text').textContent = `${CONFIG_LABELS[cat] || '配置项'} *`;
  document.getElementById('config-category-input').value = cat;
  document.getElementById('config-item-input').value = label;
  const hasAlias = ['department', 'project', 'version', 'tag'].indexOf(cat) !== -1;
  document.getElementById('config-rename-options').style.display = hasAlias ? 'block' : 'none';
  if (hasAlias) {
    const first = document.querySelector('input[name="rename-update-history"][value="0"]');
    if (first) first.checked = true;
    loadRenameImpact(cat, label);
  }
  openModal('config-modal');
  document.getElementById('config-item-input').focus();
}

// 预览部门/项目改名将影响的历史记录条数
async function loadRenameImpact(cat, label) {
  const el = document.getElementById('config-rename-impact');
  if (!el) return;
  if (!label) { el.textContent = ''; return; }
  el.textContent = '正在统计影响范围...';
  try {
    const d = await api(`/api/config/${encodeURIComponent(cat)}/rename-impact?label=` + encodeURIComponent(label));
    const x = d.data || {};
    const detail = cat === 'project'
      ? `排期记录 ${x.schedules} 条`
      : cat === 'version'
        ? `需求点 ${x.points} 条、排期 ${x.schedules} 条、需规文档 ${x.specDocs} 条`
        : cat === 'tag'
          ? `需求单 ${x.orders} 条`
          : `需求单 ${x.orders} 条、关联部门 ${x.relatedOrders} 条、需规文档 ${x.specDocs} 条`;
    el.innerHTML = `将影响：${detail}（共 ${x.total} 条）。`;
  } catch (e) { el.textContent = '无法统计影响范围：' + (e.message || '未知错误'); }
}

function editConfigItemFromEvent(e) {
  const item = e.target.closest('.config-item');
  if (item && item.dataset.cat) showEditConfig(item.dataset.cat, item.dataset.label);
}

async function addConfigItem() {
  const cat = document.getElementById('config-category-input').value;
  const lbl = document.getElementById('config-item-input').value.trim();
  if (!lbl) { showToast('请输入名称', 'error'); return; }
  try {
    if (editingConfigLabel !== null) {
      const updateHistory = ['department', 'project', 'version', 'tag'].indexOf(cat) !== -1 &&
        !!document.querySelector('input[name="rename-update-history"][value="1"]:checked');
      const r = await api(`/api/config/${encodeURIComponent(cat)}/${encodeURIComponent(editingConfigLabel)}`, {
        method: 'PUT', body: JSON.stringify({ label: lbl, update_history: updateHistory })
      });
      showToast(r.message || '已修改', 'success');
    } else {
      await api('/api/config', { method: 'POST', body: JSON.stringify({ category: cat, label: lbl }) });
      showToast('添加成功', 'success');
    }
    editingConfigLabel = null;
    closeModal('config-modal');
    loadConfig();
  } catch (e) {}
}

async function deleteConfigItem(cat, label) {
  if (!confirm('确定删除？')) return;
  try {
    await api(`/api/config/${encodeURIComponent(cat)}/${encodeURIComponent(label)}`, { method: 'DELETE' });
    showToast('已删除', 'success');
    loadConfig();
  } catch (e) {}
}

function deleteConfigItemFromEvent(e) {
  const item = e.target.closest('.config-item');
  if (item && item.dataset.cat) deleteConfigItem(item.dataset.cat, item.dataset.label);
}

// ---- 业务参数拖拽排序 ----
let configDragLabel = null;
let configDragCat = null;

function configDragStart(e) {
  const item = e.target.closest('.config-item');
  if (!item || !item.dataset.cat) return;
  configDragCat = item.dataset.cat;
  configDragLabel = item.dataset.label;
  item.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', configDragLabel);
}

function configDragOver(e) {
  const item = e.target.closest('.config-item');
  if (!item || item.dataset.cat !== configDragCat || item.dataset.label === configDragLabel) return;
  e.preventDefault();
  item.classList.add('drag-over');
}

function configDragEnd(e) {
  document.querySelectorAll('.config-item').forEach(el => el.classList.remove('dragging', 'drag-over'));
  configDragLabel = null;
  configDragCat = null;
}

async function configDrop(e) {
  const item = e.target.closest('.config-item');
  if (!item) return;
  e.preventDefault();
  item.classList.remove('drag-over');
  const cat = item.dataset.cat;
  const target = item.dataset.label;
  if (cat !== configDragCat || !configDragLabel || target === configDragLabel) return;
  const body = document.getElementById('config-body-' + cat);
  if (!body) return;
  const labels = Array.from(body.querySelectorAll('.config-item')).map(el => el.dataset.label);
  const from = labels.indexOf(configDragLabel);
  const to = labels.indexOf(target);
  if (from < 0 || to < 0) return;
  labels.splice(from, 1);
  labels.splice(to, 0, configDragLabel);
  try {
    await api('/api/config/' + encodeURIComponent(cat) + '/order', { method: 'PUT', body: JSON.stringify({ labels }) });
    showToast('顺序已保存', 'success');
    loadConfig();
  } catch (err) { showToast(err.message || '排序失败', 'error'); loadConfig(); }
}

// ---- 关联部门复选框 ----
function loadRelatedDeptCheckboxes(selected) {
  const container = document.getElementById('related-departments');
  if (!container) return;
  const deptSel = document.getElementById('department');
  const selectedDept = deptSel ? deptSel.value : '';
  api('/api/config/department').then(d => {
    const depts = (d.data || []).filter(x => x !== selectedDept);
    container.innerHTML = depts.map(dept =>
      `<label class="checkbox-label"><input type="checkbox" name="related_departments" value="${esc(dept)}" ${selected.includes(dept) ? 'checked' : ''}> ${esc(dept)}</label>`
    ).join('');
  }).catch(() => {});
}

function onDeptChange() { loadRelatedDeptCheckboxes([]); }

// ---- 路径设置 ----
async function loadPaths() {
  try {
    const r = await fetch('/api/config/paths');
    const d = await r.json();
    if (!d.success) return;
    const p = d.data;
    document.getElementById('path-data-dir').value = p.data_dir || '';
    document.getElementById('path-flow-files').value = p.flow_files_dir || '';
    document.getElementById('path-meeting-files').value = p.meeting_files_dir || '';
    document.getElementById('path-service-order').value = p.service_order_dir || '';
    document.getElementById('path-spec-docs').value = p.spec_docs_dir || '';
    document.getElementById('path-data-dir').placeholder = p.defaults?.data_dir || 'data/';
    document.getElementById('path-flow-files').placeholder = p.defaults?.flow_files_dir || 'public/uploads/flow_files/';
    document.getElementById('path-meeting-files').placeholder = p.defaults?.meeting_files_dir || 'public/uploads/meeting_files/';
    document.getElementById('path-service-order').placeholder = p.defaults?.service_order_dir || 'public/uploads/service_orders/';
    document.getElementById('path-spec-docs').placeholder = p.defaults?.spec_docs_dir || 'public/uploads/spec_docs/';
  } catch (e) { console.error("loadPaths error:", e); }
  document.getElementById('path-save-status').textContent = '';
}

function onPathChange() {
  document.getElementById('path-save-status').textContent = '⚠️ 已修改，点击保存';
}

async function savePaths() {
  const btn = document.querySelector('button[onclick="savePaths()"]');
  btn.disabled = true;
  btn.textContent = '保存中...';
  try {
    const r = await fetch('/api/config/paths', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data_dir: document.getElementById('path-data-dir').value.trim(),
        flow_files_dir: document.getElementById('path-flow-files').value.trim(),
        meeting_files_dir: document.getElementById('path-meeting-files').value.trim(),
        service_order_dir: document.getElementById('path-service-order').value.trim(),
        spec_docs_dir: document.getElementById('path-spec-docs').value.trim()
      })
    });
    const d = await r.json();
    if (d.success) {
      showToast(d.message, 'success');
      document.getElementById('path-save-status').textContent = '✅ 已保存';
      loadPaths();
    } else {
      showToast(d.message, 'error');
    }
  } catch (e) {
    showToast('保存失败', 'error');
  }
  btn.disabled = false;
  btn.textContent = '保存路径设置';
}

// ---- 访问口令修改 ----
async function changePassword() {
  const current = document.getElementById('pwd-current').value;
  const password = document.getElementById('pwd-new').value;
  const confirm = document.getElementById('pwd-confirm').value;
  const status = document.getElementById('pwd-change-status');
  if (!current) { showToast('请输入当前口令', 'error'); return; }
  if (password.length < 6) { showToast('新口令至少 6 位', 'error'); return; }
  if (password !== confirm) { showToast('两次输入的新口令不一致', 'error'); return; }
  const btn = document.querySelector('button[onclick="changePassword()"]');
  const orig = btn?.textContent || '修改口令';
  if (btn) { btn.disabled = true; btn.textContent = '修改中...'; }
  try {
    await api('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ current, password, confirm })
    });
    showToast('口令已修改，当前会话已更新，其它会话需重新登录', 'success');
    ['pwd-current', 'pwd-new', 'pwd-confirm'].forEach(id => { document.getElementById(id).value = ''; });
    if (status) status.textContent = '✅ 已生效';
  } catch (e) {
    showToast(e.message || '修改失败', 'error');
    if (status) status.textContent = '❌ ' + (e.message || '修改失败');
  } finally { if (btn) { btn.disabled = false; btn.textContent = orig; } }
}

// ---- 文件夹选择器 ----
let folderPickerTarget = null;

async function openFolderPicker(targetInputId, fallbackPath) {
  folderPickerTarget = targetInputId;
  document.getElementById('folder-picker-target').value = targetInputId;
  const el = document.getElementById(targetInputId);
  const ph = String(el?.placeholder || '').trim();
  // 占位文案可能只是提示文字（如“选择升级包解压后的目录”），只有形如路径才可作为起始目录
  const looksLikePath = /^([A-Za-z]:[\\/]|[\\/])/.test(ph);
  const currentPath = el?.value || fallbackPath || (looksLikePath ? ph : '');
  await browseDir(currentPath);
  openModal('folder-picker-modal');
}

async function browseDir(dirPath) {
  try {
    // 不传 path 时由服务端按运行平台选择默认根目录，避免客户端/服务端平台判断不一致
    const url = dirPath ? '/api/config/browse?path=' + encodeURIComponent(dirPath) : '/api/config/browse';
    const r = await fetch(url);
    const d = await r.json();
    if (!d.success) { showToast(d.message, 'error'); return; }
    const data = d.data;
    document.getElementById('folder-picker-current').textContent = '📂 ' + data.current;

    const drivesEl = document.getElementById('folder-picker-drives');
    if (drivesEl) {
      const drives = data.drives || [];
      drivesEl.style.display = drives.length ? 'flex' : 'none';
      drivesEl.innerHTML = drives.map(drive => {
        const active = data.current && data.current[0].toUpperCase() === drive[0].toUpperCase();
        const urlPath = drive.replace(/\\/g, '/');
        return `<button type="button" class="btn btn-sm${active ? ' btn-primary' : ''}" onclick="browseDir('${urlPath}')" title="切换到磁盘 ${esc(drive)}">${esc(drive)}</button>`;
      }).join('');
    }

    const upBtn = document.getElementById('folder-picker-up-btn');
    upBtn.style.display = data.parent ? 'inline-flex' : 'none';
    upBtn.onclick = () => browseDir(data.parent);

    document.getElementById('folder-picker-select-btn').onclick = () => {
      document.getElementById(folderPickerTarget).value = data.current;
      document.getElementById('folder-picker-target').value = '';
      if (folderPickerTarget && folderPickerTarget.indexOf('path-') === 0) {
        document.getElementById('path-save-status').textContent = '⚠️ 已修改，点击保存';
      }
      closeModal('folder-picker-modal');
    };

    const list = document.getElementById('folder-picker-list');
    if (!data.subdirs.length) {
      list.innerHTML = '<div style="padding:20px;text-align:center;color:#999">(空目录，无子文件夹)</div>';
      return;
    }
    let html = '';
    data.subdirs.forEach(function (dir) {
      var safePath = (data.current + '/' + dir).replace(/\\/g, '/');
      html += '<div class="folder-picker-item" style="padding:10px 14px;cursor:pointer;border-bottom:1px solid #f0f0f0;display:flex;align-items:center;gap:8px" onclick="browseDir(\'' + safePath + '\')" onmouseover="this.style.background=\'#f5f5f5\'" onmouseout="this.style.background=\'\'">';
      html += '<span style="font-size:16px">📁</span> <span style="font-size:14px">' + esc(dir) + '</span></div>';
    });
    list.innerHTML = html;
  } catch (e) { showToast('无法读取目录', 'error'); }
}

// ---- 模板管理 ----
function fmtTemplateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso).slice(0, 19).replace('T', ' ');
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

async function loadTemplateStatus() {
  try {
    const r = await fetch('/api/config/assessment-template');
    const d = await r.json();
    const statusEl = document.getElementById('template-status');
    const countEl = document.getElementById('config-template-status');
    if (!d.success || !d.data) return;
    const t = d.data;
    const dirHtml = `<div style="margin-top:6px;font-size:12px;color:#666">📂 模板目录：<code style="background:#f5f5f5;padding:2px 6px;border-radius:4px;word-break:break-all">${esc(t.dir || '')}</code></div>`;
    const dlBtn = document.querySelector('button[onclick="downloadAssessmentTemplate()"]');
    if (dlBtn) dlBtn.disabled = !t.exists;
    statusEl.style.display = 'block';
    if (t.exists) {
      statusEl.innerHTML = '✅ 模板已上传，可用于生成需求意向书及评估表'
        + dirHtml
        + `<div style="margin-top:4px;font-size:12px;color:#666">🕒 最后更新：${esc(fmtTemplateTime(t.updated_at))} · 文件名：${esc(t.filename)}</div>`;
      statusEl.style.background = '#f6ffed';
      statusEl.style.borderColor = '#b7eb8f';
      if (countEl) countEl.textContent = '✅ 已上传';
    } else {
      statusEl.innerHTML = '⚠️ 未上传模板。请上传 .docx 格式的 Word 模板文件'
        + dirHtml
        + '<div style="margin-top:4px;font-size:12px;color:#999">上传后将存放于上述目录，可随时下载更新。</div>';
      statusEl.style.background = '#fffbe6';
      statusEl.style.borderColor = '#ffe58f';
      if (countEl) countEl.textContent = '⚠️ 未上传';
    }
  } catch (e) { console.error('loadTemplateStatus error:', e); }
}

function downloadAssessmentTemplate() {
  location.href = '/api/config/assessment-template/download';
}

async function uploadTemplate() {
  const input = document.getElementById('template-upload-input');
  if (!input.files.length) { showToast('请选择 .docx 模板文件', 'error'); return; }
  const file = input.files[0];
  if (!file.name.toLowerCase().endsWith('.docx')) { showToast('仅支持 .docx 格式', 'error'); return; }
  const fd = new FormData();
  fd.append('file', file);
  try {
    const r = await fetch('/api/config/assessment-template', { method: 'POST', body: fd });
    const d = await r.json();
    if (!d.success) throw new Error(d.message);
    showToast('模板上传成功', 'success');
    input.value = '';
    loadTemplateStatus();
  } catch (e) { showToast(e.message, 'error'); }
}

async function deleteTemplate() {
  if (!confirm('确定删除模板文件？')) return;
  try {
    const r = await fetch('/api/config/assessment-template', { method: 'DELETE' });
    const d = await r.json();
    if (!d.success) throw new Error(d.message);
    showToast('模板已删除', 'success');
    loadTemplateStatus();
  } catch (e) { showToast(e.message, 'error'); }
}

// ---- 应用升级包检查（只读）----
const UPGRADE_STATUS_LABELS = {
  ok: ['✅ 校验通过，可升级', '#f6ffed', '#b7eb8f', '#52c41a'],
  same: ['⏸️ 版本相同，无需升级', '#f5f5f5', '#d9d9d9', '#666'],
  older: ['⚠️ 升级包版本低于当前版本', '#fffbe6', '#ffe58f', '#fa8c16'],
  incompatible: ['⚠️ 升级包适用版本与当前版本不匹配', '#fffbe6', '#ffe58f', '#fa8c16'],
  invalid: ['❌ 升级包校验未通过', '#fff2f0', '#ffccc7', '#ff4d4f']
};

async function checkUpgradePackage() {
  const pkgPath = String(document.getElementById('upgrade-package-path')?.value || '').trim();
  const statusEl = document.getElementById('upgrade-status');
  const resultEl = document.getElementById('upgrade-check-result');
  if (!pkgPath) { showToast('请先选择升级包目录', 'error'); return; }
  const btn = document.querySelector('button[onclick="checkUpgradePackage()"]');
  const orig = btn?.textContent || '🔍 检查升级包';
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 检查中...'; }
  if (statusEl) statusEl.textContent = '检查中...';
  try {
    const r = await api('/api/upgrade/check', { method: 'POST', body: JSON.stringify({ path: pkgPath }) });
    renderUpgradeCheck(r.data);
  } catch (e) {
    if (resultEl) resultEl.innerHTML = '<div style="padding:10px 14px;background:#fff2f0;border:1px solid #ffccc7;border-radius:6px;color:#ff4d4f;font-size:13px">' + esc(e.message || '检查失败') + '</div>';
    if (statusEl) statusEl.textContent = '检查失败';
  } finally { if (btn) { btn.disabled = false; btn.textContent = orig; } }
}

function renderUpgradeCheck(r) {
  const statusEl = document.getElementById('upgrade-status');
  const resultEl = document.getElementById('upgrade-check-result');
  if (!resultEl || !r) return;
  const [label, bg, border, color] = UPGRADE_STATUS_LABELS[r.status] || UPGRADE_STATUS_LABELS.invalid;
  if (statusEl) statusEl.textContent = label;
  const applyBtn = document.getElementById('upgrade-apply-btn');
  if (applyBtn) applyBtn.disabled = r.status !== 'ok';
  const items = [
    ['当前版本', r.currentVersion], ['升级包版本', r.packageVersion],
    ['适用起始版本', r.fromVersion || '未限定'], ['文件校验', `${r.verifiedFiles}/${r.fileCount} 通过`],
    ['文件总大小', fmtBackupSize(r.totalBytes)]
  ];
  const rows = items.map(([k, v]) => `<div><span style="color:#999">${esc(k)}：</span>${esc(v === null || v === '' ? '—' : String(v))}</div>`).join('');
  const issues = (r.issues || []).length
    ? `<div style="margin-top:8px;color:#ff4d4f;font-size:12px"><b>问题：</b><ul style="margin:4px 0 0 18px">${r.issues.map(i => '<li>' + esc(i) + '</li>').join('')}</ul></div>` : '';
  const changelog = r.changelog ? `<div style="margin-top:8px;font-size:12px;color:#666;white-space:pre-wrap">${esc(r.changelog)}</div>` : '';
  resultEl.innerHTML = `<div style="padding:12px 14px;background:${bg};border:1px solid ${border};border-radius:6px;color:${color}">
    <div style="font-weight:600;font-size:14px">${label}</div>
    <div style="margin-top:8px;display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:6px;font-size:13px;color:#555">${rows}</div>
    ${changelog}${issues}
    <div style="margin-top:10px;font-size:12px;color:#999">目录：${esc(r.path || '')}</div>
  </div>`;
}

function clearUpgradeCheck() {
  const input = document.getElementById('upgrade-package-path');
  const resultEl = document.getElementById('upgrade-check-result');
  const statusEl = document.getElementById('upgrade-status');
  const applyBtn = document.getElementById('upgrade-apply-btn');
  if (input) input.value = '';
  if (resultEl) resultEl.innerHTML = '';
  if (statusEl) statusEl.textContent = '';
  if (applyBtn) applyBtn.disabled = true;
}

let upgradePollTimer = null;
function pollUpgradeStatus() {
  if (upgradePollTimer) clearInterval(upgradePollTimer);
  let ticks = 0, fails = 0;
  const statusEl = document.getElementById('upgrade-status');
  const stop = () => { if (upgradePollTimer) clearInterval(upgradePollTimer); upgradePollTimer = null; };
  upgradePollTimer = setInterval(async () => {
    ticks++;
    try {
      const r = await fetch('/api/upgrade/status');
      if (!r.ok) throw new Error('status ' + r.status);
      const d = await r.json();
      if (!d.success) throw new Error(d.message || '状态读取失败');
      fails = 0;
      const s = d.data || {};
      if (statusEl) statusEl.textContent = s.status === 'idle' ? '等待升级启动...' : (s.message || s.status);
      if (s.status === 'done') {
        stop();
        showToast('升级完成，服务正在重启，请稍后刷新页面', 'success');
        setTimeout(() => location.reload(), 4000);
      } else if (s.status === 'failed') {
        stop();
        showToast('升级失败，已回滚并重启旧版本：' + ((s.issues || []).join('；') || s.message || ''), 'error');
      }
    } catch (e) {
      fails++;
      if (fails >= 3) {
        stop();
        if (statusEl) statusEl.textContent = '服务正在重启，请稍后刷新页面';
        showToast('服务正在重启，请稍后手动刷新页面', 'info');
      }
    }
    if (ticks >= 90) {
      stop();
      showToast('升级等待超时，请手动检查服务状态', 'error');
    }
  }, 2000);
}

async function applyUpgrade() {
  const pkgPath = String(document.getElementById('upgrade-package-path')?.value || '').trim();
  if (!pkgPath) { showToast('请先选择升级包目录', 'error'); return; }
  if (!confirm('确定执行升级吗？\n\n1. 将先备份现有程序文件（不改动 data 数据目录）\n2. 升级完成后服务自动重启\n3. 所有在线会话将断开，需重新登录\n\n建议升级前先到「数据备份」做一次完整备份。')) return;
  const btn = document.getElementById('upgrade-apply-btn');
  const statusEl = document.getElementById('upgrade-status');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 升级中...'; }
  if (statusEl) statusEl.textContent = '正在启动升级...';
  try {
    const r = await api('/api/upgrade/apply', { method: 'POST', body: JSON.stringify({ path: pkgPath }) });
    showToast(r.message || '升级已启动', 'success');
    pollUpgradeStatus();
  } catch (e) {
    showToast(e.message || '升级启动失败', 'error');
    if (statusEl) statusEl.textContent = '升级启动失败';
    if (btn) { btn.disabled = false; btn.textContent = '🚀 立即升级并重启'; }
  }
}

// ---- 数据备份 ----
function fmtBackupSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

async function loadBackups() {
  const listEl = document.getElementById('backup-list');
  const countEl = document.getElementById('backup-count');
  const statusEl = document.getElementById('backup-status');
  if (!listEl) return;
  try {
    const d = await api('/api/backup/list');
    const items = d.data || [];
    if (countEl) countEl.textContent = items.length + ' 份';
    if (statusEl) statusEl.textContent = '';
    if (!items.length) {
      listEl.innerHTML = '<div class="empty-state"><div class="icon">💾</div><p>暂无备份</p></div>';
      return;
    }
    listEl.innerHTML = items.map(b => {
      const name = esc(b.name || '');
      const time = String(b.created_at || '').replace('T', ' ').slice(0, 19);
      const size = fmtBackupSize(b.size_bytes);
      const tag = b.include_uploads ? '含上传文件' : '仅数据';
      return `<div class="config-item" style="align-items:center">
        <span>💾 ${name}<span style="font-size:12px;color:#999;margin-left:10px">${esc(time)} · ${size} · ${tag}</span></span>
        <span style="display:flex;gap:4px">
          <button class="btn btn-sm" onclick="downloadBackup('${name}')">📥 下载</button>
          <button class="btn btn-sm btn-danger" onclick="deleteBackup('${name}')">删除</button>
        </span></div>`;
    }).join('');
  } catch (e) {
    listEl.innerHTML = '<div style="padding:16px;color:#a8071a;text-align:center">无法加载备份列表：' + esc(e.message) + '</div>';
  }
}

async function createBackup() {
  const btn = document.querySelector('button[onclick="createBackup()"]');
  const statusEl = document.getElementById('backup-status');
  const include = !!(document.getElementById('backup-include-uploads') || {}).checked;
  if (btn) { btn.disabled = true; btn.textContent = '备份中...'; }
  if (statusEl) statusEl.textContent = '正在生成备份，请稍候...';
  try {
    const r = await api('/api/backup', {
      method: 'POST',
      body: JSON.stringify({ include_uploads: include })
    });
    showToast(r.message || '备份已创建', 'success');
    if (statusEl) statusEl.textContent = '最近备份：' + (r.data ? r.data.name : '');
    loadBackups();
  } catch (e) {
    showToast(e.message || '备份失败', 'error');
    if (statusEl) statusEl.textContent = '❌ ' + (e.message || '备份失败');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '💾 立即备份'; }
  }
}

async function deleteBackup(name) {
  if (!confirm('确定删除备份 ' + name + '？删除后无法恢复。')) return;
  try {
    await api('/api/backup/' + encodeURIComponent(name), { method: 'DELETE' });
    showToast('备份已删除', 'success');
    loadBackups();
  } catch (e) { showToast(e.message || '删除失败', 'error'); }
}

function downloadBackup(name) {
  location.href = '/api/backup/' + encodeURIComponent(name) + '/download';
}

// ---- 只读源表查询 ----
let dbInspectTables = [];
let dbInspectColumns = [];
let dbInspectSeq = 0;

function dbInspectCurrentTable() {
  const sel = document.getElementById('db-inspect-table');
  const name = sel ? sel.value : '';
  return dbInspectTables.find(t => t.name === name) || null;
}

async function loadDbInspectTables() {
  const sel = document.getElementById('db-inspect-table');
  if (!sel) return;
  try {
    const d = await api('/api/db/tables');
    dbInspectTables = d.data || [];
    const previous = sel.value;
    sel.innerHTML = dbInspectTables.map(t =>
      `<option value="${escAttr(t.name)}">${esc(t.label)}（${Number(t.rowCount) || 0} 条）</option>`
    ).join('');
    if (previous && dbInspectTables.some(t => t.name === previous)) sel.value = previous;
    const count = document.getElementById('db-inspect-count');
    if (count) count.textContent = dbInspectTables.length + ' 张表';
    onDbInspectTableChange();
  } catch (e) {
    const status = document.getElementById('db-inspect-status');
    if (status) status.textContent = '表结构加载失败：' + (e.message || '未知错误');
  }
}

function onDbInspectTableChange() {
  const table = dbInspectCurrentTable();
  dbInspectColumns = table ? table.columns : [];
  const hasDate = !!(table && table.dateField);
  ['db-inspect-date-label', 'db-inspect-date-from', 'db-inspect-date-to'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.visibility = hasDate ? 'visible' : 'hidden';
  });
  dbInspectQuery(1);
}

function dbInspectParams() {
  const q = new URLSearchParams();
  q.set('table', (document.getElementById('db-inspect-table') || {}).value || '');
  const keyword = String((document.getElementById('db-inspect-keyword') || {}).value || '').trim();
  if (keyword) q.set('keyword', keyword);
  const from = (document.getElementById('db-inspect-date-from') || {}).value || '';
  const to = (document.getElementById('db-inspect-date-to') || {}).value || '';
  if (from) q.set('date_from', from);
  if (to) q.set('date_to', to);
  q.set('page_size', (document.getElementById('db-inspect-page-size') || {}).value || '50');
  return q;
}

async function dbInspectQuery(page) {
  const q = dbInspectParams();
  q.set('page', String(Math.max(1, parseInt(page, 10) || 1)));
  const seq = ++dbInspectSeq;
  const status = document.getElementById('db-inspect-status');
  if (status) status.textContent = '查询中...';
  try {
    const d = await api('/api/db/query?' + q.toString());
    if (seq !== dbInspectSeq) return;  // 过期响应不覆盖最新结果
    renderDbInspectResult(d.data);
    if (status) status.textContent = '';
  } catch (e) {
    if (seq !== dbInspectSeq) return;
    if (status) status.textContent = '查询失败：' + (e.message || '未知错误');
  }
}

function renderDbInspectResult(r) {
  const box = document.getElementById('db-inspect-result');
  const pager = document.getElementById('db-inspect-pagination');
  if (!box) return;
  if (!r || !r.items || !r.items.length) {
    box.innerHTML = '<div class="empty-state"><div class="icon">🔍</div><p>没有匹配的记录</p></div>';
    if (pager) pager.innerHTML = '';
    return;
  }
  const cols = dbInspectColumns.length ? dbInspectColumns
    : Object.keys(r.items[0]).map(k => ({ name: k, label: k, type: 'text' }));
  const head = cols.map(c => `<th>${esc(c.label)}</th>`).join('');
  const body = r.items.map(row => '<tr>' + cols.map(c => {
    const raw = row[c.name];
    const text = raw === null || raw === undefined || raw === '' ? '—' : String(raw);
    return `<td style="max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escAttr(text)}">${esc(text)}</td>`;
  }).join('') + '</tr>').join('');
  box.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
  if (!pager) return;
  if (r.totalPages <= 1) {
    pager.innerHTML = `<div class="page-info" style="margin:0 auto">共 ${r.total} 条</div>`;
    return;
  }
  const p = r.page, n = r.totalPages;
  pager.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;width:100%">
    <div>
      <button class="page-btn" onclick="dbInspectQuery(1)" ${p <= 1 ? 'disabled' : ''}>«</button>
      <button class="page-btn" onclick="dbInspectQuery(${p - 1})" ${p <= 1 ? 'disabled' : ''}>‹</button>
      <span class="page-info">第 ${p}/${n} 页（共 ${r.total} 条）</span>
      <button class="page-btn" onclick="dbInspectQuery(${p + 1})" ${p >= n ? 'disabled' : ''}>›</button>
      <button class="page-btn" onclick="dbInspectQuery(${n})" ${p >= n ? 'disabled' : ''}>»</button>
    </div>
    <div style="font-size:12px;color:#999">只读查询 · 最多 200 行/页</div>
  </div>`;
}

function dbInspectReset() {
  const keyword = document.getElementById('db-inspect-keyword');
  const from = document.getElementById('db-inspect-date-from');
  const to = document.getElementById('db-inspect-date-to');
  if (keyword) keyword.value = '';
  if (from) from.value = '';
  if (to) to.value = '';
  dbInspectQuery(1);
}

function dbInspectExport() {
  const q = dbInspectParams();
  location.href = '/api/db/export?' + q.toString();
}
