/**
 * 统一事件委托：以 data-action / data-args 替代内联 onclick 等事件属性
 * - data-action="<函数名>"          点击时调用 App 中对应函数
 * - data-args='[1,"a","@el"]'      JSON 参数；@el/@event/@checked/@value:ID/@attr:NAME 为运行时占位符
 * - data-on="change|keydown|..."   指定事件类型，可空格分隔多事件并与 data-action 一一对应
 * - data-key="Enter"               keydown 时按键过滤
 */
const NATIVE_INTERACTIVE_TAGS = /^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/;

/** 生成动作属性：统一 HTML 转义 JSON 参数，避免引号破坏属性或注入 */
function actionAttrs(action, ...args) {
  const name = esc(String(action));
  if (!args.length) return `data-action="${name}"`;
  return `data-action="${name}" data-args="${esc(JSON.stringify(args))}"`;
}

const ActionDispatcher = (() => {
  const EVENTS = ['click', 'change', 'keydown', 'input', 'dragstart', 'dragover',
    'drop', 'dragend', 'mouseover', 'mouseout', 'submit'];
  let initialized = false;

  function resolve(token, el, event) {
    if (token === '@el') return el;
    if (token === '@event') return event;
    if (token === '@checked') return el.checked;
    if (typeof token === 'string' && token.startsWith('@value:')) {
      return document.getElementById(token.slice(7))?.value;
    }
    if (typeof token === 'string' && token.startsWith('@attr:')) {
      return el.getAttribute(token.slice(6));
    }
    return token;
  }

  function reportError(name, err) {
    const msg = (err && err.message) || '操作失败';
    if (typeof showToast === 'function') showToast(msg, 'error');
    else console.error('动作执行失败:', name, err);
  }

  function dispatch(event, type) {
    const target = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('[data-action]') : null;
    if (!target || !target.dataset.action) return;
    const onList = (target.dataset.on || 'click').trim().split(/\s+/);
    const idx = onList.indexOf(type);
    if (idx === -1) return;
    if (target.dataset.key && event.key !== target.dataset.key) return;
    const actionList = target.dataset.action.trim().split(/\s+/);
    const name = actionList[idx] || actionList[0];
    const fn = App[name];
    if (typeof fn !== 'function') { console.error('未注册动作:', name); return; }
    let raw = [];
    if (target.dataset.args) {
      try { raw = JSON.parse(target.dataset.args); }
      catch (e) { console.error('动作参数解析失败:', target.dataset.args, e); return; }
    }
    try {
      const result = fn.apply(target, raw.map(v => resolve(v, target, event)));
      if (result && typeof result.then === 'function') result.catch(err => reportError(name, err));
    } catch (err) {
      reportError(name, err);
    }
  }

  /** 非原生控件（div/span/tr 等）按 Enter/空格激活点击型动作 */
  function handleKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('[data-action]') : null;
    if (!target || !target.dataset.action) return;
    if (NATIVE_INTERACTIVE_TAGS.test(target.tagName || '')) return;
    if ((target.dataset.on || 'click') !== 'click') return;
    if (event.preventDefault) event.preventDefault();
    dispatch(event, 'click');
  }

  function init() {
    if (initialized) return;
    initialized = true;
    EVENTS.forEach(type => document.addEventListener(type, e => dispatch(e, type)));
    document.addEventListener('keydown', handleKeydown);
  }

  return { init, dispatch, handleKeydown };
})();

document.addEventListener('DOMContentLoaded', () => ActionDispatcher.init());
