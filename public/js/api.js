// ---- 公共 API 工具 ----

let _redirectingToLogin = false;
function redirectToLogin() {
  if (_redirectingToLogin || location.pathname === '/login') return;
  _redirectingToLogin = true;
  location.href = '/login';
}
function shouldRedirectOn401(url) {
  const u = String(url || '');
  if (location.pathname === '/login') return false;
  // 登录/首次设置的 401 是凭据错误，交由登录页自己提示，不跳转
  if (u.indexOf('/api/auth/login') !== -1 || u.indexOf('/api/auth/setup') !== -1 || u.indexOf('/api/auth/status') !== -1) return false;
  return true;
}
/** 统一请求入口：处理会话过期、请求头合并与 HTTP 错误；返回原始 Response */
async function apiFetch(url, opts = {}) {
  const { headers, ...rest } = opts;
  const body = rest.body;
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  const isRawBody = body == null || typeof body === 'string'
    || (typeof Blob !== 'undefined' && body instanceof Blob)
    || (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer)
    || (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams);
  const finalOpts = { ...rest, ...(!isRawBody ? { body: JSON.stringify(body) } : {}) };
  const finalHeaders = { ...(isForm ? {} : { 'Content-Type': 'application/json' }), ...headers };
  const res = await fetch(url, { ...finalOpts, headers: finalHeaders });
  if (res.status === 401 && shouldRedirectOn401(url)) redirectToLogin();
  if (!res.ok) {
    let msg = `请求失败 (${res.status})`;
    try { const e = await res.json(); if (e && e.message) msg = e.message; } catch (_) {}
    throw new Error(msg);
  }
  return res;
}

/** 请求 JSON 并在 success=false 时抛错（业务成功路径） */
async function api(url, opts = {}) {
  const data = await (await apiFetch(url, opts)).json();
  if (!data.success) throw new Error(data.message || '请求失败');
  return data;
}

/** 请求 JSON 但保留 success=false 的返回，交由调用方自行提示 */
async function apiRaw(url, opts = {}) {
  return (await apiFetch(url, opts)).json();
}

/** Toast 提示：错误留存至手动关闭，普通提示 3 秒后自动消失；可传 duration 覆盖 */
function showToast(msg, type='info', duration) {
  const container = document.getElementById('toast-container');
  const t = document.createElement('div');
  t.className = `toast toast-${type}`;
  t.textContent = msg;
  t.setAttribute('role', type === 'error' ? 'alert' : 'status');
  t.title = type === 'error' ? '点击关闭' : '';
  t.addEventListener('click', () => t.remove());
  container.appendChild(t);
  // 防止连续错误把屏幕铺满
  while (container.children.length > 5) container.firstElementChild.remove();
  const ttl = duration != null ? duration : (type === 'error' ? 0 : 3000);
  if (ttl > 0) setTimeout(() => t.remove(), ttl);
}

/** 复制文本：优先 Clipboard API；局域网 http 非安全上下文回退 execCommand */
async function copyText(text) {
  text = String(text == null ? '' : text);
  if (!text) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) { /* 回退到 execCommand */ }
  try {
    const active = document.activeElement;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (active && active.focus) active.focus();
    return ok;
  } catch (e) { return false; }
}

/** 退出登录 */
async function logout() {
  try { await apiFetch('/api/auth/logout', { method: 'POST' }); } catch (e) {}
  location.replace('/login');
}

/** HTML 转义：只把 null/undefined/空串视为空值，数字 0 必须原样输出 */
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function esc(str) {
  if (str == null || str === '') return '';
  return String(str).replace(/[&<>"']/g, c => ESC_MAP[c]);
}

/** 表单内联校验：显示错误 */
function showFieldError(fieldId, message) {
  const el = document.getElementById(fieldId);
  if (!el) return;
  el.style.borderColor = '#ff4d4f';
  el.style.boxShadow = '0 0 0 2px rgba(255,77,79,.2)';
  let errEl = el.nextElementSibling;
  if (!errEl || !errEl.classList.contains('field-error')) {
    errEl = document.createElement('div');
    errEl.className = 'field-error';
    errEl.style.cssText = 'font-size:12px;color:#ff4d4f;margin-top:4px';
    el.parentNode.insertBefore(errEl, el.nextSibling);
  }
  errEl.textContent = '❌ ' + message;
}

/** 表单内联校验：清除错误 */
function clearFieldErrors() {
  document.querySelectorAll('.field-error').forEach(el => el.remove());
  document.querySelectorAll('.form-control').forEach(el => {
    el.style.borderColor = '';
    el.style.boxShadow = '';
  });
}
