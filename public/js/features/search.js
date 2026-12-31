/**
 * 全局搜索功能
 */

// ---- 搜索防抖 ----
let searchTimeout = null;
let searchSeq = 0;            // 竞态保护：只接受最后一次输入的结果
let searchController = null;  // 取消过期请求
let searchActive = -1;        // 键盘高亮项
let lastSearchKeyword = '';   // 「查看全部结果」使用的关键词

function setSearchDropdownOpen(open) {
  const input = document.getElementById('global-search');
  const results = document.getElementById('global-search-results');
  if (!input || !results) return;
  results.classList.toggle('show', open);
  input.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (!open) searchActive = -1;
}

document.addEventListener('DOMContentLoaded', () => {
  const searchInput = document.getElementById('global-search');
  if (!searchInput) return;
  searchInput.addEventListener('input', function (e) {
    clearTimeout(searchTimeout);
    const kw = e.target.value.trim();
    if (!kw) {
      setSearchDropdownOpen(false);
      document.getElementById('global-search-results').innerHTML = '';
      return;
    }
    searchTimeout = setTimeout(() => doGlobalSearch(kw), 300);
  });
  searchInput.addEventListener('focus', function (e) {
    if (e.target.value.trim()) setSearchDropdownOpen(true);
  });
  searchInput.addEventListener('keydown', handleSearchKeydown);
  document.addEventListener('click', function (e) {
    const container = document.getElementById('nav-search-container');
    if (container && !container.contains(e.target)) setSearchDropdownOpen(false);
  });
});

function handleSearchKeydown(e) {
  const resultsEl = document.getElementById('global-search-results');
  if (!resultsEl) return;
  if (e.key === 'Escape') { setSearchDropdownOpen(false); return; }
  const items = Array.from(resultsEl.querySelectorAll('.search-dropdown-item'));
  if (!items.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    searchActive = e.key === 'ArrowDown'
      ? (searchActive + 1) % items.length
      : (searchActive <= 0 ? items.length - 1 : searchActive - 1);
    items.forEach((el, i) => {
      const active = i === searchActive;
      el.classList.toggle('active', active);
      el.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (items[searchActive].scrollIntoView) items[searchActive].scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && searchActive >= 0) {
    e.preventDefault();
    items[searchActive].click();
  }
}

async function doGlobalSearch(keyword) {
  const resultsEl = document.getElementById('global-search-results');
  const seq = ++searchSeq;
  if (searchController) searchController.abort();
  searchController = new AbortController();
  resultsEl.innerHTML = '<div class="search-loading">搜索中...</div>';
  setSearchDropdownOpen(true);
  try {
    const r = await api('/api/search?keyword=' + encodeURIComponent(keyword), { signal: searchController.signal });
    if (seq !== searchSeq) return;  // 过期响应直接丢弃，避免覆盖新结果
    const data = r.data || [];
    if (!data.length) {
      resultsEl.innerHTML = '<div class="search-empty">🔍 未找到匹配结果</div>';
      return;
    }
    lastSearchKeyword = keyword;
    let html = '';
    data.forEach(o => {
      html += '<div class="search-dropdown-header">';
      html += '<span class="order-number">' + esc(o.order_number) + '</span>';
      html += '<span class="order-name">' + esc(o.name) + '</span>';
      html += ' <span style="font-size:11px;color:#999">[' + esc(o.department || '-') + ']</span>';
      html += '</div>';
      const matched = o.matchedPoints || [];
      if (matched.length) {
        matched.forEach(p => {
          // 同一需求点可有多条排期，全部展示；旧数据按兼容字段回退为单条
          const all = (p.schedules && p.schedules.length)
            ? p.schedules
            : (p.schedule_system ? [{ system: p.schedule_system, version: p.schedule_version }] : []);
          const scheduled = all.length
            ? all.map(s => {
                const systems = (s.system || '').split(',').filter(Boolean);
                return '✅ ' + systems.map(x => esc(x.trim())).join(',') + ' | ' + esc(s.version || '');
              }).join('；')
            : '⏳ 待排期';
          html += '<div class="search-dropdown-item" role="option" aria-selected="false" data-order-id="' + o.id + '" data-action="closeSearchAndView" data-args="[' + o.id + ']" tabindex="0">';
          html += '<div class="point-item"><span class="pt-num">' + esc(p.point_number) + '</span> ' + esc(p.description.substring(0, 60)) + (p.description.length > 60 ? '...' : '') + '</div>';
          html += '<div style="font-size:11px;color:#999;margin-top:2px">' + scheduled + '</div>';
          html += '</div>';
        });
        const extra = (o.pointCount || 0) - matched.length;
        if (extra > 0) html += '<div class="search-dropdown-note">另有 ' + extra + ' 个需求点未命中，点击查看全部</div>';
      } else {
        const count = o.pointCount || 0;
        html += '<div class="search-dropdown-item" role="option" aria-selected="false" data-order-id="' + o.id + '" data-action="closeSearchAndView" data-args="[' + o.id + ']" tabindex="0">';
        html += '<div style="font-size:13px;color:#999">' + (count ? '共 ' + count + ' 个需求点，未命中关键词（点击查看）' : '(无需求点)') + '</div></div>';
      }
    });
    if (r.truncated) {
      html += '<div class="search-dropdown-note">已显示前 ' + data.length + ' 条 / 共 ' + r.total + ' 条</div>';
      html += '<div class="search-dropdown-item search-result-footer" role="option" aria-selected="false" data-action="viewAllSearchResults" tabindex="0">查看全部结果 →</div>';
    }
    resultsEl.innerHTML = html;
    searchActive = -1;
  } catch (e) {
    if (seq !== searchSeq || (e && e.name === 'AbortError')) return;
    resultsEl.innerHTML = '<div class="search-empty">搜索出错</div>';
  }
}

/** 跳到需求单查询页并按当前关键词筛选，查看被截断的全部结果 */
function viewAllSearchResults() {
  setSearchDropdownOpen(false);
  const input = document.getElementById('global-search');
  if (input) input.value = '';
  navigate('orders');
  const filter = document.getElementById('filter-keyword');
  if (filter) filter.value = lastSearchKeyword;
  if (typeof state !== 'undefined') state.orderPage = 1;
  applyFilters();
}

function closeSearchAndView(orderId) {
  setSearchDropdownOpen(false);
  const input = document.getElementById('global-search');
  if (input) input.value = '';
  navigate('orders');
  setTimeout(() => viewOrder(orderId), 100);
}
