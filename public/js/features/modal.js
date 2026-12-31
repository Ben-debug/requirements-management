/**
 * 统一弹窗管理器
 * 职责：堆叠层级、遮罩/Esc 关闭、焦点保存/回归、焦点圈定、aria 语义、关闭回调与统一确认弹窗
 */
const ModalManager = (() => {
  const stack = [];
  const closeHooks = new Map();
  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  let initialized = false;

  function syncZIndex() {
    stack.forEach((id, i) => {
      const el = document.getElementById(id);
      if (el) el.style.zIndex = 1000 + i;
    });
  }

  function getFocusable(el) {
    return Array.from(el.querySelectorAll(FOCUSABLE))
      .filter(node => node.offsetParent !== null || node.getClientRects().length > 0);
  }

  function labelDialog(el, id) {
    if (!el.getAttribute('role')) el.setAttribute('role', 'dialog');
    const title = el.querySelector('.modal-header h3, .modal-header h2, h3');
    if (title) {
      if (!title.id) title.id = id + '-title';
      el.setAttribute('aria-labelledby', title.id);
    } else if (!el.getAttribute('aria-label')) {
      el.setAttribute('aria-label', el.dataset.title || '对话框');
    }
  }

  function open(id) {
    const el = document.getElementById(id);
    if (!el || el.classList.contains('open')) return;
    el._returnFocus = document.activeElement;
    el.classList.add('open');
    el.setAttribute('aria-modal', 'true');
    labelDialog(el, id);
    stack.push(id);
    syncZIndex();
    const items = getFocusable(el);
    if (items.length) setTimeout(() => items[0].focus(), 0);
  }

  function close(id) {
    const el = document.getElementById(id);
    const idx = stack.indexOf(id);
    if (idx !== -1) stack.splice(idx, 1);
    if (el) {
      el.classList.remove('open');
      el.style.zIndex = '';
      el.removeAttribute('aria-modal');
      const prev = el._returnFocus;
      if (prev && document.contains(prev)) prev.focus();
      el._returnFocus = null;
    }
    syncZIndex();
    const hook = closeHooks.get(id);
    if (hook) hook();
  }

  function closeTop() { if (stack.length) close(stack[stack.length - 1]); }
  function closeAll() { [...stack].reverse().forEach(close); }
  function onClose(id, fn) { closeHooks.set(id, fn); }

  function handleKeydown(e) {
    if (!stack.length) return;
    const topEl = document.getElementById(stack[stack.length - 1]);
    if (!topEl) return;
    if (e.key === 'Escape') { e.preventDefault(); closeTop(); return; }
    if (e.key !== 'Tab') return;
    const items = getFocusable(topEl);
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1];
    const active = document.activeElement;
    const outside = !active || !topEl.contains(active);
    if (e.shiftKey && (active === first || outside)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || outside)) { e.preventDefault(); first.focus(); }
  }

  function init() {
    if (initialized) return;
    initialized = true;
    document.querySelectorAll('.modal-overlay').forEach(el => {
      el.addEventListener('click', e => { if (e.target === el) close(el.id); });
    });
    document.addEventListener('keydown', handleKeydown);
    onClose('detail-modal', () => { if (typeof loadOrders === 'function') loadOrders(); });
  }

  return { open, close, closeTop, closeAll, onClose, init, handleKeydown };
})();

function openModal(id) { ModalManager.open(id); }
function closeModal(id) { ModalManager.close(id); }
function closeAllModals() { ModalManager.closeAll(); }

/** 统一确认弹窗：替代原生 confirm，返回 Promise<boolean> */
function confirmDialog(message, title = '确认操作', okText = '确定', cancelText = '取消') {
  return new Promise(resolve => {
    const modal = document.getElementById('confirm-modal');
    if (!modal) { resolve(!!window.confirm(message)); return; }
    document.getElementById('confirm-modal-title').textContent = title;
    document.getElementById('confirm-modal-message').textContent = message;
    const okBtn = document.getElementById('confirm-ok-btn');
    const cancelBtn = document.getElementById('confirm-cancel-btn');
    okBtn.textContent = okText;
    cancelBtn.textContent = cancelText;
    const done = result => {
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      closeModal('confirm-modal');
      resolve(result);
    };
    okBtn.onclick = () => done(true);
    cancelBtn.onclick = () => done(false);
    openModal('confirm-modal');
  });
}

document.addEventListener('DOMContentLoaded', () => ModalManager.init());
