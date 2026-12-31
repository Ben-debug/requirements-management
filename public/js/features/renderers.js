/**
 * 公共渲染工具
 * 分页、卡片、文件项等可复用渲染函数
 */

// ---- 分页渲染 ----
function renderPagination(containerId, r, gotoFn, pageSizeSelectId) {
  const c = document.getElementById(containerId);
  if (!c) return;
  if (!r || r.totalPages <= 1) { c.innerHTML = ''; return; }
  const selId = pageSizeSelectId || (containerId + '-page-size');
  c.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;width:100%">
    <div>
      <button class="page-btn" data-action="${gotoFn}" data-args='[1]' ${r.page <= 1 ? 'disabled' : ''}>«</button>
      <button class="page-btn" data-action="${gotoFn}" data-args='[${r.page - 1}]' ${r.page <= 1 ? 'disabled' : ''}>‹</button>
      <span class="page-info">第 ${r.page}/${r.totalPages} 页 (共${r.total}条)</span>
      <button class="page-btn" data-action="${gotoFn}" data-args='[${r.page + 1}]' ${r.page >= r.totalPages ? 'disabled' : ''}>›</button>
      <button class="page-btn" data-action="${gotoFn}" data-args='[${r.totalPages}]' ${r.page >= r.totalPages ? 'disabled' : ''}>»</button>
    </div>
    <div style="display:flex;align-items:center;gap:6px">
      <span style="font-size:12px;color:#999">每页</span>
      <select id="${selId}" data-on="change" data-action="${gotoFn}" data-args='[1]' style="padding:4px 6px;border:1px solid #d9d9d9;border-radius:4px;font-size:12px">
        <option value="10">10</option>
        <option value="20">20</option>
        <option value="50">50</option>
        <option value="100">100</option>
      </select>
    </div>
  </div>`;
  // Set the page size select to current value
  const sel = c.querySelector('select');
  if (sel) sel.value = r.pageSize || 10;
}

// ---- 文件打开方式：可预览类型在浏览器中打开，其余类型下载 ----
// base 为资源基础路径，如 /api/files/6、/api/meetings/3/file、/api/specs/5
// 省略时默认按流转文件处理（兼容原有调用）
function fileOpenInfo(f, base) {
  var baseUrl = base || ('/api/files/' + f.id);
  var name = f.original_name || f.file_name || f.name || '';
  var ext = (name.split('.').pop() || '').toLowerCase();
  var previewable = ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'txt'].indexOf(ext) !== -1;
  return {
    previewable: previewable,
    url: baseUrl + (previewable ? '/preview' : '/open'),
    downloadUrl: baseUrl + '/download',
    title: previewable ? '在浏览器中打开' : '本机打开所在目录 / 远程下载'
  };
}

// ---- 文件项 HTML ----
function fileItemHtml(f) {
  var filePath = f.file_path || '';
  var pathHtml = filePath ? '<div style="font-size:11px;color:#bbb;margin-top:2px;word-break:break-all" title="本地路径">📂 ' + esc(filePath) + '</div>' : '';
  var open = fileOpenInfo(f);
  var previewBtn = open.previewable
    ? '<a class="btn btn-sm" href="/api/files/' + f.id + '/preview" target="_blank" title="在浏览器中打开">👁 预览</a>'
    : '';
  return '<div class="file-item"><div class="file-info"><span class="file-type">' + esc(f.file_type) + '</span><span><a href="' + open.url + '" style="color:#333;text-decoration:none" title="' + open.title + '" target="_blank">' + esc(f.original_name) + '</a>' + pathHtml + '</span></div><div class="action-group">' + previewBtn + '<a class="btn btn-sm" href="/api/files/' + f.id + '/download" target="_blank" title="下载文件">📥 下载</a><button class="btn btn-sm btn-danger" data-action="deleteFile" data-args="[' + f.id + ']">删除</button></div></div>';
}

// ---- 排期卡片渲染 ----
function renderScheduledCard(s, opts) {
  opts = opts || {};
  const systems = s.system ? s.system.split(',').map(x => x.trim()).filter(Boolean) : [];
  const batchTag = s.sub_batch ? ` <span style="font-size:11px;color:#1890ff;background:#f0f5ff;padding:1px 6px;border-radius:3px">${esc(s.order_number)}-${esc(s.sub_batch)}</span>` : '';
  const projTag = s.is_project ? '<span class="sched-tag">📋 已立项</span>' : '';
  return `<div class="schedule-card" style="margin-bottom:6px">
    <div class="sched-header">
      <div class="sched-title">${esc(s.point_number)}${batchTag}</div>
      ${opts.showActions ? `<div class="action-group"><button class="btn btn-sm" data-action="openEditScheduleModalFromMeeting" data-args='[${s.id}]'>修改</button><button class="btn btn-sm btn-danger" data-action="deleteScheduleFromMeeting" data-args='[${s.id}]'>移除</button></div>` : ''}
      ${opts.showMeeting ? `<div style="font-size:12px;color:#888">${esc(formatMeetingLabel(s.meeting_name, s.meeting_date))}</div>` : ''}
    </div>
    <div class="sched-meta">${esc(s.point_description).replace(/\n/g, '<br>')}</div>
    ${opts.showDepartment && s.department ? `<div class="sched-meta">部门: ${esc(s.department)}</div>` : ''}
    <div class="sched-tags">${systems.map(sys => `<span class="sched-tag">📦 ${esc(sys)}</span>`).join('')}<span class="sched-tag">🏷️ ${esc(s.version)}</span>${projTag}</div>
  </div>`;
}

// ---- 三级折叠列表：需求单 → 子单 → 点 ----
function renderScheduleHierarchy(schedules, renderPointFn) {
  const orderGroups = {};
  schedules.forEach(s => {
    const key = s.order_number;
    if (!orderGroups[key]) orderGroups[key] = { order_number: s.order_number, order_name: s.order_name || '', items: [] };
    orderGroups[key].items.push(s);
  });
  const sortedOrderKeys = Object.keys(orderGroups).sort((a, b) => {
    const aL = a.charAt(0), bL = b.charAt(0);
    if (aL !== bL) return aL < bL ? -1 : 1;
    return parseInt(a.substring(1)) - parseInt(b.substring(1));
  });
  let html = '<div id="schedule-scheduled-list">';
  sortedOrderKeys.forEach(okey => {
    const grp = orderGroups[okey], pts = grp.items;
    html += `<div class="schedule-order-card">
      <div class="schedule-order-header" data-action="toggleScheduleOrder" data-args='["@el"]' role="button" tabindex="0">
        <div class="header-left">
          <span class="schedule-order-arrow">▶</span>
          <a href="javascript:void(0)" data-action="viewOrder" data-args='[${pts[0].order_id}]' title="查看需求单详情" style="flex:1;min-width:0;display:flex;align-items:center;gap:12px;text-decoration:none;cursor:pointer">
            <span style="font-weight:600;font-size:14px;color:#1890ff;text-decoration:underline">${esc(okey)}</span>
            <span style="font-size:13px;color:#333;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(grp.order_name)}</span>
          </a>
          <span class="badge badge-green">${pts.length}个已排期</span>
        </div>
        <div class="header-right">
          <span style="font-size:11px;color:#999">点击展开</span>
          <span class="schedule-order-arrow" style="font-size:14px">▶</span>
        </div>
      </div>
      <div class="schedule-order-body">`;
    const batched = {}, unbatched = [];
    pts.forEach(s => { if (s.sub_batch) { if (!batched[s.sub_batch]) batched[s.sub_batch] = []; batched[s.sub_batch].push(s); } else { unbatched.push(s); } });
    Object.keys(batched).sort().forEach(batch => {
      const bpts = batched[batch], label = okey + '-' + batch;
      html += `<div class="batch-sub-card" style="border:1px solid #e8e8e8;border-radius:6px;margin:0 0 8px;overflow:hidden;background:#fff">
        <div class="batch-sub-header" data-action="toggleBatchBody" data-args='["@el"]' style="cursor:pointer;display:flex;align-items:center;gap:10px;padding:8px 12px;background:#f0f5ff;border-left:3px solid #52c41a;user-select:none" role="button" tabindex="0">
          <span class="batch-expand-arrow" style="font-size:12px;color:#999;transition:transform .2s;width:14px;text-align:center">▶</span>
          <span style="font-weight:600;font-size:13px;color:#1890ff">📁 ${esc(label)}</span>
          <span class="badge badge-green">${bpts.length}项</span>
          <span style="font-size:11px;color:#999;margin-left:auto">点击展开</span>
        </div>
        <div class="batch-sub-body" style="display:none;padding:6px 10px 10px">${bpts.map(s => renderPointFn(s)).join('')}</div></div>`;
    });
    unbatched.forEach(s => { html += renderPointFn(s); });
    html += `</div></div>`;
  });
  html += '</div>';
  return html;
}
