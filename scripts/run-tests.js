#!/usr/bin/env node
/**
 * 我的工作平台 — 自动化回归测试
 *
 * 运行：npm test   或   node scripts/run-tests.js
 *
 * 覆盖（结合 v2.2.x 功能与 P0/P1 修复）：
 *   A. Basic Auth 鉴权 / CORS
 *   B. /api/config 路由遮蔽修复
 *   C. 重启写 upgrade_logs 移除
 *   D. EADDRINUSE 分支的 url 变量
 *   E. 上传临时文件清理
 *   F. 核心 API 回归
 *
 * 隔离策略：临时 config.json + 临时 SQLite + 随机端口。
 * 不改动 data/config.json 与 data/requirements.db，不占用 3000 端口，
 * 也不删除 public/uploads/ 下的历史文件（只清理本测试新增的）。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const xlsx = require('xlsx');

const ROOT = path.join(__dirname, '..');
const UPLOADS = path.join(ROOT, 'public', 'uploads');

// ------------------------------------------------------------------
// 前端源码结构化解析：断言语义而非源码排版/属性顺序，便于 CSS/HTML 重构
// ------------------------------------------------------------------
/** 解析 CSS 为 selector -> (property -> value) 映射，忽略注释 */
function parseCss(css) {
  const rules = new Map();
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(clean))) {
    const selector = m[1].trim().replace(/\s+/g, ' ');
    if (!selector || selector.startsWith('@')) continue;
    const decls = new Map();
    m[2].split(';').forEach(d => {
      const i = d.indexOf(':');
      if (i > 0) decls.set(d.slice(0, i).trim(), d.slice(i + 1).trim());
    });
    // 逗号分隔的选择器组拆开登记，便于按单个选择器查询
    selector.split(',').forEach(part => {
      const sel = part.trim();
      if (!sel) return;
      const merged = rules.get(sel) || new Map();
      decls.forEach((v, k) => merged.set(k, v));
      rules.set(sel, merged);
    });
  }
  return rules;
}
/** 选择器存在性检查：支持后代/子元素/伪类等派生写法 */
function hasCssSelector(rules, needle) {
  const n = needle.trim();
  for (const key of rules.keys()) {
    if (key === n || /^[ >:.]/.test(key.slice(n.length)) && key.startsWith(n)) return true;
  }
  return false;
}
function cssDecl(rules, selector, prop) {
  return rules.get(selector)?.get(prop);
}
/** 解析 var(--token) 为 :root 中定义的字面值；非变量直接返回原值 */
function cssValue(css, value) {
  const m = String(value || '').match(/^var\((--[a-z0-9-]+)\)$/i);
  if (!m) return value;
  const def = css.match(new RegExp(m[1].replace(/-/g, '\\-') + '\\s*:\\s*([^;}]+)'));
  return def ? def[1].trim() : value;
}

/** 校验函数已列入 app.js 的模块导出注册表 */
function assertAppExports(app, names) {
  const registry = app.slice(app.indexOf('const MODULES ='), app.indexOf('const App ='));
  assert.ok(registry.length > 0, 'app.js 应有模块导出注册表');
  names.forEach(fn => assert.ok(new RegExp('\\b' + fn + '\\b').test(registry), '未导出：' + fn));
}

/** 解析 HTML 标签与属性，按 id 建索引（不依赖属性顺序/空格） */
function parseHtmlById(html) {
  const byId = new Map();
  const tagRe = /<([a-zA-Z][\w-]*)\b([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(html))) {
    const tag = m[1].toLowerCase();
    const attrs = new Map();
    const attrRe = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let a;
    while ((a = attrRe.exec(m[2]))) attrs.set(a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? '');
    const id = attrs.get('id');
    if (id && !byId.has(id)) byId.set(id, { tag, attrs });
  }
  return byId;
}
const PASSWORD = 'test-pass-123';
const AUTH = 'Basic ' + Buffer.from('admin:' + PASSWORD).toString('base64');

// ------------------------------------------------------------------
// 轻量 runner
// ------------------------------------------------------------------
const groups = new Map();
function test(group, name, fn) {
  if (!groups.has(group)) groups.set(group, []);
  groups.get(group).push({ name, fn });
}

let tmpRoot, server, testApp, BASE, db, uploadBaseline;
let orderId, meetingId;
let origBootstrapEnv;

function listUploadFiles() {
  try {
    return fs.readdirSync(UPLOADS, { withFileTypes: true })
      .filter(e => e.isFile()).map(e => e.name).sort();
  } catch (e) { return []; }
}

function assertNoTempLeftover() {
  const added = listUploadFiles().filter(f => !uploadBaseline.includes(f));
  assert.deepEqual(added, [], 'uploads 出现未清理的临时文件: ' + added.join(', '));
}

/** 发起请求；auth 传 null 表示不带认证头 */
async function call(p, opts = {}) {
  const { auth = AUTH, method = 'GET', body, headers = {}, redirect } = opts;
  const h = { ...headers };
  if (auth !== null) h.Authorization = auth;
  const r = await fetch(BASE + p, { method, body, headers: h, ...(redirect ? { redirect } : {}) });
  const text = Buffer.from(await r.arrayBuffer()).toString('utf8');
  return {
    status: r.status, headers: r.headers, text,
    json() { return JSON.parse(text); }
  };
}

/** multipart 上传；fields 为附加字段，filename/content 为文件内容 */
function upload(p, fields, filename, content, opts = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append('file', new Blob([content]), filename);
  return call(p, { ...opts, method: 'POST', body: fd });
}

async function setup() {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'reqmgr-test-'));
  // 让测试写入自己的引导文件，避免覆盖安装目录根真实的 data-location.txt
  origBootstrapEnv = process.env.REQMGR_BOOTSTRAP_FILE;
  process.env.REQMGR_BOOTSTRAP_FILE = path.join(tmpRoot, 'bootstrap.txt');

  // 预建空库：让 index.js 的「自动迁移旧数据库」跳过，测试完全隔离
  const Database = require('better-sqlite3');
  new Database(path.join(tmpRoot, 'requirements.db')).close();

  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'config.json'), 'utf8'));
  cfg.paths = {
    data_dir: tmpRoot,
    flow_files_dir: path.join(tmpRoot, 'flow'),
    meeting_files_dir: path.join(tmpRoot, 'meet'),
    service_order_dir: path.join(tmpRoot, 'service'),
    spec_docs_dir: path.join(tmpRoot, 'spec')
  };
  cfg.auth = { password: PASSWORD };
  fs.writeFileSync(path.join(tmpRoot, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');

  uploadBaseline = listUploadFiles();

  const config = require('../server/config.js');
  config.setConfigDir(tmpRoot);
  require('child_process').exec = () => {};   // 不真的打开浏览器

  // 监听随机端口，避免占用 3000 / 与演示实例冲突
  const express = require('express');
  const origListen = express.application.listen;
  const ready = new Promise(resolve => {
    express.application.listen = function (port, cb) {
      testApp = this;
      server = origListen.call(this, 0, () => { if (cb) cb(); resolve(); });
      return server;
    };
  });

  const origLog = console.log;
  try {
    console.log = () => {};                 // 静音启动横幅
    require('../server/index.js');
    await ready;
  } finally {
    console.log = origLog;
  }

  BASE = 'http://127.0.0.1:' + server.address().port;
  db = require('../server/database.js').getDatabase();
}

async function teardown() {
  // 只清理本测试新增的文件，保留历史遗留文件
  for (const f of listUploadFiles()) {
    if (!uploadBaseline.includes(f)) {
      try { fs.unlinkSync(path.join(UPLOADS, f)); } catch (e) {}
    }
  }
  if (server) {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  }
  if (db) { try { db.close(); } catch (e) {} }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  if (origBootstrapEnv === undefined) delete process.env.REQMGR_BOOTSTRAP_FILE;
  else process.env.REQMGR_BOOTSTRAP_FILE = origBootstrapEnv;
}

// ==================================================================
// A. 鉴权与 CORS
// ==================================================================
test('A. 鉴权与 CORS', '未认证访问首页返回 401', async () => {
  assert.equal((await call('/', { auth: null })).status, 401);
});
test('A. 鉴权与 CORS', '不发送 WWW-Authenticate（不弹浏览器原生登录框）', async () => {
  const r = await call('/', { auth: null });
  assert.equal(r.headers.get('www-authenticate'), null);
});
test('A. 鉴权与 CORS', '浏览器页面请求未登录时跳转 /login', async () => {
  const r = await call('/', { auth: null, headers: { Accept: 'text/html' }, redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/login');
});
test('A. 鉴权与 CORS', '错误口令返回 401', async () => {
  const bad = 'Basic ' + Buffer.from('admin:wrong').toString('base64');
  assert.equal((await call('/', { auth: bad })).status, 401);
});
test('A. 鉴权与 CORS', '错误用户名返回 401', async () => {
  const bad = 'Basic ' + Buffer.from('someone:' + PASSWORD).toString('base64');
  assert.equal((await call('/', { auth: bad })).status, 401);
});
test('A. 鉴权与 CORS', '正确口令可访问首页', async () => {
  const r = await call('/');
  assert.equal(r.status, 200);
  assert.match(r.text, /我的工作平台/);
});
test('A. 鉴权与 CORS', '未认证访问静态 JS 返回 401（中间件挂在 static 之前）', async () => {
  assert.equal((await call('/js/app.js', { auth: null })).status, 401);
});
test('A. 鉴权与 CORS', '正确口令可访问静态 JS', async () => {
  assert.equal((await call('/js/app.js')).status, 200);
});
test('A. 鉴权与 CORS', '未认证访问 API 返回 401', async () => {
  assert.equal((await call('/api/orders', { auth: null })).status, 401);
});
test('A. 鉴权与 CORS', '正确口令访问 API 返回 200', async () => {
  const r = await call('/api/orders');
  assert.equal(r.status, 200);
  assert.equal(r.json().success, true);
});
test('A. 鉴权与 CORS', '响应不含 Access-Control-Allow-Origin（CORS 已移除）', async () => {
  assert.equal((await call('/', { auth: null })).headers.get('access-control-allow-origin'), null);
});
test('A. 鉴权与 CORS', '口令持久化在 config.json', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'config.json'), 'utf8'));
  assert.equal(cfg.auth.password, PASSWORD);
});

// ==================================================================
// B. 路由遮蔽修复
// ==================================================================
test('B. 路由遮蔽修复', 'GET /api/config/assessment-template 返回模板状态（exists 为布尔值）', async () => {
  const d = (await call('/api/config/assessment-template')).json();
  assert.equal(d.success, true);
  assert.equal(typeof d.data.exists, 'boolean', '不应被 /:category 吞掉');
  assert.equal(d.data.filename, '意向书评估表模板.docx');
});
test('B. 路由遮蔽修复', 'GET /api/config/department 仍走参数路由', async () => {
  const d = (await call('/api/config/department')).json();
  assert.equal(d.success, true);
  assert.ok(Array.isArray(d.data));
  assert.ok(d.data.includes('交易中心'));
});
test('B. 路由遮蔽修复', 'GET /api/config/paths 仍返回路径配置', async () => {
  const d = (await call('/api/config/paths')).json();
  assert.equal(d.success, true);
  assert.equal(d.data.data_dir, tmpRoot);
});
test('B. 路由遮蔽修复', '静态路由注册在 /:category 之前', () => {
  const routes = testApp._router.stack
    .filter(l => l.route && l.route.path && l.route.path.startsWith('/api/config'))
    .map(l => l.route.path);
  const iStatic = routes.indexOf('/api/config/assessment-template');
  const iParam = routes.indexOf('/api/config/:category');
  assert.ok(iStatic >= 0 && iParam >= 0 && iStatic < iParam, '静态路由必须在参数路由之前');
});

// ==================================================================
// C. upgrade_logs 移除
// ==================================================================
test('C. upgrade_logs 移除', '启动后 upgrade_logs 表为空（不再重启即写日志）', () => {
  assert.equal(db.prepare('SELECT COUNT(*) c FROM upgrade_logs').get().c, 0);
});
test('C. upgrade_logs 移除', 'GET /api/upgrade-logs 仍可读取历史', async () => {
  const d = (await call('/api/upgrade-logs')).json();
  assert.equal(d.success, true);
  assert.ok(Array.isArray(d.data));
});
test('C. upgrade_logs 移除', 'index.js 不再包含写日志代码', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.ok(!src.includes('INSERT INTO upgrade_logs'));
  assert.ok(!src.includes('bumpVersion'));
});
test('C. upgrade_logs 移除', 'utils.js 不再导出 bumpVersion', () => {
  assert.equal(require('../server/utils.js').bumpVersion, undefined);
});

// ==================================================================
// D. EADDRINUSE 分支的 url
// ==================================================================
test('D. EADDRINUSE 分支', 'error 回调内 url 在使用前已定义', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  const block = src.slice(src.indexOf("server.on('error'"));
  assert.ok(block.includes('const url ='), 'error 回调缺少 url 定义');
  assert.ok(block.indexOf('const url =') < block.indexOf('${url}'));
});
test('D. EADDRINUSE 分支', '模拟 win32 + 端口占用：不抛 ReferenceError 且浏览器 URL 正确', () => {
  const { spawnSync } = require('child_process');
  const script = `
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reqmgr-eaddr-'));
const blocker = net.createServer();
blocker.listen(0, () => {
  const port = blocker.address().port;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  require('child_process').exec = (cmd) => console.log('EXEC:' + cmd);
  const express = require('express');
  const orig = express.application.listen;
  express.application.listen = function (p, cb) { return orig.call(this, port, cb); };
  const config = require('./server/config.js');
  config.setConfigDir(dir);
  require('./server/index.js');
  setTimeout(() => { fs.rmSync(dir, { recursive: true, force: true }); process.exit(0); }, 800);
});
`;
  const r = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 10000 });
  const out = (r.stdout || '') + (r.stderr || '');
  assert.equal(r.status, 0, '子进程异常: ' + out);
  assert.match(out, /端口 3000 已被占用/);
  assert.match(r.stdout || '', /EXEC:cmd \/c start "" "http:\/\/localhost:3000"/);
  assert.ok(!/ReferenceError|url is not defined/.test(out), '不应出现未定义变量错误');
});

// ==================================================================
// E. 上传临时文件清理
// ==================================================================
test('E. 临时文件清理', '准备测试数据：创建需求单与会议', async () => {
  const o = await call('/api/orders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ order_number: 'T01', name: '自动化测试需求单', department: '交易中心' })
  });
  assert.equal(o.json().success, true);
  orderId = o.json().data.id;

  const m = await call('/api/meetings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ meeting_name: '自动化测试会议', meeting_date: '2026-01-01' })
  });
  assert.equal(m.json().success, true);
  meetingId = m.json().data.id;
});
test('E. 临时文件清理', 'removeTempFile 对空/不存在路径幂等', () => {
  const { removeTempFile } = require('../server/middleware/upload.js');
  removeTempFile({});
  removeTempFile({ file: { path: path.join(tmpRoot, 'not-exist') } });
});
test('E. 临时文件清理', '流转文件上传缺 file_type → 400 且无残留', async () => {
  const r = await upload('/api/orders/' + orderId + '/files', {}, 'a.pdf', 'hello');
  assert.equal(r.status, 400);
  assertNoTempLeftover();
});
test('E. 临时文件清理', '流转文件上传成功 → 200、文件落盘、无残留', async () => {
  const r = await upload('/api/orders/' + orderId + '/files', { file_type: '需求服务单' }, 'a.pdf', 'hello');
  assert.equal(r.status, 200);
  assert.equal(r.json().success, true);
  assert.ok(fs.readdirSync(path.join(tmpRoot, 'flow')).length > 0, '文件应落到 flow_files_dir');
  assertNoTempLeftover();
});
test('E. 临时文件清理', '会议纪要上传（会议不存在）→ 404 且无残留', async () => {
  const r = await upload('/api/meetings/999999/file', {}, 'm.pdf', 'hello');
  assert.equal(r.status, 404);
  assertNoTempLeftover();
});
test('E. 临时文件清理', '模板上传非 .docx → 400 且无残留', async () => {
  const r = await upload('/api/config/assessment-template', {}, 'a.txt', 'hello');
  assert.equal(r.status, 400);
  assertNoTempLeftover();
});
test('E. 临时文件清理', '模板上传 .docx → 200 且无残留', async () => {
  const r = await upload('/api/config/assessment-template', {}, 'tpl.docx', 'PK');
  assert.equal(r.status, 200);
  assert.ok(fs.existsSync(path.join(tmpRoot, 'templates', '意向书评估表模板.docx')));
  assertNoTempLeftover();
});
test('E. 临时文件清理', 'Excel 导入非 Excel → 400 且无残留（回归）', async () => {
  const r = await upload('/api/import', {}, 'x.xlsx', 'not an excel file');
  assert.equal(r.status, 400);
  assertNoTempLeftover();
});
test('E. 临时文件清理', '全部上传用例结束后 uploads 无新增文件', () => {
  assertNoTempLeftover();
});

// ==================================================================
// F. 核心 API 回归
// ==================================================================
test('F. 核心 API 回归', 'GET /api/orders 返回分页数据', async () => {
  const d = (await call('/api/orders?pageSize=5')).json();
  assert.equal(d.success, true);
  assert.ok(Array.isArray(d.items));
  assert.equal(typeof d.total, 'number');
});
test('F. 核心 API 回归', '需求单详情与创建内容一致', async () => {
  const d = (await call('/api/orders/' + orderId)).json();
  assert.equal(d.success, true);
  assert.equal(d.data.order_number, 'T01');
  assert.ok(Array.isArray(d.data.points));
});
test('F. 核心 API 回归', 'GET /api/config 返回四类配置', async () => {
  const d = (await call('/api/config')).json();
  assert.equal(d.success, true);
  for (const k of ['department', 'version', 'system', 'file_type', 'system_alias']) {
    assert.ok(Array.isArray(d.data[k]), k + ' 应为数组');
  }
});
test('F. 核心 API 回归', 'GET /api/files 返回 typeCounts 与 trashCount（v2.2.1）', async () => {
  const d = (await call('/api/files')).json();
  assert.equal(d.success, true);
  assert.equal(typeof d.typeCounts, 'object');
  assert.equal(typeof d.trashCount, 'number');
});
test('F. 核心 API 回归', 'GET /api/specs/tree 空库不报错', async () => {
  const r = await call('/api/specs/tree');
  assert.equal(r.status, 200);
  assert.equal(r.json().success, true);
});
test('F. 核心 API 回归', 'GET /api/export 返回 xlsx', async () => {
  const r = await call('/api/export');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /spreadsheet|octet-stream/);
});
test('F. 核心 API 回归', 'initDatabase 重复执行幂等', () => {
  require('../server/schema.js').initDatabase(db);
});

// ==================================================================
// G. 文件内联预览
// ==================================================================
let pdfFileId, docFileId;

test('G. 文件内联预览', '准备可预览（PDF）与不可预览（docx）测试文件', async () => {
  assert.equal((await upload('/api/orders/' + orderId + '/files',
    { file_type: '需求服务单' }, 'preview.pdf', '%PDF-1.4 test')).status, 200);
  assert.equal((await upload('/api/orders/' + orderId + '/files',
    { file_type: '项目需求书' }, 'no-preview.docx', 'PK docx')).status, 200);
  pdfFileId = db.prepare("SELECT id FROM flow_files WHERE order_id=? AND file_path LIKE '%.pdf' ORDER BY id DESC LIMIT 1").get(orderId).id;
  docFileId = db.prepare("SELECT id FROM flow_files WHERE order_id=? AND file_path LIKE '%.docx' ORDER BY id DESC LIMIT 1").get(orderId).id;
});
test('G. 文件内联预览', 'PDF 预览返回 inline + application/pdf + nosniff', async () => {
  const r = await call('/api/files/' + pdfFileId + '/preview');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition') || '', /^inline/);
  assert.match(r.headers.get('content-type') || '', /application\/pdf/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.match(r.text, /^%PDF/);
});
test('G. 文件内联预览', '不可预览类型（docx）回退为附件下载', async () => {
  const r = await call('/api/files/' + docFileId + '/preview');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition') || '', /^attachment/);
});
test('G. 文件内联预览', 'download 接口仍是 attachment（回归）', async () => {
  const r = await call('/api/files/' + pdfFileId + '/download');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition') || '', /^attachment/);
});
test('G. 文件内联预览', '回收站文件不可预览', async () => {
  db.prepare("UPDATE flow_files SET deleted_at=datetime('now','localtime') WHERE id=?").run(docFileId);
  const r = await call('/api/files/' + docFileId + '/preview');
  db.prepare('UPDATE flow_files SET deleted_at=NULL WHERE id=?').run(docFileId);
  assert.equal(r.status, 404);
});
test('G. 文件内联预览', '不存在的文件返回 404', async () => {
  assert.equal((await call('/api/files/999999/preview')).status, 404);
});
test('G. 文件内联预览', 'fileOpenInfo 按扩展名正确分流（前端纯函数）', () => {
  const vm = require('vm');
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'renderers.js'), 'utf8');
  const ctx = { esc: s => s };
  vm.runInNewContext(src, ctx);
  assert.equal(ctx.fileOpenInfo({ id: 1, original_name: 'a.pdf' }).url, '/api/files/1/preview');
  assert.equal(ctx.fileOpenInfo({ id: 2, original_name: 'a.PNG' }).url, '/api/files/2/preview');
  assert.equal(ctx.fileOpenInfo({ id: 3, original_name: 'a.docx' }).url, '/api/files/3/open');
  assert.equal(ctx.fileOpenInfo({ id: 4, original_name: 'a.zip' }).url, '/api/files/4/open');
});
test('G. 文件内联预览', '两个文件页面都保留下载按钮', () => {
  const r = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'renderers.js'), 'utf8');
  const f = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'files.js'), 'utf8');
  for (const src of [r, f]) {
    assert.ok(src.includes("/download"), '应保留下载入口');
  }
  assert.ok(f.includes('fileOpenInfo(f)'), '流转文件页应使用统一的打开方式判断');
});

// ==================================================================
// H. 其余模块内联预览（会议纪要 / 需规文档）
// ==================================================================
let specPdfId, specDocxId;

test('H. 其余模块预览', '准备会议纪要 PDF 与需规文档（PDF / docx）', async () => {
  assert.equal((await upload('/api/meetings/' + meetingId + '/file', {}, 'minutes.pdf', '%PDF-1.4 minutes')).status, 200);

  const pdfPath = path.join(tmpRoot, 'spec-demo.pdf');
  const docxPath = path.join(tmpRoot, 'spec-demo.docx');
  fs.writeFileSync(pdfPath, '%PDF-1.4 spec');
  fs.writeFileSync(docxPath, 'PK spec');
  specPdfId = db.prepare("INSERT INTO spec_documents (version,file_name,file_path,doc_type) VALUES (?,?,?,'spec_doc')")
    .run('2026年端午版本', '需规预览.pdf', pdfPath).lastInsertRowid;
  specDocxId = db.prepare("INSERT INTO spec_documents (version,file_name,file_path,doc_type) VALUES (?,?,?,'spec_doc')")
    .run('2026年端午版本', '需规不可预览.docx', docxPath).lastInsertRowid;
});
test('H. 其余模块预览', '会议纪要 PDF 走内联预览', async () => {
  const r = await call('/api/meetings/' + meetingId + '/file/preview');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition') || '', /^inline/);
  assert.match(r.headers.get('content-type') || '', /application\/pdf/);
});
test('H. 其余模块预览', '会议纪要 download 仍为附件', async () => {
  const r = await call('/api/meetings/' + meetingId + '/file/download');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition') || '', /^attachment/);
});
test('H. 其余模块预览', '需规文档 PDF 走内联预览', async () => {
  const r = await call('/api/specs/' + specPdfId + '/preview');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition') || '', /^inline/);
  assert.match(r.headers.get('content-type') || '', /application\/pdf/);
});
test('H. 其余模块预览', '需规文档 docx 回退为附件下载', async () => {
  const r = await call('/api/specs/' + specDocxId + '/preview');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition') || '', /^attachment/);
});
test('H. 其余模块预览', '需规文档 download 仍为附件', async () => {
  const r = await call('/api/specs/' + specPdfId + '/download');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition') || '', /^attachment/);
});
test('H. 其余模块预览', '不存在的需规文档 / 会议返回 404', async () => {
  assert.equal((await call('/api/specs/999999/preview')).status, 404);
  assert.equal((await call('/api/meetings/999999/file/preview')).status, 404);
});
test('H. 其余模块预览', 'fileOpenInfo 支持自定义端点（会议 / 需规）', () => {
  const vm = require('vm');
  const ctx = { esc: s => s };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'renderers.js'), 'utf8'), ctx);
  assert.equal(ctx.fileOpenInfo({ id: 3, file_name: 'a.pdf' }, '/api/meetings/3/file').url, '/api/meetings/3/file/preview');
  assert.equal(ctx.fileOpenInfo({ id: 5, file_name: 'a.docx' }, '/api/specs/5').url, '/api/specs/5/open');
  assert.equal(ctx.fileOpenInfo({ id: 5, file_name: 'a.pdf' }, '/api/specs/5').downloadUrl, '/api/specs/5/download');
});
test('H. 其余模块预览', 'meetings.js / specs.js 已改用统一分流且保留下载入口', () => {
  const m = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'meetings.js'), 'utf8');
  const s = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'specs.js'), 'utf8');
  assert.ok(m.includes('fileOpenInfo('), '会议页应使用统一分流');
  assert.ok(s.includes('fileOpenInfo('), '需规页应使用统一分流');
  assert.ok(!m.includes('/file/download"'), '会议页不应残留硬编码下载链接');
  assert.ok(!s.includes('/download" class="file-link"'), '需规页不应残留硬编码下载链接');
  assert.ok(m.includes('open.downloadUrl') && s.includes('open.downloadUrl'), '应保留下载入口');
});
test('H. 其余模块预览', '导入模板 / 导出仍保持下载语义', async () => {
  const tpl = await call('/api/import/template');
  assert.equal(tpl.status, 200);
  assert.match(tpl.headers.get('content-disposition') || '', /^attachment/);
  const exp = await call('/api/export');
  assert.equal(exp.status, 200);
  assert.match(exp.headers.get('content-disposition') || '', /^attachment/);
});

// ==================================================================
// I. 智能打开 / 文件缺失友好提示
// ==================================================================
let missingFileId;

/** 拦截 spawn，避免测试时真的弹出文件管理器窗口 */
async function withSpawnStub(fn) {
  const cp = require('child_process');
  const orig = cp.spawn;
  const spawned = [];
  cp.spawn = (cmd, args) => { spawned.push([cmd, args]); return { unref() {} }; };
  try { return await fn(spawned); }
  finally { cp.spawn = orig; }
}

test('I. 智能打开', '准备一条磁盘文件缺失的记录', () => {
  const p = path.join(tmpRoot, 'gone.docx');
  missingFileId = db.prepare('INSERT INTO flow_files (order_id,file_type,original_name,stored_name,file_path) VALUES (?,?,?,?,?)')
    .run(orderId, '需求服务单', '已丢失文件.docx', '已丢失文件.docx', p).lastInsertRowid;
});
test('I. 智能打开', '文件缺失时 download 返回友好 HTML（含文件名与本地路径）', async () => {
  const r = await call('/api/files/' + missingFileId + '/download');
  assert.equal(r.status, 404);
  assert.match(r.headers.get('content-type') || '', /text\/html/);
  assert.match(r.text, /文件不存在/);
  assert.match(r.text, /已丢失文件\.docx/);
  assert.match(r.text, /gone\.docx/);
});
test('I. 智能打开', '文件缺失时 open / preview 同样是友好 HTML', async () => {
  for (const ep of ['open', 'preview']) {
    const r = await call('/api/files/' + missingFileId + '/' + ep);
    assert.equal(r.status, 404);
    assert.match(r.headers.get('content-type') || '', /text\/html/);
    assert.match(r.text, /文件不存在/);
  }
});
test('I. 智能打开', '本机 + 不可预览文件 → 打开所在目录（触发 spawn，返回提示页）', async () => {
  await withSpawnStub(async spawned => {
    const r = await call('/api/files/' + docFileId + '/open');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /text\/html/);
    assert.match(r.text, /已在服务器打开文件目录/);
    assert.equal(spawned.length, 1, '应调用一次系统命令打开目录');
  });
});
test('I. 智能打开', '本机 + 可预览文件 → 仍内联打开', async () => {
  const r = await call('/api/files/' + pdfFileId + '/open');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition') || '', /^inline/);
});
test('I. 智能打开', '会议纪要 / 需规文档的 open 端点同样工作', async () => {
  await withSpawnStub(async () => {
    const a = await call('/api/meetings/' + meetingId + '/file/open');
    assert.equal(a.status, 200);
    assert.match(a.headers.get('content-disposition') || '', /^inline/);
    const b = await call('/api/specs/' + specDocxId + '/open');
    assert.equal(b.status, 200);
    assert.match(b.text, /已在服务器打开文件目录/);
  });
});
test('I. 智能打开', '远程 + 不可预览文件 → 直接下载（不打开目录）', () => {
  const utils = require('../server/utils.js');
  const p = path.join(tmpRoot, 'remote-demo.docx');
  fs.writeFileSync(p, 'PK remote');
  const calls = [];
  const fakeRes = {
    download(fp, name) { calls.push(['download', fp, name]); },
    type() { return this; }, status() { return this; }, send() { calls.push(['send']); },
    setHeader() {}, sendFile() {}
  };
  utils.handleFileOpen({ socket: { remoteAddress: '203.0.113.77' } }, fakeRes, p, 'remote.docx');
  assert.deepEqual(calls[0], ['download', p, 'remote.docx']);
});
test('I. 智能打开', 'isLocalClient 正确识别本机 / 远程', () => {
  const u = require('../server/utils.js');
  assert.equal(u.isLocalClient({ socket: { remoteAddress: '127.0.0.1' } }), true);
  assert.equal(u.isLocalClient({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), true);
  assert.equal(u.isLocalClient({ socket: { remoteAddress: '::1' } }), true);
  assert.equal(u.isLocalClient({ socket: { remoteAddress: '203.0.113.77' } }), false);
});
test('I. 智能打开', '打开目录限制在允许根目录内 + HTML 转义', () => {
  const u = require('../server/utils.js');
  assert.equal(u.revealInFolder('/etc/passwd').ok, false);
  assert.match(u.htmlEscape('<script>alert(1)</script>'), /&lt;script&gt;/);
});

// ==================================================================
// J. 待排期点按需加载（部门 tab + 分页）
// ==================================================================
let uDeptOrderId, uPointIds = [];

test('J. 待排期点按需加载', '准备多部门待排期测试数据', async () => {
  const mkOrder = async (num, dept) => {
    const r = await call('/api/orders', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_number: num, name: '待排期测试', department: dept })
    });
    assert.equal(r.json().success, true);
    return r.json().data.id;
  };
  uDeptOrderId = await mkOrder('U01', '清算部');
  const noDeptOrderId = await mkOrder('U02', '');

  const mkPoint = async (oid, desc) => {
    const r = await call('/api/orders/' + oid + '/points', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: desc })
    });
    assert.equal(r.json().success, true);
    return r.json().data.id;
  };
  uPointIds = [
    await mkPoint(uDeptOrderId, '部门点1'),
    await mkPoint(uDeptOrderId, '部门点2'),
    await mkPoint(noDeptOrderId, '未指定点')
  ];
});
test('J. 待排期点按需加载', '无参数仍返回 data 数组 + 计数与部门列表', async () => {
  const d = (await call('/api/unscheduled-points')).json();
  assert.equal(d.success, true);
  assert.ok(Array.isArray(d.data));
  assert.equal(d.data.length, 3);
  assert.equal(d.allCount, 3);
  assert.equal(d.departmentCounts['清算部'], 2);
  assert.equal(d.departmentCounts['未指定'], 1);
  assert.ok(Array.isArray(d.filters.departments));
});
test('J. 待排期点按需加载', '按部门过滤与未指定桶', async () => {
  const a = (await call('/api/unscheduled-points?department=' + encodeURIComponent('清算部'))).json();
  assert.equal(a.total, 2);
  assert.ok(a.data.every(p => p.department === '清算部'));
  const b = (await call('/api/unscheduled-points?department=' + encodeURIComponent('未指定'))).json();
  assert.equal(b.total, 1);
  assert.ok(b.data.every(p => !p.department));
});
test('J. 待排期点按需加载', '分页生效且计数不受分页影响', async () => {
  const d = (await call('/api/unscheduled-points?page=2&pageSize=1')).json();
  assert.equal(d.data.length, 1);
  assert.equal(d.page, 2);
  assert.equal(d.total, 3);
  assert.equal(d.totalPages, 3);
  assert.equal(d.allCount, 3);
});
test('J. 待排期点按需加载', '批量保存后对应需求点移出待排期列表', async () => {
  const r = await call('/api/meetings/' + meetingId + '/schedules/batch', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ schedules: [{
      order_id: uDeptOrderId, point_id: uPointIds[0], system: '清算系统', version: 'v1'
    }] })
  });
  assert.equal(r.json().success, true);
  const d = (await call('/api/unscheduled-points')).json();
  assert.equal(d.total, 2);
  assert.ok(!d.data.some(p => p.id === uPointIds[0]));
});

// ==================================================================
// K. 需规扫描分类（三类归档 / 唯一记录 / 覆盖旧记录）
// ==================================================================
const scanVersion = '扫描测试版本';
test('K. 需规扫描分类', '准备版本目录文件（纪要 / word / 签字扫描件 / 扩展名）', () => {
  const verDir = path.join(tmpRoot, 'spec', scanVersion);
  fs.mkdirSync(verDir, { recursive: true });
  fs.writeFileSync(path.join(verDir, '需求规格评审会.docx'), 'minutes');
  fs.writeFileSync(path.join(verDir, '清算系统需求规格.docx'), 'word');
  fs.writeFileSync(path.join(verDir, '清算系统需求规格.pdf'), 'pdf');
  fs.writeFileSync(path.join(verDir, '清算系统季度报表.xlsx'), 'excel');
  fs.writeFileSync(path.join(verDir, '清算系统方案汇报.pptx'), 'ppt');
  const legacyDir = path.join(tmpRoot, 'spec', '旧版本', 'meetings');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, '旧版评审纪要.pdf'), 'legacy minutes');
});
test('K. 需规扫描分类', '扫描后仅三类分支且每条记录带归档类别', async () => {
  const r = await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: scanVersion })
  });
  assert.equal(r.json().success, true);
  const d = (await call('/api/specs/tree')).json();
  const entry = d.data.find(v => v.version === scanVersion);
  assert.ok(entry, '树中应包含扫描版本');
  assert.equal(entry.meetings.length, 1, '纪要 1 份');
  assert.equal(entry.wordVersions.length, 3, 'word版本含 docx/xlsx/pptx 共 3 个');
  assert.equal(entry.signedScans.length, 1, '签字扫描件 1 份 (PDF)');
  assert.equal(entry.documents.length, 0, '层级树分支已移除');
  assert.ok(entry.wordVersions.some(x => x.file_name.endsWith('.xlsx')));
  assert.ok(entry.wordVersions.some(x => x.file_name.endsWith('.pptx')));
  assert.ok(entry.signedScans[0].file_name.endsWith('.pdf'));
  const recs = db.prepare('SELECT file_name, archive_category FROM spec_documents WHERE version=?').all(scanVersion);
  assert.equal(recs.length, 5, '每个文件仅一条记录');
  assert.equal(recs.filter(x => x.archive_category === 'word_version').length, 3);
  assert.equal(recs.filter(x => x.archive_category === 'signed_scan').length, 1);
  assert.equal(recs.filter(x => x.archive_category === 'meeting_minutes').length, 1);
});
test('K. 需规扫描分类', '同文件已有记录时按新规则覆盖，仍只保留唯一一条', async () => {
  const v = '覆盖测试版本';
  const verDir = path.join(tmpRoot, 'spec', v);
  fs.mkdirSync(verDir, { recursive: true });
  const filePath = path.join(verDir, '清算系统测试文档.docx');
  fs.writeFileSync(filePath, 'draft');
  await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v })
  });
  let rec = db.prepare('SELECT id, archive_category FROM spec_documents WHERE version=?').get(v);
  assert.equal(rec.archive_category, 'word_version');

  // 模拟历史遗留：同一路径误存为「评审会议纪要」类别的旧记录
  db.prepare('DELETE FROM spec_documents WHERE id=?').run(rec.id);
  db.prepare("INSERT INTO spec_documents (version, file_name, file_path, doc_type, archive_category, notes) VALUES (?,?,?,'meeting_minutes','meeting_minutes',?)")
    .run(v, '清算系统测试文档.docx', filePath, '清算系统测试文档');

  await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v })
  });
  const e = (await call('/api/specs/tree?version=' + encodeURIComponent(v))).json().data[0];
  assert.equal(e.meetings.length, 0, '旧纪要类别记录已被覆盖');
  assert.equal(e.wordVersions.length, 1, '文件按新规则归入 word版本');
  const recs = db.prepare('SELECT id, file_name, archive_category FROM spec_documents WHERE version=?').all(v);
  assert.equal(recs.length, 1, '仅保留一条归档记录');
  assert.equal(recs[0].archive_category, 'word_version');
  assert.equal(recs[0].file_name, '清算系统测试文档.docx');
});
test('K. 需规扫描分类', '手动匹配在重新扫描后按新规则覆盖', async () => {
  const v = '手动覆盖测试版本';
  const verDir = path.join(tmpRoot, 'spec', v);
  fs.mkdirSync(verDir, { recursive: true });
  fs.writeFileSync(path.join(verDir, '清算系统手动匹配.docx'), 'doc');
  await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v })
  });
  let rec = db.prepare('SELECT id, auto_matched FROM spec_documents WHERE version=?').get(v);
  assert.equal(rec.auto_matched, 1, '首次扫描自动匹配到清算系统');
  const mr = await call('/api/specs/' + rec.id + '/match', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ systems: ['业务服务平台'] })
  });
  assert.equal(mr.json().success, true);
  rec = db.prepare('SELECT id, auto_matched FROM spec_documents WHERE version=?').get(v);
  assert.equal(rec.auto_matched, 0, '手动匹配已生效');
  await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v })
  });
  rec = db.prepare('SELECT id, auto_matched, archive_category FROM spec_documents WHERE version=?').get(v);
  assert.equal(rec.auto_matched, 1, '重新扫描后按新规则覆盖手动匹配');
  assert.equal(rec.archive_category, 'word_version');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM spec_documents WHERE version=?').get(v).c, 1);
});
test('K. 需规扫描分类', '旧 meetings/ 子目录仍识别为纪要', async () => {
  await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: '旧版本' })
  });
  const d = (await call('/api/specs/tree')).json();
  const entry = d.data.find(v => v.version === '旧版本');
  assert.ok(entry);
  assert.equal(entry.meetings.length, 1);
  assert.equal(entry.documents.length, 0);
});

// ==================================================================
// L. 登录页与会话
test('K. 需规扫描分类', '扫描清理磁盘文件已不存在的失效记录（含关联点级联删除）', async () => {
  const v = '失效清理测试版本';
  const verDir = path.join(tmpRoot, 'spec', v);
  fs.mkdirSync(verDir, { recursive: true });
  const staleFile = path.join(verDir, '清算系统即将删除.docx');
  fs.writeFileSync(staleFile, 'stale');
  fs.writeFileSync(path.join(verDir, '清算系统保留文档.docx'), 'keep');
  await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v })
  });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM spec_documents WHERE version=?').get(v).c, 2);
  const staleRec = db.prepare("SELECT id, auto_matched FROM spec_documents WHERE file_name='清算系统即将删除.docx'").get();
  assert.equal(staleRec.auto_matched, 1);
  // 手动挂一条关联点，验证删除失效记录时外键级联生效
  const anyPoint = db.prepare('SELECT id FROM requirement_points LIMIT 1').get();
  db.prepare('INSERT OR IGNORE INTO spec_document_points (spec_id, point_id) VALUES (?,?)').run(staleRec.id, anyPoint.id);
  const pointCount = db.prepare('SELECT COUNT(*) c FROM spec_document_points WHERE spec_id=?').get(staleRec.id).c;
  assert.ok(pointCount > 0, '失效记录应有关联需求点，用于验证级联删除');

  fs.unlinkSync(staleFile);
  const r = await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v })
  });
  assert.equal(r.json().stale_count, 1, '应报告清理 1 条失效记录');
  assert.match(r.json().message, /失效记录/);
  const recs = db.prepare('SELECT file_name FROM spec_documents WHERE version=?').all(v);
  assert.equal(recs.length, 1, '仅保留仍在磁盘上的文档');
  assert.equal(recs[0].file_name, '清算系统保留文档.docx');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM spec_document_points WHERE spec_id=?').get(staleRec.id).c, 0, '失效记录关联点应级联删除');
});
test('K. 需规扫描分类', '目录内文件全部删除后仍能清理失效记录', async () => {
  const v = '全量失效清理版本';
  const verDir = path.join(tmpRoot, 'spec', v);
  fs.mkdirSync(verDir, { recursive: true });
  const onlyFile = path.join(verDir, '清算系统唯一文档.docx');
  fs.writeFileSync(onlyFile, 'only');
  await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v })
  });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM spec_documents WHERE version=?').get(v).c, 1);
  fs.unlinkSync(onlyFile);
  const r = await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v })
  });
  assert.equal(r.json().success, true);
  assert.equal(r.json().stale_count, 1, '无文件时也应清理失效记录');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM spec_documents WHERE version=?').get(v).c, 0);
  const entry = (await call('/api/specs/tree')).json().data.find(x => x.version === v);
  assert.equal(entry, undefined, '该版本已无任何归档记录，不再出现在树中');
});

// ==================================================================
let loginCookie, changedCookie, restoredCookie;
const jsonHeaders = { 'Content-Type': 'application/json' };

test('L. 登录页与会话', '登录页免认证可访问', async () => {
  const r = await call('/login', { auth: null });
  assert.equal(r.status, 200);
  assert.match(r.text, /id="login-form"/);
});
test('L. 登录页与会话', '状态接口返回 needsSetup=false', async () => {
  const d = (await call('/api/auth/status', { auth: null })).json();
  assert.equal(d.success, true);
  assert.equal(d.data.needsSetup, false);
  assert.equal(d.data.username, 'admin');
});
test('L. 登录页与会话', '错误凭据返回 401 且无挑战头', async () => {
  const r = await call('/api/auth/login', {
    auth: null, method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ username: 'admin', password: 'wrong' })
  });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('www-authenticate'), null);
  assert.equal(r.json().success, false);
});
test('L. 登录页与会话', '正确登录下发 8 小时 HttpOnly Cookie', async () => {
  const r = await call('/api/auth/login', {
    auth: null, method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ username: 'admin', password: PASSWORD })
  });
  assert.equal(r.status, 200);
  assert.equal(r.json().success, true);
  const sc = r.headers.get('set-cookie') || '';
  loginCookie = sc.split(';')[0];
  assert.match(loginCookie, /^session=/);
  assert.match(sc, /HttpOnly/i);
  assert.match(sc, /SameSite=Lax/i);
  assert.match(sc, /Max-Age=28800/);
  assert.match(sc, /Path=\//);
  assert.doesNotMatch(sc, /Secure/i);
});
test('L. 登录页与会话', '会话 Cookie 可访问受保护资源', async () => {
  assert.equal((await call('/', { auth: null, headers: { Cookie: loginCookie } })).status, 200);
});
test('L. 登录页与会话', '过期签名 Token 被拒绝', async () => {
  const { createSessionToken } = require('../server/middleware/auth');
  const bad = 'session=' + createSessionToken(PASSWORD, Math.floor(Date.now() / 1000) - 10);
  assert.equal((await call('/api/orders', { auth: null, headers: { Cookie: bad } })).status, 401);
});
test('L. 登录页与会话', 'logout 清除 Cookie', async () => {
  const r = await call('/api/auth/logout', { auth: null, method: 'POST', headers: { Cookie: loginCookie } });
  assert.equal(r.json().success, true);
  const sc = r.headers.get('set-cookie') || '';
  assert.match(sc, /session=;/);
  assert.match(sc, /Max-Age=0|01 Jan 1970/i);
});
test('L. 登录页与会话', '修改口令后旧会话失效、新会话有效，随后恢复原口令', async () => {
  const NEW = 'new-pass-456';
  const r = await call('/api/auth/password', {
    auth: null, method: 'POST', headers: { ...jsonHeaders, Cookie: loginCookie },
    body: JSON.stringify({ current: PASSWORD, password: NEW, confirm: NEW })
  });
  assert.equal(r.json().success, true);
  changedCookie = (r.headers.get('set-cookie') || '').split(';')[0];
  assert.equal((await call('/api/orders', { auth: null, headers: { Cookie: loginCookie } })).status, 401);
  assert.equal((await call('/api/orders', { auth: null, headers: { Cookie: changedCookie } })).status, 200);
  const back = await call('/api/auth/password', {
    auth: null, method: 'POST', headers: { ...jsonHeaders, Cookie: changedCookie },
    body: JSON.stringify({ current: NEW, password: PASSWORD, confirm: PASSWORD })
  });
  assert.equal(back.json().success, true);
  restoredCookie = (back.headers.get('set-cookie') || '').split(';')[0];
  assert.equal((await call('/api/orders', { auth: null, headers: { Cookie: restoredCookie } })).status, 200);
});
test('L. 登录页与会话', '当前口令错误时不修改', async () => {
  const r = await call('/api/auth/password', {
    auth: null, method: 'POST', headers: { ...jsonHeaders, Cookie: restoredCookie },
    body: JSON.stringify({ current: 'wrong', password: 'abcdef', confirm: 'abcdef' })
  });
  assert.equal(r.status, 400);
  assert.equal((await call('/api/orders', { auth: null, headers: { Cookie: restoredCookie } })).status, 200);
});
test('L. 登录页与会话', '首次设置流程（清空口令后设置）', async () => {
  const config = require('../server/config.js');
  config.setAuthPassword('');
  try {
    const st = (await call('/api/auth/status', { auth: null })).json();
    assert.equal(st.data.needsSetup, true);
    const r = await call('/api/auth/setup', {
      auth: null, method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ password: 'setup-pass-123', confirm: 'setup-pass-123' })
    });
    assert.equal(r.json().success, true);
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    assert.equal((await call('/api/orders', { auth: null, headers: { Cookie: cookie } })).status, 200);
    const again = await call('/api/auth/setup', {
      auth: null, method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ password: 'another-pass', confirm: 'another-pass' })
    });
    assert.equal(again.status, 409);
  } finally { config.setAuthPassword(PASSWORD); }
});
test('L. 登录页与会话', '配置接口不泄露 auth 口令', async () => {
  const d = (await call('/api/config')).json();
  assert.equal(d.data.auth, undefined);
  const c = (await call('/api/config/auth')).json();
  assert.deepEqual(c.data, []);
});
test('L. 登录页与会话', '启动代码不再打印口令、不再随机生成、不发挑战头', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.doesNotMatch(src, /WWW-Authenticate/);
  assert.doesNotMatch(src, /randomBytes/);
  assert.doesNotMatch(src, /口令:\s*\$\{/);
  const login = fs.readFileSync(path.join(ROOT, 'public', 'login.html'), 'utf8');
  assert.match(login, /首次使用/);
});

// ==================================================================
// M. 列表首屏与配置页 UI 优化
// ==================================================================
test('M. UI 优化', '默认不分组时正常分页，按部门分组仍返回 grouped', async () => {
  const plain = (await call('/api/orders?group_by=none&pageSize=10')).json();
  assert.equal(plain.success, true);
  assert.ok(!plain.grouped, '不分组时不应返回 grouped');
  assert.ok(plain.items.length <= 10, '不分组时每页不超过 10 条');
  const grouped = (await call('/api/orders?group_by=department')).json();
  assert.ok(grouped.grouped && typeof grouped.grouped === 'object', '按部门分组时返回 grouped');
});
test('M. UI 优化', '列表行不含 background 大字段，会议下拉数据仍是数组', async () => {
  const d = (await call('/api/orders?pageSize=10')).json();
  d.items.forEach(o => assert.ok(!Object.prototype.hasOwnProperty.call(o, 'background'), '列表行不应包含 background'));
  assert.ok(Array.isArray(d.filters.meetings), 'filters.meetings 应为数组');
});
test('M. UI 优化', '筛选栏两行带标签，默认不分组且重置回不分组', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const orders = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'orders.js'), 'utf8');
  const ordersPage = html.slice(html.indexOf('id="page-orders"'), html.indexOf('id="page-meetings"'));
  assert.ok(ordersPage.includes('class="filter-bar"') && !ordersPage.includes('class="filter-bar" style='), '需求单筛选栏样式应移到 CSS');
  assert.ok((html.match(/class="filter-field"/g) || []).length >= 8, '筛选项应带标签');
  assert.match(html, /<option value="none" selected>不分组<\/option>/);
  assert.ok(orders.includes(".value = 'none'"), '重置应回到不分组');
  assert.match(orders, /renderPagination\('orders-pagination', r, 'gotoOrderPage', 'pagination-page-size'\)/);
});
test('M. UI 优化', '分页器生成带 id 的每页条数下拉', () => {
  const vm = require('vm');
  let html = '';
  const container = {
    set innerHTML(v) { html = v; },
    get innerHTML() { return html; },
    querySelector() { return { value: '' }; }
  };
  const ctx = { document: { getElementById: () => container } };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'renderers.js'), 'utf8'), ctx);
  ctx.renderPagination('orders-pagination', { total: 25, totalPages: 3, page: 1, pageSize: 10 }, 'gotoOrderPage', 'pagination-page-size');
  assert.match(html, /id="pagination-page-size"/);
});
test('M. UI 优化', '参数配置拆为业务参数 / 系统配置两个 Tab', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const cfg = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'config.js'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.ok(html.includes('data-action="switchConfigTab" data-args=\'[\"config-business\"]\''));
  assert.ok(html.includes('data-action="switchConfigTab" data-args=\'[\"config-system\"]\''));
  assert.ok(html.indexOf('config-body-template') < html.indexOf('id="tab-config-system"'), '模板应在业务 Tab');
  assert.ok(html.indexOf('id="tab-config-system"') < html.indexOf('config-body-paths'), '路径应在系统 Tab');
  assert.ok(html.indexOf('config-body-password') > html.indexOf('id="tab-config-system"'), '口令应在系统 Tab');
  assert.ok(cfg.includes('function switchConfigTab'));
  assertAppExports(app, ['switchConfigTab']);
});

// ==================================================================
// N. 品牌与文档查询 UI
// ==================================================================
test('N. 品牌与文档查询 UI', '系统名称已全面改为我的工作平台 / MY WORKSPACE', () => {
  const files = ['public/index.html', 'public/login.html', 'start.bat', 'server/index.js', 'CLAUDE.md'];
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    // start.bat 必须是纯 ASCII（避免 cmd 解析 UTF-8 中文时截断命令），因此使用英文名
    const name = f === 'start.bat' ? 'My Workspace' : '我的工作平台';
    assert.ok(src.includes(name), f + ' 应包含新系统名: ' + name);
    assert.ok(!src.includes('需求单信息管理系统'), f + ' 不应残留旧系统名');
  }
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const login = fs.readFileSync(path.join(ROOT, 'public', 'login.html'), 'utf8');
  assert.match(html, /<title>我的工作平台<\/title>/);
  assert.ok(html.includes('<span>MY WORKSPACE</span>'));
  assert.match(login, /<title>登录 - 我的工作平台<\/title>/);
  assert.ok(login.includes('MY WORKSPACE'));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.description, '我的工作平台');
  assert.ok(pkg.scripts.build.includes('Release/我的工作平台.exe'));
});
test('N. 品牌与文档查询 UI', 'footer 与登录页均有本地部署不联网小字', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const footer = html.slice(html.indexOf('<footer'), html.indexOf('</footer>'));
  assert.ok(footer.includes('本地部署') && footer.includes('不联网'), 'footer 应有本地部署小字');
  const login = fs.readFileSync(path.join(ROOT, 'public', 'login.html'), 'utf8');
  assert.ok(login.includes('本地部署') && login.includes('不联网'), '登录页应有本地部署小字');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  assert.ok(parseCss(css).has('.app-footer .footer-note'));
});
test('N. 品牌与文档查询 UI', '登录页说明文字排在卡片下方而非并排', () => {
  const login = fs.readFileSync(path.join(ROOT, 'public', 'login.html'), 'utf8');
  assert.ok(login.indexOf('class="login-wrap"') < login.indexOf('class="login-card"'), '应有外层列布局容器');
  assert.ok(/<\/div>\s*<div class="footer-note">🔒 本地部署/.test(login), '卡片下方应是本地部署小字');
  assert.ok(login.indexOf('本地部署') < login.indexOf('登录会话有效期'), '说明文字应纵向排列在卡片下方');
  assert.ok(login.includes('.login-wrap'));
  assert.ok(login.includes('登录会话有效期 8 小时'));
  assert.ok(login.includes('id="login-form"') && login.includes('首次使用'));
});
test('N. 品牌与文档查询 UI', '文档查询列表为带归档类别列的表格并使用共享分页', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const tabStart = html.indexOf('id="tab-spec-query"');
  const tab = html.slice(tabStart, tabStart + 2500);
  assert.ok(tab.includes('<table') && tab.includes('<thead>'), '文档查询应为语义化表格');
  for (const label of ['文件名', '归档类别', '匹配系统', '关联需求单', '关联部门', '匹配方式', '操作']) {
    assert.ok(tab.includes('<th>' + label + '</th>'), '缺少表头列：' + label);
  }
  assert.equal(parseHtmlById(tab).get('sq-results')?.tag, 'tbody');
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'specs.js'), 'utf8');
  assert.ok(!src.includes('SPEC_QUERY_PAGE_SIZE'));
  assert.ok(src.includes("renderPagination('sq-pagination', d, 'loadSpecQuery', 'sq-page-size')"));
  assert.ok(src.includes("word_version: 'word版本'") && src.includes("signed_scan: '签字扫描件'"));
  assert.ok(src.includes('class="query-row"'));
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  assert.equal(cssDecl(parseCss(css), '.query-row .btn-icon', 'opacity'), '1', '操作按钮不应长期半透明');
});
test('N. 品牌与文档查询 UI', '文档查询分页器生成 sq-page-size 下拉', () => {
  const vm = require('vm');
  let html = '';
  const container = {
    set innerHTML(v) { html = v; },
    get innerHTML() { return html; },
    querySelector() { return { value: '' }; }
  };
  const ctx = { document: { getElementById: () => container } };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'renderers.js'), 'utf8'), ctx);
  ctx.renderPagination('sq-pagination', { total: 120, totalPages: 3, page: 1, pageSize: 50 }, 'loadSpecQuery', 'sq-page-size');
  assert.match(html, /id="sq-page-size"/);
});

// ==================================================================
// O. 文件筛选 / 文档查询分组 / 会议概要
// ==================================================================
test('O. 列表与概要修复', '流转文件筛选栏恢复两行带标签布局', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const a = html.indexOf('id="page-files"');
  const b = html.indexOf('id="page-specs"', a);
  const page = html.slice(a, b);
  assert.ok(page.includes('class="filter-bar"') && !page.includes('class="filter-bar" style='), '流转文件筛选栏不应有行内样式');
  assert.ok((page.match(/class="filter-row"/g) || []).length >= 2, '应为两行');
  assert.ok((page.match(/class="filter-field"/g) || []).length >= 5, '筛选项应带标签');
  const files = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'files.js'), 'utf8');
  assert.ok(!files.includes('projSel.innerHTML'), '项目下拉不应每次重建');
  assert.ok(files.includes("projSel.options.length <= 1"), '项目下拉应只填充一次');
});
test('O. 列表与概要修复', '文档查询支持五种分组且每页默认 20', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const a = html.indexOf('id="tab-spec-query"');
  const tab = html.slice(a, a + 2500);
  assert.ok(tab.includes('id="sq-group"'));
  for (const opt of ['按版本分组', '按部门分组', '按系统分组', '按归档类别分组', '不分组']) {
    assert.ok(tab.includes(opt), '缺少分组选项：' + opt);
  }
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'specs.js'), 'utf8');
  assert.ok(src.includes("|| 20"), '每页条数默认值应为 20');
  assert.ok(src.includes("params.set('group_by', group)"));
  assert.ok(src.includes('d.grouped'));
});
test('O. 列表与概要修复', '文档查询 group_by 返回分组且关联字段仍完整', async () => {
  const grouped = (await call('/api/specs/query?group_by=archive_category&pageSize=20')).json();
  assert.equal(grouped.success, true);
  assert.ok(grouped.grouped && typeof grouped.grouped === 'object', '应返回 grouped');
  grouped.items.forEach(it => {
    assert.ok(Object.prototype.hasOwnProperty.call(it, 'related_orders'));
    assert.ok(Object.prototype.hasOwnProperty.call(it, 'related_departments'));
  });
  const plain = (await call('/api/specs/query?group_by=none&pageSize=20')).json();
  assert.equal(plain.grouped, null, '不分组时 grouped 为 null');
  assert.ok(plain.items.length <= 20);
});
test('O. 列表与概要修复', '会议列表带排期概要，卡片渲染概要行', async () => {
  const d = (await call('/api/meetings')).json();
  assert.equal(d.success, true);
  d.data.forEach(m => {
    assert.ok(m.schedule_summary, '会议应带 schedule_summary');
    for (const k of ['points', 'orders', 'departments', 'systems', 'versions', 'projects']) {
      assert.ok(typeof m.schedule_summary[k] === 'number', '缺少概要字段：' + k);
    }
  });
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'meetings.js'), 'utf8');
  assert.ok(src.includes('排期概要'));
  assert.ok(src.includes('暂无排期'));
  assert.ok(src.includes('fileOpenInfo(') && src.includes('open.downloadUrl'));
});

// ==================================================================
// Q. 系统别名匹配
// ==================================================================
test('Q. 系统别名匹配', '文件名只含别名时仍自动匹配到标准系统并关联需求点', async () => {
  const aliasLabel = '清算系统=清算,清算平台';
  const add = await call('/api/config', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ category: 'system_alias', label: aliasLabel })
  });
  assert.equal(add.json().success, true);
  try {
    const v = '别名匹配测试版本';
    const verDir = path.join(tmpRoot, 'spec', v);
    fs.mkdirSync(verDir, { recursive: true });
    const aliasOnly = path.join(verDir, '清算平台对账功能.docx');
    const standard = path.join(verDir, '清算系统需求规格.docx');
    fs.writeFileSync(aliasOnly, 'alias');
    fs.writeFileSync(standard, 'standard');

    const o = db.prepare('INSERT INTO requirement_orders (order_number,name,department) VALUES (?,?,?)').run('ALIAS-01', '别名订单', '清算部');
    const oid = Number(o.lastInsertRowid);
    const pt = db.prepare('INSERT INTO requirement_points (order_id,point_number,description) VALUES (?,?,?)').run(oid, 'ALIAS-01001', '清算系统需求点');
    const pid = Number(pt.lastInsertRowid);
    db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project,project_name) VALUES (?,?,?,?,?,?,?)')
      .run(meetingId, oid, pid, '清算系统', v, 0, null);

    const scan = await call('/api/specs/scan', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: v })
    });
    assert.equal(scan.json().success, true);
    const rows = db.prepare('SELECT file_name, matched_systems, auto_matched, id FROM spec_documents WHERE version=?').all(v);
    assert.equal(rows.length, 2);
    rows.forEach(r => {
      assert.equal(r.auto_matched, 1);
      assert.equal(r.matched_systems, '清算系统', '别名命中后仍应存标准系统名');
    });
    const linked = db.prepare('SELECT spec_id, point_id FROM spec_document_points WHERE point_id=?').all(pid);
    assert.equal(linked.length, 2, '两份文档都应关联到清算系统的需求点');
  } finally {
    await call('/api/config/system_alias/' + encodeURIComponent(aliasLabel), { method: 'DELETE' });
  }
});
test('Q. 系统别名匹配', '未配置别名时行为与原来一致', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'specs.js'), 'utf8');
  assert.ok(src.includes('matchSystemsInFileName'));
  assert.ok(src.includes('getSystemAliases'));
  assert.ok(src.includes('fileName.includes(sys)'), '仍应保留标准名精确匹配');
});

// ==================================================================
// R. 临时文件、树状层级与匹配不跳页
// ==================================================================
test('R. 归档树与临时文件', '系统临时文件不产生归档记录', async () => {
  const v = '临时文件测试版本';
  const verDir = path.join(tmpRoot, 'spec', v);
  fs.mkdirSync(verDir, { recursive: true });
  ['~$临时文档.docx', '.DS_Store', 'Thumbs.db', 'desktop.ini', '缓存.tmp', '备份.bak', '清算系统正常文档.docx']
    .forEach(name => fs.writeFileSync(path.join(verDir, name), 'x'));
  const r = await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v })
  });
  assert.equal(r.json().success, true);
  const rows = db.prepare('SELECT file_name FROM spec_documents WHERE version=?').all(v);
  assert.deepEqual(rows.map(x => x.file_name), ['清算系统正常文档.docx'], '只应归档正常文档');
});
test('R. 归档树与临时文件', '树中文档按系统→需求单→需求点展开', async () => {
  const v = '层级测试版本';
  const verDir = path.join(tmpRoot, 'spec', v);
  fs.mkdirSync(verDir, { recursive: true });
  fs.writeFileSync(path.join(verDir, '清算系统层级文档.docx'), 'doc');
  const o = db.prepare('INSERT INTO requirement_orders (order_number,name,department) VALUES (?,?,?)').run('TREE-01', '层级需求单', '清算部');
  const oid = Number(o.lastInsertRowid);
  const pt = db.prepare('INSERT INTO requirement_points (order_id,point_number,description) VALUES (?,?,?)').run(oid, 'TREE-01001', '层级需求点');
  const pid = Number(pt.lastInsertRowid);
  db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project,project_name) VALUES (?,?,?,?,?,?,?)')
    .run(meetingId, oid, pid, '清算系统', v, 0, null);
  await call('/api/specs/scan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: v })
  });
  const d = (await call('/api/specs/tree')).json();
  const entry = d.data.find(x => x.version === v);
  assert.ok(entry, '树中应有该版本');
  const doc = entry.wordVersions.find(x => x.file_name === '清算系统层级文档.docx');
  assert.ok(doc, 'word版本分支应有该文档');
  assert.equal(doc.archive_category, 'word_version');
  assert.ok(Array.isArray(doc.allSystems), '文档应带 allSystems 层级');
  assert.equal(doc.allSystems[0].name, '清算系统');
  assert.equal(doc.allSystems[0].orders[0].order_number, 'TREE-01');
  assert.equal(doc.allSystems[0].orders[0].points[0].point_id, pid);
});
test('R. 归档树与临时文件', '手工匹配成功后原地刷新且保留展开与滚动状态', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'specs.js'), 'utf8');
  const a = src.indexOf('async function confirmSpecMatch()');
  const b = src.indexOf('async function deleteSpec(', a);
  const body = src.slice(a, b);
  assert.ok(body.length > 0);
  assert.ok(body.includes('closeModal'));
  assert.ok(body.includes('refreshSpecAfterMatch'), '匹配成功后应触发原地刷新');
  assert.ok(!body.includes('navigate('), '不应跳转页面');
  const helper = src.slice(src.indexOf('async function refreshSpecAfterMatch('), a);
  assert.ok(helper.includes('window.scrollY') && helper.includes('scrollTo'), '应保留滚动位置');
  assert.ok(helper.includes('tree-children'), '应保留分支展开状态');
  assert.ok(helper.includes('loadSpecQuery'), '文档查询 Tab 也应同步刷新');
});

// ==================================================================
// S. 需规扫描规则收紧：无系统跳过 / 部门名过滤需求单
// ==================================================================
test('S. 扫描规则收紧', '匹配不到系统的文档跳过归档并反馈文件名', async () => {
  const v = '无系统跳过测试版本';
  const verDir = path.join(tmpRoot, 'spec', v);
  fs.mkdirSync(verDir, { recursive: true });
  fs.writeFileSync(path.join(verDir, '无系统文档.docx'), 'skip');
  fs.writeFileSync(path.join(verDir, '清算系统正常文档.docx'), 'keep');
  // 先造一条旧记录，验证跳过的文件旧记录也会被清理
  db.prepare("INSERT INTO spec_documents (version,file_name,file_path,doc_type,archive_category,matched_systems) VALUES (?,?,?,'spec_doc','word_version','-')")
    .run(v, '无系统文档.docx', path.join(verDir, '无系统文档.docx'));

  const r = (await call('/api/specs/scan', {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ version: v })
  })).json();
  assert.equal(r.success, true);
  assert.equal(r.skipped_count, 1, '应跳过 1 个未匹配系统的文档');
  assert.ok(r.skipped.includes('无系统文档.docx'));
  assert.match(r.message, /跳过 1 个未匹配到系统的文档/);
  assert.match(r.message, /改名包含系统名或系统别名/);
  assert.equal(r.count, 1, '仅归档匹配到系统的文档');

  const recs = db.prepare('SELECT file_name, matched_systems FROM spec_documents WHERE version=?').all(v);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].file_name, '清算系统正常文档.docx');
  assert.notEqual(recs[0].matched_systems, '-');
  const entry = (await call('/api/specs/tree')).json().data.find(x => x.version === v);
  assert.equal(entry.wordVersions.length, 1, '树中不应出现未匹配系统的文档');
});

test('S. 扫描规则收紧', '占位符 "-" 不被当作系统名参与匹配', async () => {
  const add = await call('/api/config', {
    method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ category: 'system', label: '-' })
  });
  assert.equal(add.json().success, true);
  try {
    const v = '占位系统测试版本';
    const verDir = path.join(tmpRoot, 'spec', v);
    fs.mkdirSync(verDir, { recursive: true });
    fs.writeFileSync(path.join(verDir, '占位-测试.docx'), 'placeholder');
    const r = (await call('/api/specs/scan', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ version: v })
    })).json();
    assert.equal(r.skipped_count, 1, '"-" 命中不应归档');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM spec_documents WHERE version=?').get(v).c, 0);
    const sysList = (await call('/api/specs/systems?version=' + encodeURIComponent(v))).json().data.systems;
    assert.ok(!sysList.includes('-'), '下拉选项不应出现占位系统 "-"');
    const filters = (await call('/api/specs/query?page=1&pageSize=1')).json().filters;
    assert.ok(!filters.systems.includes('-'), '查询筛选不应出现占位系统 "-"');
  } finally {
    await call('/api/config/system/' + encodeURIComponent('-'), { method: 'DELETE' });
  }
});

test('S. 部门名过滤', '文件名含部门名时只关联该部门提出的需求单', async () => {
  const v = '部门过滤测试版本';
  const verDir = path.join(tmpRoot, 'spec', v);
  fs.mkdirSync(verDir, { recursive: true });
  fs.writeFileSync(path.join(verDir, '清算系统清算部需求规格.docx'), 'doc');

  const mk = (num, dept) => {
    const o = db.prepare('INSERT INTO requirement_orders (order_number,name,department) VALUES (?,?,?)').run(num, '部门过滤单', dept);
    return Number(o.lastInsertRowid);
  };
  const oidA = mk('DEP-01', '清算部');
  const oidB = mk('DEP-02', '交易中心');
  const pA = Number(db.prepare('INSERT INTO requirement_points (order_id,point_number,description) VALUES (?,?,?)')
    .run(oidA, 'DEP-01001', '清算部需求点').lastInsertRowid);
  const pB = Number(db.prepare('INSERT INTO requirement_points (order_id,point_number,description) VALUES (?,?,?)')
    .run(oidB, 'DEP-02001', '交易中心需求点').lastInsertRowid);
  for (const [oid, pid] of [[oidA, pA], [oidB, pB]]) {
    db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project,project_name) VALUES (?,?,?,?,?,?,?)')
      .run(meetingId, oid, pid, '清算系统', v, 0, null);
  }

  const scan = (await call('/api/specs/scan', {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ version: v })
  })).json();
  assert.equal(scan.skipped_count, 0);
  const spec = db.prepare('SELECT * FROM spec_documents WHERE version=?').get(v);
  assert.equal(spec.matched_systems, '清算系统');
  assert.equal(spec.matched_department, '清算部');
  const linked = db.prepare('SELECT point_id FROM spec_document_points WHERE spec_id=?').all(spec.id).map(x => x.point_id);
  assert.deepEqual(linked, [pA], '只应关联清算部的需求点');

  // 树层级：系统下只出现清算部的需求单
  const entry = (await call('/api/specs/tree?version=' + encodeURIComponent(v))).json().data[0];
  const doc = entry.wordVersions[0];
  assert.equal(doc.matched_department, '清算部');
  const sysNode = doc.allSystems.find(x => x.name === '清算系统');
  assert.ok(sysNode);
  assert.deepEqual(sysNode.orders.map(o => o.order_number), ['DEP-01']);
  assert.deepEqual(sysNode.orders[0].points.map(p => p.point_id), [pA]);

  // 文档查询：关联字段与部门筛选口径一致
  const q = (await call('/api/specs/query?version=' + encodeURIComponent(v))).json();
  const row = q.items.find(x => x.id === spec.id);
  assert.ok(row);
  assert.equal(row.related_orders, 'DEP-01');
  assert.equal(row.related_departments, '清算部');
  const wrong = (await call('/api/specs/query?version=' + encodeURIComponent(v) + '&department=' + encodeURIComponent('交易中心'))).json();
  assert.equal(wrong.total, 0, '交易中心不应查到限定清算部的文档');
  const right = (await call('/api/specs/query?version=' + encodeURIComponent(v) + '&department=' + encodeURIComponent('清算部'))).json();
  assert.equal(right.total, 1);

  // 匹配弹窗预览也按部门收窄
  const preview = (await call('/api/specs/systems?version=' + encodeURIComponent(v) + '&department=' + encodeURIComponent('清算部'))).json();
  assert.deepEqual(preview.data.systemGroups['清算系统'].map(p => p.id), [pA]);
});

test('S. 部门名过滤', '手动匹配不允许空系统或占位系统', async () => {
  const v = '手动校验测试版本';
  const verDir = path.join(tmpRoot, 'spec', v);
  fs.mkdirSync(verDir, { recursive: true });
  fs.writeFileSync(path.join(verDir, '清算系统手动校验.docx'), 'doc');
  await call('/api/specs/scan', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ version: v }) });
  const id = db.prepare('SELECT id FROM spec_documents WHERE version=?').get(v).id;
  const empty = await call('/api/specs/' + id + '/match', {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ systems: [] })
  });
  assert.equal(empty.status, 400, '禁止无系统匹配');
  const placeholder = await call('/api/specs/' + id + '/match', {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ systems: ['-'] })
  });
  assert.equal(placeholder.status, 400, '禁止占位符系统');
});

test('S. 扫描规则收紧', '页面规则说明已补充且不再用 "-" 充当系统占位', () => {
  const specs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'specs.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(!specs.includes('style="color:#ccc">-'), '空的匹配系统不应显示为 "-"');
  assert.ok(specs.includes('未匹配'), '应有未匹配的明确文案');
  assert.ok(html.includes('否则跳过不归档'), '目录规则应说明跳过策略');
  assert.ok(html.includes('部门名'), '目录规则应说明部门限定');
  assert.ok(html.includes('spec-match-department'), '匹配弹窗应展示部门限定');
});

// ==================================================================
// T. 会议管理分页与筛选
// ==================================================================
test('T. 会议分页筛选', '无参数仍返回全量列表，兼容下拉调用', async () => {
  // 测试库只有自动化创建的会议，这里补两场 CCB 会议作为筛选样本
  for (const m of [
    { meeting_name: 'CCB第21次会议-7月评审', meeting_date: '2026-07-15', notes: '评审Q3第一批次：交易性能优化' },
    { meeting_name: 'CCB第22次会议-8月评审', meeting_date: '2026-08-15', notes: '评审Q3第二批次：风控接口升级' }
  ]) {
    const r = await call('/api/meetings', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(m) });
    assert.equal(r.json().success, true);
  }
  const d = (await call('/api/meetings')).json();
  assert.equal(d.success, true);
  assert.ok(Array.isArray(d.data));
  assert.ok(d.data.length >= 3);
  assert.ok(d.data.every(m => m.schedule_summary), '每项带排期概要');
});

test('T. 会议分页筛选', '仅显示CCB会议按名称过滤（不区分大小写）', async () => {
  await call('/api/meetings', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ meeting_name: '月度需求评审会', meeting_date: '2026-09-01', notes: '非CCB' }) });
  await call('/api/meetings', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ meeting_name: 'ccb第23次会议', meeting_date: '2026-09-02', notes: '小写ccb' }) });
  const all = (await call('/api/meetings')).json().data;
  assert.ok(all.some(m => m.meeting_name === '月度需求评审会'));
  const ccb = (await call('/api/meetings?ccb_only=1')).json().data;
  assert.ok(ccb.length >= 3);
  assert.ok(ccb.every(m => /ccb/i.test(m.meeting_name)), '只返回名称含CCB的会议');
  assert.ok(!ccb.some(m => m.meeting_name === '月度需求评审会'));
  assert.ok(ccb.some(m => m.meeting_name === 'ccb第23次会议'), '小写 ccb 也应命中');
});

test('T. 会议分页筛选', '关键字与日期范围筛选', async () => {
  const byName = (await call('/api/meetings?keyword=' + encodeURIComponent('第21次'))).json().data;
  assert.equal(byName.length, 1);
  assert.equal(byName[0].meeting_name, 'CCB第21次会议-7月评审');
  const byNotes = (await call('/api/meetings?keyword=' + encodeURIComponent('Q3第二批次'))).json().data;
  assert.equal(byNotes.length, 1);
  const range = (await call('/api/meetings?date_from=2026-08-01&date_to=2026-08-31')).json().data;
  assert.equal(range.length, 1);
  assert.ok(range.every(m => m.meeting_date >= '2026-08-01' && m.meeting_date <= '2026-08-31'));
});

test('T. 会议分页筛选', '分页返回页码信息且各页不重复', async () => {
  const p1 = (await call('/api/meetings?page=1&pageSize=2')).json();
  assert.equal(p1.data.length, 2);
  assert.equal(p1.page, 1);
  assert.equal(p1.pageSize, 2);
  assert.ok(p1.total >= 4);
  assert.ok(p1.totalPages >= 2);
  const p2 = (await call('/api/meetings?page=2&pageSize=2')).json();
  assert.equal(p2.data.length, 2);
  const ids1 = p1.data.map(m => m.id);
  assert.ok(p2.data.every(m => !ids1.includes(m.id)), '不同页不应重复');
  const filtered = (await call('/api/meetings?ccb_only=1&page=1&pageSize=1')).json();
  assert.equal(filtered.data.length, 1);
  assert.ok(filtered.total >= 3, '筛选后的 total 应为筛选结果数');
});

test('T. 会议分页筛选', '页面提供筛选栏与分页器', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'meetings.js'), 'utf8');
  ['mtg-keyword', 'mtg-date-from', 'mtg-date-to', 'mtg-ccb-only', 'meetings-pagination', 'meeting-result-info']
    .forEach(id => assert.ok(html.includes('id="' + id + '"'), '缺少 ' + id));
  assert.ok(html.includes('仅显示CCB会议'));
  assert.ok(js.includes("renderPagination('meetings-pagination'"));
  assert.ok(js.includes('async function loadMeetings(page)'));
  assert.ok(js.includes('resetMeetingFilter'));
  const meetingsHtml = html.slice(html.indexOf('id="page-meetings"'), html.indexOf('<!-- Files Page -->'));
  assert.match(meetingsHtml, /orders-header-right[\s\S]*?data-action="showCreateMeeting"/, '新建排期会议按钮应在标题行右侧');
  assert.equal((meetingsHtml.match(/class="filter-bar"/g) || []).length, 2, '会议管理与排期查询均使用筛选栏');
  assert.ok(meetingsHtml.includes('class="filter-actions"'), '查询/重置按钮应在筛选操作区');
});

// ==================================================================
// U. 业务参数自定义排序
// ==================================================================
test('U. 业务参数排序', '按完整顺序列表重排并持久化', async () => {
  const before = (await call('/api/config/department')).json().data;
  assert.equal(before.length, 3);
  const order = [before[2], before[0], before[1]];
  const r = await call('/api/config/department/order', {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ labels: order })
  });
  assert.equal(r.json().success, true);
  assert.deepEqual((await call('/api/config/department')).json().data, order);
  await call('/api/config/department/order', {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ labels: before })
  });
  assert.deepEqual((await call('/api/config/department')).json().data, before, '应能还原顺序');
});

test('U. 业务参数排序', '拒绝不完整/重复/未知条目', async () => {
  const before = (await call('/api/config/system')).json().data;
  const invalid = [
    before.slice(0, 1),
    [before[0], before[0], before[1], before[2]],
    [before[0], before[1], before[2], '未知系统']
  ];
  for (const labels of invalid) {
    const r = await call('/api/config/system/order', {
      method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ labels })
    });
    assert.equal(r.status, 400);
    assert.equal(r.json().success, false);
  }
  assert.deepEqual((await call('/api/config/system')).json().data, before, '非法排序不应改动配置');
});

test('U. 业务参数排序', '页面支持拖拽排序，部门与系统别名可改名', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'config.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  ['configDragStart', 'configDrop', 'configDragEnd'].forEach(fn => assert.ok(js.includes(fn), '缺少 ' + fn));
  assert.ok(js.includes("'/order'"), '应提交排序接口');
  assert.ok(js.includes('draggable="true"'));
  assert.ok(html.includes('拖拽调整顺序'));
  assert.ok(html.includes('系统别名</b>只影响后续目录扫描'));
  assert.ok(js.includes("['system_alias', 'department', 'project', 'version']"), '部门、项目、版本与系统别名显示修改按钮');
  assert.ok(js.includes('update_history'), '应提交历史数据处理选项');
  assert.ok(html.includes('config-rename-options'));
  assert.ok(js.includes('showEditConfig') && js.includes('editingConfigLabel'));
});

// ==================================================================
// V. 系统别名修改（影响可控，单独开放）
// ==================================================================
test('V. 系统别名修改', '支持原地改名并保持位置不变', async () => {
  const before = (await call('/api/config/system_alias')).json().data;
  const old = '测试别名=测试,测试简称';
  const next = '测试别名=测试,测试简写';
  await call('/api/config', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ category: 'system_alias', label: old }) });
  const list = (await call('/api/config/system_alias')).json().data;
  assert.ok(list.includes(old));

  const r = await call('/api/config/system_alias/' + encodeURIComponent(old), {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: next })
  });
  assert.equal(r.json().success, true);
  const after = (await call('/api/config/system_alias')).json().data;
  assert.ok(after.includes(next) && !after.includes(old));
  assert.deepEqual(after, list.map(x => x === old ? next : x), '改名后应保持原位置');

  await call('/api/config/system_alias/' + encodeURIComponent(next), {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: old })
  });
  await call('/api/config/system_alias/' + encodeURIComponent(old), { method: 'DELETE' });
  assert.deepEqual((await call('/api/config/system_alias')).json().data, before, '应还原测试前状态');
});

test('V. 系统别名修改', '拒绝空名/重复名/不存在的原名', async () => {
  for (const label of ['别名A=甲', '别名B=乙']) {
    await call('/api/config', { method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ category: 'system_alias', label }) });
  }
  const put = (oldLabel, label) => call('/api/config/system_alias/' + encodeURIComponent(oldLabel), {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label })
  });
  assert.equal((await put('别名A=甲', '')).status, 400);
  assert.equal((await put('别名A=甲', '别名B=乙')).status, 400);
  assert.equal((await put('不存在', '新名=丙')).status, 400);
  const after = (await call('/api/config/system_alias')).json().data;
  assert.ok(after.includes('别名A=甲') && after.includes('别名B=乙'), '非法修改不应改动配置');
  for (const label of ['别名A=甲', '别名B=乙']) {
    await call('/api/config/system_alias/' + encodeURIComponent(label), { method: 'DELETE' });
  }
});

test('V. 系统别名修改', '其它业务参数分类仍禁止改名', async () => {
  const r = await call('/api/config/system/' + encodeURIComponent('清算系统'), {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: '系统改名测试' })
  });
  assert.equal(r.status, 400);
  assert.ok((await call('/api/config/system')).json().data.includes('清算系统'));
});

// ==================================================================
// W. 禁止处理涉密信息提醒
// ==================================================================
test('W. 安全提醒', '主界面与登录页均保留精简的涉密禁令', () => {
  const index = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  const login = fs.readFileSync(path.join(ROOT, 'public', 'login.html'), 'utf8');
  assert.ok(index.includes('security-notice'), '主界面应有安全提醒条');
  assert.ok(/<div class="security-notice">严禁处理涉密信息<\/div>/.test(index), '主界面提醒应精简为「严禁处理涉密信息」');
  assert.equal(cssDecl(parseCss(css), '.security-notice', 'position'), 'sticky', '提醒条样式应保留 position:sticky');
  assert.ok(login.includes('security-banner'), '登录页应有安全提醒');
  assert.ok(/<div class="security-banner">严禁处理涉密信息<\/div>/.test(login), '登录页提醒应精简为「严禁处理涉密信息」');
});

// ==================================================================
// Y. 部门改名与历史数据更新
// ==================================================================
const cfgModule = require('../server/config.js');

test('Y. 部门改名', '影响预览准确，仅改配置时历史数据保留原名且旧名成为别名', async () => {
  const snapshot = cfgModule.snapshot();
  const OLD = '改名测试部', NEW = '新测试部';
  await call('/api/config', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ category: 'department', label: OLD }) });
  const o1 = db.prepare('INSERT INTO requirement_orders (order_number,name,department,related_departments) VALUES (?,?,?,?)')
    .run('RM-RENAME-1', '改名测试单1', OLD, OLD + ',清算部').lastInsertRowid;
  const o2 = db.prepare('INSERT INTO requirement_orders (order_number,name,department) VALUES (?,?,?)')
    .run('RM-RENAME-2', '改名测试单2', OLD).lastInsertRowid;
  const d1 = db.prepare('INSERT INTO spec_documents (version,file_name,file_path,matched_department) VALUES (?,?,?,?)')
    .run('v1', 'rename.docx', '/tmp/rename.docx', OLD).lastInsertRowid;
  try {
    const impact = (await call('/api/config/department/rename-impact?label=' + encodeURIComponent(OLD))).json();
    assert.equal(impact.success, true);
    assert.deepEqual({ orders: impact.data.orders, relatedOrders: impact.data.relatedOrders, specDocs: impact.data.specDocs, total: impact.data.total },
      { orders: 2, relatedOrders: 1, specDocs: 1, total: 4 });

    const r = await call('/api/config/department/' + encodeURIComponent(OLD), {
      method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: NEW, update_history: false })
    });
    assert.equal(r.json().success, true);
    assert.ok((await call('/api/config/department')).json().data.includes(NEW));

    assert.equal(db.prepare('SELECT department FROM requirement_orders WHERE id=?').get(o1).department, OLD);
    assert.equal(db.prepare('SELECT related_departments FROM requirement_orders WHERE id=?').get(o1).related_departments, OLD + ',清算部');
    assert.equal(db.prepare('SELECT matched_department FROM spec_documents WHERE id=?').get(d1).matched_department, OLD);

    assert.ok((await call('/api/config')).json().data.department_alias.includes(NEW + '=' + OLD), '旧名应保留为别名');
    const list = (await call('/api/orders?department=' + encodeURIComponent(NEW))).json();
    assert.ok(list.items.some(o => o.order_number === 'RM-RENAME-1'), '按新名筛选应能查到旧名需求单');
  } finally {
    cfgModule.restore(snapshot);
    db.prepare('DELETE FROM requirement_orders WHERE id IN (?,?)').run(o1, o2);
    db.prepare('DELETE FROM spec_documents WHERE id=?').run(d1);
  }
});

test('Y. 部门改名', '同步更新历史数据，逗号分隔字段按 token 精确替换', async () => {
  const snapshot = cfgModule.snapshot();
  const OLD = '改名测试部2', NEW = '新测试部2', OLDER = '更老的名称';
  await call('/api/config', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ category: 'department', label: OLD }) });
  cfgModule.getAll().department_alias.push(OLD + '=' + OLDER); // 预置链式别名
  const o1 = db.prepare('INSERT INTO requirement_orders (order_number,name,department,related_departments) VALUES (?,?,?,?)')
    .run('RM-RENAME-3', '改名测试单3', OLD, OLD + ',清算部,改名测试部20').lastInsertRowid;
  const o2 = db.prepare('INSERT INTO requirement_orders (order_number,name,department,related_departments) VALUES (?,?,?,?)')
    .run('RM-RENAME-4', '改名测试单4', '清算部', OLD).lastInsertRowid;
  const d1 = db.prepare('INSERT INTO spec_documents (version,file_name,file_path,matched_department) VALUES (?,?,?,?)')
    .run('v1', 'rename2.docx', '/tmp/rename2.docx', OLD + ',清算部').lastInsertRowid;
  try {
    const r = await call('/api/config/department/' + encodeURIComponent(OLD), {
      method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: NEW, update_history: true })
    });
    assert.equal(r.json().success, true);
    assert.deepEqual(r.json().data.history, { orders: 1, relatedOrders: 2, specDocs: 1, total: 4 });

    assert.equal(db.prepare('SELECT department FROM requirement_orders WHERE id=?').get(o1).department, NEW);
    assert.equal(db.prepare('SELECT department FROM requirement_orders WHERE id=?').get(o2).department, '清算部', '非该部门的需求单不应被改动');
    assert.equal(db.prepare('SELECT related_departments FROM requirement_orders WHERE id=?').get(o1).related_departments,
      NEW + ',清算部,改名测试部20', '相似名称不应被子串替换');
    assert.equal(db.prepare('SELECT related_departments FROM requirement_orders WHERE id=?').get(o2).related_departments, NEW);
    assert.equal(db.prepare('SELECT matched_department FROM spec_documents WHERE id=?').get(d1).matched_department, NEW + ',清算部');

    const aliases = (await call('/api/config')).json().data.department_alias;
    assert.ok(aliases.includes(NEW + '=' + OLD + ',' + OLDER), '改名应合并并展平旧别名');
    assert.ok(!aliases.some(a => a.startsWith(OLD + '=')), '旧键应被移除');
    const list = (await call('/api/orders?department=' + encodeURIComponent(OLDER))).json();
    assert.ok(list.items.some(o => o.order_number === 'RM-RENAME-3'), '旧别名筛选应等价到新部门');
  } finally {
    cfgModule.restore(snapshot);
    db.prepare('DELETE FROM requirement_orders WHERE id IN (?,?)').run(o1, o2);
    db.prepare('DELETE FROM spec_documents WHERE id=?').run(d1);
  }
});

test('Y. 部门改名', '拒绝空名、重名与不存在的原名', async () => {
  const snapshot = cfgModule.snapshot();
  await call('/api/config', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ category: 'department', label: '改名校验部' }) });
  const put = (oldLabel, label) => call('/api/config/department/' + encodeURIComponent(oldLabel), {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label, update_history: true })
  });
  try {
    assert.equal((await put('改名校验部', '')).status, 400);
    assert.equal((await put('改名校验部', '清算部')).status, 400);
    assert.equal((await put('不存在部门', '新名')).status, 400);
    const list = (await call('/api/config/department')).json().data;
    assert.ok(list.includes('改名校验部') && list.includes('清算部'), '非法改名不应改动配置');
  } finally { cfgModule.restore(snapshot); }
});

// ==================================================================
// Z. 项目改名与历史数据更新
// ==================================================================
test('Z. 项目改名', '影响预览与同步更新历史排期，旧名保留为别名', async () => {
  const snapshot = cfgModule.snapshot();
  const OLD = '改名测试项目', NEW = '新测试项目';
  await call('/api/config', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ category: 'project', label: OLD }) });
  const o = db.prepare('INSERT INTO requirement_orders (order_number,name) VALUES (?,?)').run('RM-PROJ-1', '项目改名单');
  const oid = Number(o.lastInsertRowid);
  const pt = db.prepare('INSERT INTO requirement_points (order_id,point_number,description) VALUES (?,?,?)')
    .run(oid, 'RM-PROJ-P1', '项目改名需求点');
  const pid = Number(pt.lastInsertRowid);
  const sid = db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project,project_name) VALUES (?,?,?,?,?,1,?)')
    .run(meetingId, oid, pid, '清算系统', 'v1', OLD).lastInsertRowid;
  const doc = db.prepare("INSERT INTO spec_documents (version,file_name,file_path,doc_type) VALUES (?,?,?,'spec_doc')")
    .run('v1', 'proj.docx', '/tmp/proj.docx').lastInsertRowid;
  db.prepare('INSERT INTO spec_document_points (spec_id,point_id) VALUES (?,?)').run(doc, pid);
  try {
    const impact = (await call('/api/config/project/rename-impact?label=' + encodeURIComponent(OLD))).json();
    assert.deepEqual(impact.data, { schedules: 1, total: 1 });

    const r = await call('/api/config/project/' + encodeURIComponent(OLD), {
      method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: NEW, update_history: true })
    });
    assert.equal(r.json().success, true);
    assert.deepEqual(r.json().data.history, { schedules: 1, total: 1 });
    assert.equal(db.prepare('SELECT project_name FROM ccb_schedules WHERE id=?').get(sid).project_name, NEW);
    assert.ok((await call('/api/config')).json().data.project_alias.includes(NEW + '=' + OLD));

    const list = (await call('/api/specs/query?project_name=' + encodeURIComponent(OLD))).json();
    assert.ok(list.items.some(x => x.id === doc), '旧项目名筛选应等价到新项目');
  } finally {
    cfgModule.restore(snapshot);
    db.prepare('DELETE FROM spec_document_points WHERE spec_id=?').run(doc);
    db.prepare('DELETE FROM spec_documents WHERE id=?').run(doc);
    db.prepare('DELETE FROM requirement_orders WHERE id=?').run(oid);
  }
});

test('Z. 项目改名', '仅改配置时历史排期保留原名', async () => {
  const snapshot = cfgModule.snapshot();
  const OLD = '改名测试项目2', NEW = '新测试项目2';
  await call('/api/config', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ category: 'project', label: OLD }) });
  const o = db.prepare('INSERT INTO requirement_orders (order_number,name) VALUES (?,?)').run('RM-PROJ-2', '项目改名单2');
  const oid = Number(o.lastInsertRowid);
  const pt = db.prepare('INSERT INTO requirement_points (order_id,point_number,description) VALUES (?,?,?)')
    .run(oid, 'RM-PROJ-P2', '项目改名需求点2');
  const pid = Number(pt.lastInsertRowid);
  const sid = db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project,project_name) VALUES (?,?,?,?,?,1,?)')
    .run(meetingId, oid, pid, '清算系统', 'v1', OLD).lastInsertRowid;
  try {
    const r = await call('/api/config/project/' + encodeURIComponent(OLD), {
      method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: NEW, update_history: false })
    });
    assert.equal(r.json().success, true);
    assert.ok((await call('/api/config/project')).json().data.includes(NEW));
    assert.equal(db.prepare('SELECT project_name FROM ccb_schedules WHERE id=?').get(sid).project_name, OLD);
    assert.ok((await call('/api/config')).json().data.project_alias.includes(NEW + '=' + OLD));
  } finally {
    cfgModule.restore(snapshot);
    db.prepare('DELETE FROM requirement_orders WHERE id=?').run(oid);
  }
});

// ==================================================================
// AA. 版本改名与历史数据更新
// ==================================================================
test('AA. 版本改名', '影响预览与同步更新历史版本，旧版本目录仍可扫描', async () => {
  const snapshot = cfgModule.snapshot();
  const OLD = '改名版本测试V', NEW = '改名版本测试V新';
  const verDir = path.join(tmpRoot, 'spec', OLD);
  fs.mkdirSync(verDir, { recursive: true });
  const fileName = '清算系统需求规格.docx';
  fs.writeFileSync(path.join(verDir, fileName), 'x');
  await call('/api/config', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ category: 'version', label: OLD }) });
  const o = db.prepare('INSERT INTO requirement_orders (order_number,name) VALUES (?,?)').run('RM-VER-1', '版本改名单');
  const oid = Number(o.lastInsertRowid);
  const pt = db.prepare('INSERT INTO requirement_points (order_id,point_number,description,version) VALUES (?,?,?,?)')
    .run(oid, 'RM-VER-P1', '版本改名需求点', OLD);
  const pid = Number(pt.lastInsertRowid);
  const sid = db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project) VALUES (?,?,?,?,?,0)')
    .run(meetingId, oid, pid, '清算系统', OLD).lastInsertRowid;
  const oldDoc = db.prepare("INSERT INTO spec_documents (version,file_name,file_path,doc_type) VALUES (?,?,?,'spec_doc')")
    .run(OLD, 'old-ver.docx', path.join(verDir, 'old-ver.docx')).lastInsertRowid;
  try {
    const impact = (await call('/api/config/version/rename-impact?label=' + encodeURIComponent(OLD))).json();
    assert.deepEqual(impact.data, { points: 1, schedules: 1, specDocs: 1, total: 3 });

    const r = await call('/api/config/version/' + encodeURIComponent(OLD), {
      method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: NEW, update_history: true })
    });
    assert.equal(r.json().success, true);
    assert.deepEqual(r.json().data.history, { points: 1, schedules: 1, specDocs: 1, total: 3 });
    assert.equal(db.prepare('SELECT version FROM requirement_points WHERE id=?').get(pid).version, NEW);
    assert.equal(db.prepare('SELECT version FROM ccb_schedules WHERE id=?').get(sid).version, NEW);
    assert.equal(db.prepare('SELECT version FROM spec_documents WHERE id=?').get(oldDoc).version, NEW);
    assert.ok((await call('/api/config')).json().data.version_alias.includes(NEW + '=' + OLD));

    // 磁盘目录仍是旧名时，按新版本名扫描仍应命中并写入新版本名
    const scan = await call('/api/specs/scan', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ version: NEW })
    });
    assert.equal(scan.json().success, true);
    assert.notEqual(scan.json().data.skipBecauseMissingVersionDir, true);
    const scanned = db.prepare('SELECT id FROM spec_documents WHERE file_name=? AND version=?').get(fileName, NEW);
    assert.ok(scanned, '旧目录中的文件应归档到新版本名');

    const q = (await call('/api/specs/query?version=' + encodeURIComponent(OLD))).json();
    assert.ok(q.items.some(x => x.id === scanned.id), '旧版本名筛选应等价到新版本');
  } finally {
    cfgModule.restore(snapshot);
    db.prepare('DELETE FROM spec_documents WHERE version IN (?,?)').run(OLD, NEW);
    db.prepare('DELETE FROM requirement_orders WHERE id=?').run(oid);
    fs.rmSync(path.join(tmpRoot, 'spec', OLD), { recursive: true, force: true });
    fs.rmSync(path.join(tmpRoot, 'spec', NEW), { recursive: true, force: true });
  }
});

test('AA. 版本改名', '仅改配置时历史版本保留原名', async () => {
  const snapshot = cfgModule.snapshot();
  const OLD = '改名版本测试V2', NEW = '改名版本测试V2新';
  await call('/api/config', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ category: 'version', label: OLD }) });
  const o = db.prepare('INSERT INTO requirement_orders (order_number,name) VALUES (?,?)').run('RM-VER-2', '版本改名单2');
  const oid = Number(o.lastInsertRowid);
  const pt = db.prepare('INSERT INTO requirement_points (order_id,point_number,description,version) VALUES (?,?,?,?)')
    .run(oid, 'RM-VER-P2', '版本改名需求点2', OLD);
  const pid = Number(pt.lastInsertRowid);
  const sid = db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project) VALUES (?,?,?,?,?,0)')
    .run(meetingId, oid, pid, '清算系统', OLD).lastInsertRowid;
  try {
    const r = await call('/api/config/version/' + encodeURIComponent(OLD), {
      method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: NEW, update_history: false })
    });
    assert.equal(r.json().success, true);
    assert.ok((await call('/api/config/version')).json().data.includes(NEW));
    assert.equal(db.prepare('SELECT version FROM requirement_points WHERE id=?').get(pid).version, OLD);
    assert.equal(db.prepare('SELECT version FROM ccb_schedules WHERE id=?').get(sid).version, OLD);
    assert.ok((await call('/api/config')).json().data.version_alias.includes(NEW + '=' + OLD));
    const q = (await call('/api/specs/query?version=' + encodeURIComponent(NEW))).json();
    assert.ok(Array.isArray(q.items));
  } finally {
    cfgModule.restore(snapshot);
    db.prepare('DELETE FROM requirement_orders WHERE id=?').run(oid);
  }
});

// ==================================================================
// AB. 数据备份
// ==================================================================
test('AB. 数据备份', '创建备份生成数据库快照与配置，列表/下载/删除均可用', async () => {
  const before = (await call('/api/backup/list')).json();
  assert.equal(before.success, true);

  const r = await call('/api/backup', {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ include_uploads: false })
  });
  assert.equal(r.json().success, true, r.text);
  const manifest = r.json().data;
  assert.match(manifest.name, /^backup-\d{8}-\d{6}$/);
  assert.equal(manifest.include_uploads, false);
  assert.ok(manifest.size_bytes > 0);
  const bdir = path.join(tmpRoot, 'backups', manifest.name);
  assert.ok(fs.existsSync(path.join(bdir, 'requirements.db')), '应生成数据库快照');
  assert.ok(fs.existsSync(path.join(bdir, 'config.json')), '应备份配置文件');
  assert.ok(fs.existsSync(path.join(bdir, 'manifest.json')));

  const list = (await call('/api/backup/list')).json();
  assert.ok(list.data.some(b => b.name === manifest.name));

  const dl = await call('/api/backup/' + encodeURIComponent(manifest.name) + '/download');
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-type') || '', /application\/zip/);
  assert.ok(dl.text.length > 0);

  const del = await call('/api/backup/' + encodeURIComponent(manifest.name), { method: 'DELETE' });
  assert.equal(del.json().success, true);
  assert.equal(fs.existsSync(bdir), false);
  const after = (await call('/api/backup/list')).json();
  assert.ok(!after.data.some(b => b.name === manifest.name));
});

test('AB. 数据备份', '拒绝非法备份名称', async () => {
  const r = await call('/api/backup/..%5Cevil/download');
  assert.equal(r.status, 400);
  const d = await call('/api/backup/not-a-backup', { method: 'DELETE' });
  assert.equal(d.status, 400);
});

// ==================================================================
// AC. 数据库索引
// ==================================================================
test('AC. 数据库索引', '高频筛选与关联字段索引已建立且初始化幂等', () => {
  const expected = [
    'idx_ro_department', 'idx_ro_propose_date', 'idx_rp_order_id', 'idx_rp_version',
    'idx_ff_order_id', 'idx_cs_order_id', 'idx_cs_point_id', 'idx_cs_meeting_id',
    'idx_cs_version', 'idx_cs_project_name', 'idx_cm_meeting_name',
    'idx_sd_version', 'idx_sd_matched_department', 'idx_sdp_point_id'
  ];
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'").all().map(r => r.name);
  for (const name of expected) assert.ok(names.includes(name), '缺少索引：' + name);
  assert.doesNotThrow(() => require('../server/schema.js').initDatabase(db), '重复初始化应幂等');
});

// ==================================================================
// AD. 口令哈希与登录限流
// ==================================================================
test('AD. 口令安全', '口令以加盐哈希存储，明文不再落盘', () => {
  const snapshot = cfgModule.snapshot();
  try {
    cfgModule.setAuthPassword('hash-test-pass');
    const raw = fs.readFileSync(path.join(tmpRoot, 'config.json'), 'utf8');
    assert.ok(!raw.includes('hash-test-pass'), '配置文件不应出现明文口令');
    assert.match(raw, /scrypt\$/);
    assert.equal(cfgModule.verifyPassword('hash-test-pass', cfgModule.getAuthPassword()), true);
    assert.equal(cfgModule.verifyPassword('wrong-pass', cfgModule.getAuthPassword()), false);
  } finally { cfgModule.restore(snapshot); }
});

test('AD. 口令安全', '旧明文口令登录成功后透明升级为哈希', async () => {
  const snapshot = cfgModule.snapshot();
  const authRoutes = require('../server/routes/auth-routes');
  authRoutes.resetLoginAttempts();
  try {
    snapshot.auth = { password: PASSWORD };
    cfgModule.restore(snapshot);
    const r = await call('/api/auth/login', {
      auth: null, method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ username: 'admin', password: PASSWORD })
    });
    assert.equal(r.json().success, true);
    const raw = fs.readFileSync(path.join(tmpRoot, 'config.json'), 'utf8');
    assert.ok(!raw.includes(PASSWORD), '登录后应升级为哈希');
    assert.match(raw, /scrypt\$/);
  } finally {
    cfgModule.restore(snapshot);
    authRoutes.resetLoginAttempts();
  }
});

test('AD. 口令安全', '连续失败 5 次后锁定，重置后可正常登录', async () => {
  const authRoutes = require('../server/routes/auth-routes');
  authRoutes.resetLoginAttempts();
  const login = (password) => call('/api/auth/login', {
    auth: null, method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ username: 'admin', password })
  });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await login('wrong')).status, 401);
    assert.equal((await login(PASSWORD)).status, 429, '锁定后即使口令正确也应拒绝');
  } finally { authRoutes.resetLoginAttempts(); }
  assert.equal((await login(PASSWORD)).status, 200, '重置后应恢复登录');
});

// ==================================================================
// AE. 搜索与目录遍历
// ==================================================================
test('AE. 搜索与遍历', '全局搜索限制 50 条并携带需求点', async () => {
  const KEY = '全局搜索压测关键字XYZ';
  const ins = db.prepare('INSERT INTO requirement_orders (order_number,name) VALUES (?,?)');
  db.transaction(() => {
    for (let i = 0; i < 55; i++) ins.run('SRCH' + String(i).padStart(3, '0'), KEY + '-' + i);
  })();
  try {
    const r = (await call('/api/search?keyword=' + encodeURIComponent(KEY))).json();
    assert.equal(r.success, true);
    assert.equal(r.data.length, 50, '搜索结果应限制为 50 条');
    assert.equal(r.total, 55, '应返回全量匹配数');
    assert.equal(r.truncated, true, '结果被截断时应给出标记');
    assert.ok(r.data.every(o => Array.isArray(o.matchedPoints)), '每条结果都应带需求点数组');
  } finally {
    db.prepare("DELETE FROM requirement_orders WHERE order_number LIKE 'SRCH%'").run();
  }
});

test('AE. 搜索与遍历', 'walkDir 跳过符号链接且不因单文件异常中断', () => {
  const { walkDir } = require('../server/utils.js');
  const root = path.join(tmpRoot, 'walk-test');
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(root, 'a.txt'), 'a');
  fs.writeFileSync(path.join(sub, 'b.txt'), 'b');
  try { fs.symlinkSync(root, path.join(root, 'loop')); } catch (e) {}
  const files = walkDir(root);
  assert.equal(files.length, 2, '应只返回两个真实文件，符号链接环不应导致递归');
  assert.ok(files.some(f => f.endsWith('a.txt')) && files.some(f => f.endsWith('b.txt')));
  assert.deepEqual(walkDir(path.join(root, 'not-exist')), [], '不存在的目录应返回空数组');
});

// ==================================================================
// T. 工作台账
// ==================================================================
async function createLedger(category, workName, extra = {}) {
  const r = await call('/api/ledgers', {
    method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({
      category,
      entry_date: extra.entry_date || '2026-11-01',
      work_name: workName,
      issuing_department: extra.issuing_department || '交易中心',
      work_content: extra.work_content || '检查内容',
      involved_people: extra.involved_people || '张三',
      completion_date: extra.completion_date || '',
      related_materials: extra.related_materials || '',
      remarks: extra.remarks || ''
    })
  });
  assert.equal(r.json().success, true, '创建台账应成功: ' + r.text);
  return r.json().data.id;
}

test('T. 工作台账', '两类台账按 category 隔离，互不串数据', async () => {
  await createLedger('discipline', '纪检检查A');
  await createLedger('discipline', '纪检检查B');
  await createLedger('bm', '保密检查A');
  const j = (await call('/api/ledgers?category=discipline')).json();
  const b = (await call('/api/ledgers?category=bm')).json();
  assert.equal(j.total, 2);
  assert.equal(b.total, 1);
  assert.ok(j.data.every(x => x.category === 'discipline'));
  assert.ok(b.data.every(x => x.category === 'bm'));
  assert.ok(j.data.some(x => x.work_name === '纪检检查A'));
  assert.ok(!j.data.some(x => x.work_name === '保密检查A'));
});

test('T. 工作台账', '关键词 / 下发部门 / 录入日期区间筛选生效', async () => {
  await createLedger('discipline', '专项督查X', {
    issuing_department: '清算部', entry_date: '2026-10-05', involved_people: '李四'
  });
  const kw = (await call('/api/ledgers?category=discipline&keyword=' + encodeURIComponent('专项督查X'))).json();
  assert.equal(kw.total, 1);
  assert.equal(kw.data[0].involved_people, '李四');

  const dept = (await call('/api/ledgers?category=discipline&department=' + encodeURIComponent('清算部'))).json();
  assert.equal(dept.total, 1);
  assert.equal(dept.data[0].work_name, '专项督查X');

  const range = (await call('/api/ledgers?category=discipline&date_from=2026-10-01&date_to=2026-10-31')).json();
  assert.equal(range.total, 1);
  assert.equal(range.data[0].work_name, '专项督查X');

  const noMatch = (await call('/api/ledgers?category=discipline&date_from=2026-01-01&date_to=2026-01-31')).json();
  assert.equal(noMatch.total, 0);
});

test('T. 工作台账', '排序按字段升降序生效，非法 sort 回退默认', async () => {
  for (const name of ['排序丙', '排序甲', '排序乙']) {
    await createLedger('bm', name);
  }
  const asc = (await call('/api/ledgers?category=bm&sort=work_name&order=asc&pageSize=100')).json();
  const desc = (await call('/api/ledgers?category=bm&sort=work_name&order=desc&pageSize=100')).json();
  const names = asc.data.map(x => x.work_name);
  assert.deepEqual(names, [...names].sort(), '升序应按字段值排列');
  assert.deepEqual(desc.data.map(x => x.work_name), [...names].reverse(), '降序应为升序的逆序');

  const bad = (await call('/api/ledgers?category=bm&sort=' + encodeURIComponent('id; DROP TABLE work_ledgers'))).json();
  assert.equal(bad.success, true, '非法排序字段不应报错');
  assert.ok(db.prepare('SELECT COUNT(*) c FROM work_ledgers').get().c > 0, '表不应被注入破坏');
});

test('T. 工作台账', '分页 total / totalPages / 每页条数正确', async () => {
  for (let i = 1; i <= 5; i++) await createLedger('discipline', '分页记录' + i);
  const p1 = (await call('/api/ledgers?category=discipline&page=1&pageSize=3')).json();
  const p2 = (await call('/api/ledgers?category=discipline&page=2&pageSize=3')).json();
  assert.equal(p1.pageSize, 3);
  assert.equal(p1.data.length, 3);
  assert.equal(p2.data.length, 3);
  assert.equal(p1.totalPages, Math.ceil(p1.total / 3));
  assert.equal(p1.page, 1);
  assert.equal(p2.page, 2);
  assert.ok(p1.total > 6, '应有足够数据覆盖多页');
  assert.equal(new Set([...p1.data, ...p2.data].map(x => x.id)).size, 6, '前两页不应出现重复记录');
});

test('T. 工作台账', '修改与删除后列表同步，编辑不改变类别', async () => {
  const id = await createLedger('bm', '待修改台账');
  const u = await call('/api/ledgers/' + id, {
    method: 'PUT', headers: jsonHeaders,
    body: JSON.stringify({
      entry_date: '2026-11-20', work_name: '已修改台账', issuing_department: '交割储运部',
      work_content: '新内容', involved_people: '王五', completion_date: '2026-11-21',
      related_materials: '材料X', remarks: '备注X'
    })
  });
  assert.equal(u.json().success, true);
  const d = (await call('/api/ledgers/' + id)).json().data;
  assert.equal(d.work_name, '已修改台账');
  assert.equal(d.category, 'bm', '编辑不应改变类别');
  assert.equal(d.entry_date, '2026-11-20');
  assert.equal(d.related_materials, '材料X');

  const del = await call('/api/ledgers/' + id, { method: 'DELETE' });
  assert.equal(del.json().success, true);
  assert.equal((await call('/api/ledgers/' + id)).status, 404);
});

test('T. 工作台账', '非法 category 与缺失必填字段返回 400', async () => {
  assert.equal((await call('/api/ledgers?category=hack')).status, 400);
  assert.equal((await call('/api/ledgers/export?category=hack')).status, 400);
  const r = await call('/api/ledgers', {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ category: 'bm' })
  });
  assert.equal(r.status, 400);
});

test('T. 工作台账', '导出路由注册在参数路由之前', () => {
  const routes = testApp._router.stack
    .filter(l => l.route && l.route.path && l.route.path.startsWith('/api/ledgers'))
    .map(l => l.route.path);
  const iExport = routes.indexOf('/api/ledgers/export');
  const iParam = routes.indexOf('/api/ledgers/:id');
  assert.ok(iExport >= 0 && iParam >= 0 && iExport < iParam, '导出路由必须注册在 :id 之前');
});

test('T. 工作台账', '导出返回 xlsx 附件且包含筛选结果', async () => {
  await createLedger('bm', '导出验证台账', {
    issuing_department: '会员部', work_content: '导出内容', related_materials: '附件名称A'
  });
  const r = await fetch(BASE + '/api/ledgers/export?category=bm&keyword=' + encodeURIComponent('导出验证台账'), {
    headers: { Authorization: AUTH }
  });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /spreadsheet|octet-stream/);
  assert.match(r.headers.get('content-disposition') || '', /^attachment/);
  const wb = xlsx.read(Buffer.from(await r.arrayBuffer()), { type: 'buffer' });
  const rows = xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  assert.equal(rows.length, 1, '按查询结果导出应只含匹配行，且忽略分页');
  assert.equal(rows[0]['工作名称'], '导出验证台账');
  assert.equal(rows[0]['下发部门'], '会员部');
  assert.equal(rows[0]['相关材料'], '附件名称A');
  assert.equal(rows[0]['类别'], 'BM');
});

test('T. 工作台账', '前端导航、页面与脚本已接入', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  const nav = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'navigation.js'), 'utf8');
  assert.ok(html.includes('data-page="ledgers"'), '缺少导航项');
  assert.ok(html.includes('id="page-ledgers"') && html.includes('id="ledger-modal"'), '缺少页面或弹窗');
  assert.ok(html.includes('/js/pages/ledgers.js'), '缺少脚本引用');
  assertAppExports(app, ['loadLedgers']);
  assert.ok(nav.includes("page === 'ledgers'"), 'navigate 未接入台账页');
});

// ==================================================================
// AF. 导航菜单配置
// ==================================================================
test('AF. 导航菜单配置', '默认显示六个模块，工作台账默认隐藏', async () => {
  await call('/api/nav-modules', {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ modules: [] })
  });
  const r = (await call('/api/nav-modules')).json();
  assert.equal(r.success, true);
  assert.deepEqual(r.data, ['dashboard', 'orders', 'meetings', 'files', 'specs', 'config']);
  assert.ok(!r.data.includes('ledgers'), '工作台账默认应隐藏');
  assert.ok(r.data.includes('config'), '参数配置应始终可见');
  assert.ok(r.data.includes('dashboard'), '数据概览首页应始终可见');
});

test('AF. 导航菜单配置', 'PUT 过滤未知模块、去重并强制保留参数配置', async () => {
  const r = await call('/api/nav-modules', {
    method: 'PUT', headers: jsonHeaders,
    body: JSON.stringify({ modules: ['ledgers', 'bogus', 'orders', 'orders'] })
  });
  const d = r.json();
  assert.equal(d.success, true);
  assert.deepEqual(d.data, ['dashboard', 'orders', 'ledgers', 'config']);
  const again = (await call('/api/nav-modules')).json();
  assert.deepEqual(again.data, d.data, '配置应持久化');
});

test('AF. 导航菜单配置', '空列表回退默认，非数组返回 400', async () => {
  const empty = await call('/api/nav-modules', {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ modules: [] })
  });
  assert.deepEqual(empty.json().data, ['dashboard', 'orders', 'meetings', 'files', 'specs', 'config']);
  const bad = await call('/api/nav-modules', {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ modules: 'orders' })
  });
  assert.equal(bad.status, 400);
});

test('AF. 导航菜单配置', '源表查询默认隐藏，可勾选后加入导航栏', async () => {
  const fallback = (await call('/api/nav-modules')).json();
  assert.ok(!fallback.data.includes('dbinspect'), '源表查询默认应隐藏');
  const r = await call('/api/nav-modules', {
    method: 'PUT', headers: jsonHeaders,
    body: JSON.stringify({ modules: ['orders', 'dbinspect'] })
  });
  assert.deepEqual(r.json().data, ['dashboard', 'orders', 'dbinspect', 'config']);
  // 恢复默认，避免影响后续用例
  await call('/api/nav-modules', {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ modules: [] })
  });
});

test('AF. 导航菜单配置', 'GET /api/config 包含 nav_modules 且不泄露 auth', async () => {
  const d = (await call('/api/config')).json();
  assert.ok(Array.isArray(d.data.nav_modules));
  assert.equal(d.data.auth, undefined);
});

test('AF. 导航菜单配置', '前端导航项、配置 UI 与显隐逻辑已接入', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  const nav = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'navigation.js'), 'utf8');
  const cfg = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'config.js'), 'utf8');
  for (const p of ['orders', 'meetings', 'files', 'specs', 'ledgers', 'dbinspect', 'config']) {
    assert.ok(html.includes(`data-page="${p}"`), `缺少导航项 ${p}`);
  }
  assert.ok(html.includes('id="page-dbinspect"'), '缺少源表查询独立页面');
  assert.ok(nav.includes("page === 'dbinspect'"), 'navigate 未接入源表查询页');
  assert.ok(cfg.includes("dbinspect: '🗃️ 源表查询（只读）'"), '配置项缺少源表查询标签');
  assert.ok(html.includes('id="config-body-nav"') && html.includes('id="nav-modules-list"'));
  assertAppExports(app, ['saveNavModules']);
  assert.ok(nav.includes('function applyNavVisibility') && nav.includes('isNavModuleVisible'));
  assert.ok(cfg.includes('async function loadNavModules') && cfg.includes('async function saveNavModules'));
});

// ==================================================================
// AG. 需求点复制与编辑
// ==================================================================
const pointPageSrc = () => fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'orders.js'), 'utf8');

test('AG. 需求点复制与编辑', '需求点详情逐点提供复制按钮且保留描述换行', () => {
  const vm = require('vm');
  const ctx = { esc: s => String(s == null ? '' : s), document: { getElementById: () => null } };
  vm.runInNewContext(pointPageSrc(), ctx);
  const html = ctx.renderPointItem({ id: 7, point_number: 'A01001', description: '第一行\n第二行', sub_batch: '' }, 3);
  assert.ok(html.includes('data-action="copyPointDesc" data-args=\'[7]\''), '应提供逐点复制按钮');
  assert.ok(html.includes('第一行<br>第二行'), '描述换行应正常展示');
  assert.ok(html.includes('data-action="editPoint" data-args=\'[7,3]\''), '原有编辑入口应保留');
});

test('AG. 需求点复制与编辑', 'copyPointDesc 复制当前需求点描述原文并按结果提示', async () => {
  const vm = require('vm');
  let copied = '', toast = null;
  const ctx = {
    esc: s => String(s == null ? '' : s),
    document: { getElementById: () => null },
    state: { currentOrder: { points: [{ id: 7, description: '第一条\n第二条' }] } },
    copyText: async t => { copied = t; return true; },
    showToast: (msg, type) => { toast = { msg, type }; }
  };
  vm.runInNewContext(pointPageSrc(), ctx);
  await ctx.copyPointDesc(7);
  assert.equal(copied, '第一条\n第二条', '应复制不含 HTML 的描述原文');
  assert.deepEqual(toast, { msg: '已复制该需求点内容', type: 'success' });
  await ctx.copyPointDesc(999);
  assert.equal(copied, '第一条\n第二条', '空内容不应触发复制');
  ctx.copyText = async () => false;
  await ctx.copyPointDesc(7);
  assert.equal(toast.type, 'error', '复制失败应提示错误');
});

test('AG. 需求点复制与编辑', '长文本自适应高度、字数统计与放大切换可用', () => {
  const vm = require('vm');
  const ta = { value: 'line\n'.repeat(30), style: {}, focus() { this.focused = true; }, addEventListener() {} };
  const counter = { textContent: '' };
  const btn = { textContent: '', title: '' };
  const classes = new Set();
  const modal = { classList: {
    toggle(c) { if (classes.has(c)) { classes.delete(c); return false; } classes.add(c); return true; },
    remove(c) { classes.delete(c); },
    contains(c) { return classes.has(c); }
  } };
  const ctx = {
    esc: s => String(s == null ? '' : s),
    document: {
      getElementById: id => id === 'point-description' ? ta : (id === 'point-desc-count' ? counter : (id === 'point-expand-btn' ? btn : null)),
      querySelector: () => modal
    }
  };
  vm.runInNewContext(pointPageSrc(), ctx);
  ctx.fitPointEditor(ta.value);
  assert.equal(ta.style.height, '520px', '多行内容应自动增高且有上限');
  assert.match(counter.textContent, /31 行/, '应显示行数');
  ctx.togglePointEditorExpand();
  assert.ok(classes.has('point-editor-expanded'));
  assert.equal(btn.textContent, '⤡ 还原窗口');
  assert.ok(ta.focused, '放大后应聚焦编辑框');
  ctx.togglePointEditorExpand();
  assert.ok(!classes.has('point-editor-expanded'));
  assert.equal(btn.textContent, '⤢ 放大编辑');
});

test('AG. 需求点复制与编辑', '编辑弹窗、全局函数与放大样式已接入', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  const modal = html.slice(html.indexOf('id="point-modal"'), html.indexOf('<!-- Quick Schedule Modal -->'));
  assert.ok(modal.includes('class="modal modal-point"'), '编辑弹窗应使用专属宽版样式');
  assert.ok(modal.includes('id="point-expand-btn"'));
  assert.ok(modal.includes('id="point-desc-count"'));
  for (const fn of ['copyPointDesc', 'togglePointEditorExpand', 'updatePointDescCount']) {
    assertAppExports(app, [fn]);
  }
  assert.ok(parseCss(css).has('.modal-point.point-editor-expanded'), '缺少放大编辑样式');
});

test('AG. 需求点复制与编辑', 'copyText 在局域网 http 非安全上下文回退 execCommand', async () => {
  const vm = require('vm');
  let copied = null;
  const ta = { style: {}, focus() {}, select() {}, remove() {}, setAttribute() {}, set value(v) { copied = v; } };
  const ctx = {
    window: { isSecureContext: false, fetch: () => Promise.resolve() },
    navigator: {}, location: { pathname: '/' }, console,
    document: {
      activeElement: null, createElement: () => ta, body: { appendChild() {} },
      execCommand: () => true, querySelectorAll: () => [], getElementById: () => null
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'api.js'), 'utf8'), ctx);
  assert.equal(await ctx.copyText('hello'), true);
  assert.equal(copied, 'hello');
});

// ==================================================================
// AH. 兜底会议（无会议排期）
// ==================================================================
async function getFallbackMeeting() {
  const all = (await call('/api/meetings?include_fallback=1')).json().data;
  return all.find(m => m.meeting_name === '-');
}

test('AH. 兜底会议', '启动自动创建兜底会议，管理列表默认隐藏', async () => {
  const fb = await getFallbackMeeting();
  assert.ok(fb, '应自动创建名称为 - 的兜底会议');
  assert.equal(fb.is_fallback, 1);
  assert.equal(fb.meeting_date, '1900-01-01');
  const list = (await call('/api/meetings')).json().data;
  assert.ok(!list.some(m => m.id === fb.id), '兜底会议不应出现在管理列表');
});

test('AH. 兜底会议', '兜底会议不可新建、改名或删除', async () => {
  const fb = await getFallbackMeeting();
  const create = await call('/api/meetings', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ meeting_name: '-', meeting_date: '2026-01-01' }) });
  assert.equal(create.status, 400);
  const edit = await call('/api/meetings/' + fb.id, { method: 'PUT', headers: jsonHeaders,
    body: JSON.stringify({ meeting_name: '-', meeting_date: '2026-01-01', notes: '修改尝试' }) });
  assert.equal(edit.status, 400);
  const del = await call('/api/meetings/' + fb.id, { method: 'DELETE' });
  assert.equal(del.status, 400);
  assert.ok(await getFallbackMeeting(), '兜底会议应仍然存在');
});

test('AH. 兜底会议', '需求点可排入兜底会议且筛选 "-" 精确命中', async () => {
  const fb = await getFallbackMeeting();
  const o = await call('/api/orders', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ order_number: 'F01', name: '无会议排期需求', department: '交易中心' }) });
  assert.equal(o.json().success, true);
  const oid = o.json().data.id;
  const p = await call('/api/orders/' + oid + '/points', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ description: '未开会直接排期' }) });
  const pid = p.json().data.id;
  const s = await call('/api/meetings/' + fb.id + '/schedules', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ order_id: oid, point_id: pid, system: '交易系统', version: 'v1' }) });
  assert.equal(s.json().success, true);

  const f = (await call('/api/schedules/filter?meeting_name=-')).json();
  assert.ok(f.data.some(x => x.point_id === pid), '兜底排期应被检出');
  assert.ok(f.data.every(x => x.meeting_name === '-'), '筛选 "-" 不应命中含连字符的其它会议');
  const ol = (await call('/api/orders?meeting_name=-')).json();
  assert.ok(ol.items.some(x => x.id === oid), '需求单列表按 "-" 筛选应命中');
  assert.equal((await call('/api/export/filtered?meeting_name=-')).status, 200, '导出按 "-" 筛选应可用');
});

test('AH. 兜底会议', '重复初始化不会生成重复兜底记录', () => {
  require('../server/schema.js').initDatabase(db);
  const rows = db.prepare("SELECT id FROM ccb_meetings WHERE meeting_name='-' OR is_fallback=1").all();
  assert.equal(rows.length, 1);
});

test('AH. 兜底会议', '前端下拉与展示已接入兜底会议', () => {
  const sch = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'schedules.js'), 'utf8');
  const ord = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'orders.js'), 'utf8');
  const comp = fs.readFileSync(path.join(ROOT, 'public', 'js', 'components.js'), 'utf8');
  const ren = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'renderers.js'), 'utf8');
  assert.ok((sch.match(/include_fallback=1/g) || []).length >= 3, '排期页 3 处下拉应含兜底会议');
  assert.ok(ord.includes('include_fallback=1'), '整批排期下拉应含兜底会议');
  assert.ok(comp.includes("name === '-' ? '-（未开会排期）'"), '缺少统一展示文案');
  assert.ok(ren.includes('formatMeetingLabel') && ord.includes('formatMeetingLabel'));
});

// ==================================================================
// AI. 需求单查询汇总行
// ==================================================================
test('AI. 需求单汇总行', 'API 按全部筛选结果返回汇总，翻页不改变汇总', async () => {
  const all = (await call('/api/orders?pageSize=1')).json();
  assert.ok(all.summary, '应返回 summary');
  for (const k of ['orders', 'points', 'scheduled', 'projects']) {
    assert.ok(typeof all.summary[k] === 'number', '缺少汇总字段：' + k);
  }
  assert.equal(all.summary.orders, all.total, '汇总单数应与筛选总数一致');
  const page2 = (await call('/api/orders?page=2&pageSize=1')).json();
  assert.deepEqual(page2.summary, all.summary, '翻页不应改变汇总');

  const dept = (await call('/api/orders?department=' + encodeURIComponent('清算部'))).json();
  assert.equal(dept.summary.orders, dept.total);
  assert.ok(dept.summary.points >= 2, '清算部应有需求点');
  const none = (await call('/api/orders?keyword=' + encodeURIComponent('ZZZ不存在ZZZ'))).json();
  assert.equal(none.total, 0);
  assert.equal(none.summary.orders, 0);
  assert.equal(none.summary.points, 0);
});

test('AI. 需求单汇总行', '汇总行已接入查询页面并展示各项指标', () => {
  const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'orders.js'), 'utf8');
  assert.ok(page.includes('id="orders-summary"'), '缺少汇总行容器');
  assert.ok(src.includes('renderOrdersSummary(r)'), 'loadOrders 应渲染汇总行');

  const vm = require('vm');
  let out = '';
  const el = { set innerHTML(v) { out = v; }, get innerHTML() { return out; } };
  const ctx = { document: { getElementById: id => id === 'orders-summary' ? el : null } };
  vm.runInNewContext(src, ctx);
  ctx.renderOrdersSummary({ total: 3, summary: { orders: 3, points: 9, scheduled: 6, projects: 2 } });
  assert.match(out, /汇总（全部筛选结果）/);
  assert.match(out, /需求单 <b>3<\/b> 张/);
  assert.match(out, /需求点 <b>9<\/b>/);
  assert.match(out, /已排期 <b>6<\/b>/);
  assert.match(out, />67%<\/span>/);
  assert.match(out, /已立项 <b>2<\/b>/);
});

// ==================================================================
// AJ. 新建上线版本去重
// ==================================================================
test('AJ. 版本新建去重', '格式归一后的重复版本被拦截并指向现有项', async () => {
  const label = '去重测试v1';
  const created = await call('/api/config', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ category: 'version', label }) });
  assert.equal(created.json().success, true);

  const dup = await call('/api/config', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ category: 'version', label: ' 去重测试V1 ' }) });
  assert.equal(dup.status, 400);
  assert.equal(dup.json().code, 'EXACT');
  assert.equal(dup.json().data.existing, label);

  const fullWidth = await call('/api/config', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ category: 'version', label: '去重测试Ｖ１' }) });
  assert.equal(fullWidth.json().code, 'EXACT', '全角数字/字母应归一后命中重复');
});

test('AJ. 版本新建去重', '旧别名命中返回 SIMILAR，force 可强制新建', async () => {
  const oldName = '别名测试版本甲', newName = '别名测试版本乙';
  await call('/api/config', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ category: 'version', label: oldName }) });
  const renamed = await call('/api/config/version/' + encodeURIComponent(oldName), {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: newName })
  });
  assert.equal(renamed.json().success, true);

  const similar = await call('/api/config', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ category: 'version', label: oldName }) });
  assert.equal(similar.status, 409);
  assert.equal(similar.json().code, 'SIMILAR');
  assert.equal(similar.json().data.existing, newName);

  const forced = await call('/api/config', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ category: 'version', label: oldName, force: true }) });
  assert.equal(forced.json().success, true, '用户坚持新建时应允许强制创建');
  assert.ok((await call('/api/config/version')).json().data.includes(oldName));
});

test('AJ. 版本新建去重', '排期弹窗提供新建版本入口，确认后使用现有版本', async () => {
  const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(page.includes('data-action="createVersionFor" data-args=\'[\"detail-schedule-version\"]\''), '单条排期缺少新建版本按钮');
  assert.ok(page.includes('data-action="createVersionFor" data-args=\'[\"edit-schedule-version\"]\''), '修改排期缺少新建版本按钮');

  const vm = require('vm');
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'schedules.js'), 'utf8');
  const run = async (reply, confirmResult) => {
    let toasts = [];
    const opts = [{ value: 'v1', textContent: 'v1' }];
    const sel = { value: 'v1', options: opts, appendChild(o) { opts.push(o); } };
    const calls = [];
    const ctx = {
      document: {
        getElementById: id => id === 'detail-schedule-version' ? sel : null,
        createElement: () => ({ value: '', textContent: '' })
      },
      prompt: () => ' V1 ',
      confirmDialog: async () => confirmResult,
      showToast: (m, t) => toasts.push([m, t]),
      apiRaw: async (url, init) => {
        const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
        calls.push(body);
        return reply(body);
      }
    };
    vm.runInNewContext(src, ctx);
    await ctx.createVersionFor('detail-schedule-version');
    return { sel, toasts, calls };
  };

  const exact = await run(b => b.force ? { success: true } : { success: false, code: 'EXACT', message: '重复', data: { existing: 'v1' } }, true);
  assert.equal(exact.sel.value, 'v1', '完全重复应选中现有版本');
  assert.ok(exact.toasts.some(t => t[0].includes('已存在')));
  assert.equal(exact.calls.length, 1, '完全重复不应发起强制创建');

  const similar = await run(b => b.force ? { success: true } : { success: false, code: 'SIMILAR', message: '相近', data: { existing: 'v1' } }, true);
  assert.equal(similar.sel.value, 'v1', '确认后应使用现有版本');
  assert.ok(similar.toasts.some(t => t[0].includes('已使用现有版本')));

  const forced = await run(b => b.force ? { success: true } : { success: false, code: 'SIMILAR', message: '相近', data: { existing: 'v1' } }, false);
  assert.equal(forced.calls.length, 2, '取消后应强制新建');
  assert.equal(forced.sel.value, 'V1');
  assert.equal(forced.sel.options.length, 2, '新版本应加入下拉框');
});

// ==================================================================
// AK. 全局搜索 P0 修复
// ==================================================================
const SEARCH_P0_KEY = '搜索P0唯一词ABCDE';

test('AK. 全局搜索P0', '仅回传命中需求点，并给出总条数与截断标记', async () => {
  const o = await call('/api/orders', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ order_number: 'P01', name: '搜索P0测试单' }) });
  assert.equal(o.json().success, true);
  const oid = o.json().data.id;
  const p1 = await call('/api/orders/' + oid + '/points', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ description: SEARCH_P0_KEY + ' 命中点' }) });
  await call('/api/orders/' + oid + '/points', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ description: '无关的另一个需求点' }) });

  const r = (await call('/api/search?keyword=' + encodeURIComponent(SEARCH_P0_KEY))).json();
  const hit = r.data.find(x => x.id === oid);
  assert.ok(hit, '应命中该需求单');
  assert.equal(hit.pointCount, 2, '应保留该单需求点总数');
  assert.equal(hit.matchedPoints.length, 1, '只应回传命中的需求点');
  assert.equal(hit.matchedPoints[0].id, p1.json().data.id);
  assert.equal(r.total, 1);
  assert.equal(r.truncated, false, '未截断时不应给出截断标记');
});

test('AK. 全局搜索P0', '需求单查询与导出按相同关键词范围筛选', async () => {
  const list = (await call('/api/orders?keyword=' + encodeURIComponent(SEARCH_P0_KEY))).json();
  assert.ok(list.items.some(o => o.order_number === 'P01'), '关键词应能命中需求点描述');
  assert.equal((await call('/api/export/filtered?keyword=' + encodeURIComponent(SEARCH_P0_KEY))).status, 200);
  const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const orders = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'orders.js'), 'utf8');
  assert.ok(page.includes('id="filter-keyword"'), '查询页应有关键词输入框');
  assert.ok(orders.includes('params.keyword = kw'), '查询参数应带上关键词');
});

test('AK. 全局搜索P0', '过期响应不会覆盖最新搜索结果', async () => {
  const vm = require('vm');
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'search.js'), 'utf8');
  let html = '';
  const results = {
    set innerHTML(v) { html = v; }, get innerHTML() { return html; },
    classList: { toggle() {} }, querySelectorAll: () => []
  };
  const input = { setAttribute() {}, value: '' };
  const resolvers = [];
  const ctx = {
    document: { addEventListener() {}, getElementById: id => id === 'global-search' ? input : (id === 'global-search-results' ? results : null) },
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    api: () => new Promise(res => resolvers.push(res)),
    esc: s => String(s == null ? '' : s),
    setTimeout, clearTimeout
  };
  vm.runInNewContext(src, ctx);
  const oldP = ctx.doGlobalSearch('旧词');
  const newP = ctx.doGlobalSearch('新词');
  assert.equal(resolvers.length, 2);
  const makeData = num => ({ success: true, data: [{ order_number: num, name: num, department: '', matchedPoints: [], pointCount: 0 }], total: 1, truncated: false });
  resolvers[1](makeData('NEW01'));
  await newP;
  resolvers[0](makeData('OLD01'));
  await oldP;
  assert.match(html, /NEW01/);
  assert.doesNotMatch(html, /OLD01/, '过期请求不应覆盖最新结果');
});

test('AK. 全局搜索P0', '键盘导航可用，截断时提供查看全部结果入口', async () => {
  const vm = require('vm');
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'search.js'), 'utf8');
  const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(page.includes('role="combobox"') && page.includes('aria-expanded="false"'), '搜索框应有 combobox ARIA');
  assert.ok(page.includes('role="listbox"'), '结果容器应有 listbox 角色');

  const makeItem = () => {
    const item = { active: false, clicked: false, attrs: {}, scrollIntoView() {} };
    item.classList = { toggle: (c, on) => { if (c === 'active') item.active = on; } };
    item.setAttribute = (k, v) => { item.attrs[k] = v; };
    item.click = () => { item.clicked = true; };
    return item;
  };
  const items = [makeItem(), makeItem()];
  let html = '', keyHandler = null, domReady = null, applied = false, nav = '', keywordValue = '';
  const results = {
    set innerHTML(v) { html = v; }, get innerHTML() { return html; },
    classList: { toggle() {} }, querySelectorAll: () => items
  };
  const input = { value: SEARCH_P0_KEY, setAttribute() {}, addEventListener: (ev, fn) => { if (ev === 'keydown') keyHandler = fn; } };
  const ctx = {
    document: {
      addEventListener: (ev, fn) => { if (ev === 'DOMContentLoaded') domReady = fn; },
      getElementById: id => {
        if (id === 'global-search') return input;
        if (id === 'global-search-results') return results;
        if (id === 'filter-keyword') return { set value(v) { keywordValue = v; }, get value() { return keywordValue; } };
        return null;
      }
    },
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    api: async () => ({ success: true, data: [{ order_number: 'P01', name: '搜索P0测试单', department: '', matchedPoints: [], pointCount: 2 }], total: 99, truncated: true }),
    esc: s => String(s == null ? '' : s),
    navigate: p => { nav = p; }, applyFilters: () => { applied = true; }, state: { orderPage: 5 },
    setTimeout, clearTimeout
  };
  vm.runInNewContext(src, ctx);
  domReady();
  await ctx.doGlobalSearch(SEARCH_P0_KEY);
  assert.match(html, /查看全部结果/);
  assert.match(html, /共 99 条/);

  keyHandler({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(items[0].active, true);
  assert.equal(items[0].attrs['aria-selected'], 'true');
  keyHandler({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(items[1].active, true);
  keyHandler({ key: 'Enter', preventDefault() {} });
  assert.equal(items[1].clicked, true, '回车应激活高亮项');

  ctx.viewAllSearchResults();
  assert.equal(nav, 'orders');
  assert.equal(keywordValue, SEARCH_P0_KEY, '应把关键词带入需求单查询');
  assert.equal(ctx.state.orderPage, 1);
  assert.equal(applied, true);
});

// ==================================================================
// AM. 首屏启动优化
// ==================================================================
test('AM. 首屏启动优化', '列表请求不等待导航配置，配置返回后再应用显隐', async () => {
  const vm = require('vm');
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'navigation.js'), 'utf8');
  let navResolve = null;
  const calls = [];
  const navItems = [
    { dataset: { page: 'orders' }, style: {} },
    { dataset: { page: 'ledgers' }, style: {} }
  ];
  const el = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, querySelectorAll: () => [], querySelector: () => null });
  const handlers = [];
  const ctx = {
    document: {
      addEventListener: (ev, fn) => { if (ev === 'DOMContentLoaded') handlers.push(fn); },
      querySelectorAll: sel => sel === '.nav-item[data-page]' ? navItems : [],
      querySelector: () => el(),
      getElementById: () => el()
    },
    location: { hash: '#orders' },
    window: { addEventListener() {} },
    state: { currentPage: 'orders', orderPage: 1 },
    api: url => {
      calls.push(url);
      if (url.indexOf('nav-modules') !== -1) return new Promise(res => { navResolve = res; });
      return Promise.resolve({ success: true, data: [] });
    },
    initPreferences: () => calls.push('initPreferences'),
    loadDropdowns: () => calls.push('loadDropdowns'),
    loadOrders: () => calls.push('loadOrders'),
    showToast: () => {},
    setTimeout
  };
  vm.runInNewContext(src, ctx);
  handlers[0]();
  assert.ok(calls.includes('loadOrders'), '首屏应立即触发列表加载');
  assert.ok(navResolve, '导航配置请求应已并行发出');
  assert.equal(navItems[0].style.display, undefined, '配置未到达前不应改动导航显隐');

  navResolve({ success: true, data: ['orders', 'config'] });
  await new Promise(r => setImmediate(r));
  assert.equal(navItems[0].style.display, '', '配置到达后可见模块应显示');
  assert.equal(navItems[1].style.display, 'none', '配置到达后隐藏模块应隐藏');
});

test('AM. 首屏启动优化', '静态资源启用长缓存与 ETag，版本号仍承担缓存失效', () => {
  const server = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.match(server, /express\.static\([^\n]*maxAge:\s*'1h'/);
  assert.match(server, /etag:\s*true/);
  assert.doesNotMatch(server, /etag:\s*false/);
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok((html.match(/\?v=\d+\.\d+\.\d+/g) || []).length >= 15, '静态资源应保留版本号缓存参数');
});

// ==================================================================
// AN. 只读源表查询
// ==================================================================
test('AN. 只读源表查询', '表结构接口列出 9 张白名单表，未登录返回 401', async () => {
  assert.equal((await call('/api/db/tables', { auth: null })).status, 401);
  const d = (await call('/api/db/tables')).json();
  assert.equal(d.success, true);
  assert.equal(d.data.length, 9);
  const orders = d.data.find(t => t.name === 'requirement_orders');
  assert.equal(orders.label, '需求单');
  assert.ok(orders.columns.some(c => c.name === 'order_number' && c.label === '需求单编号'));
  assert.ok(!d.data.some(t => t.name === 'auth'), '配置文件中的口令不在数据库白名单内');
});

test('AN. 只读源表查询', '未知表与注入式表名一律返回 400', async () => {
  for (const table of ['no_such_table', 'requirement_orders; DROP TABLE requirement_orders']) {
    const r = await call('/api/db/query?table=' + encodeURIComponent(table));
    assert.equal(r.status, 400, '非法表名应被拒绝: ' + table);
    assert.equal(r.json().success, false);
  }
  const d = (await call('/api/db/query?table=requirement_orders&page_size=1')).json();
  assert.equal(d.success, true, '业务表仍可正常查询');
});

test('AN. 只读源表查询', '分页正确且每页条数上限夹取为 200', async () => {
  const d = (await call('/api/db/query?table=requirement_orders&page=1&page_size=999')).json();
  assert.equal(d.data.pageSize, 200);
  assert.ok(d.data.total >= 1);
  assert.equal(d.data.totalPages, Math.ceil(d.data.total / 200));
  const p2 = (await call('/api/db/query?table=requirement_orders&page=2&page_size=200')).json();
  assert.equal(p2.data.page, 2);
  if (d.data.total > 200) assert.ok(p2.data.items.length > 0);
});

test('AN. 只读源表查询', '关键词参数化绑定，注入串按字面值匹配', async () => {
  const injection = "' OR 1=1 --";
  const d = (await call('/api/db/query?table=requirement_orders&keyword=' + encodeURIComponent(injection))).json();
  assert.equal(d.data.total, 0, '注入串不应命中全部记录');
  const hit = (await call('/api/db/query?table=requirement_orders&keyword=T01')).json();
  assert.ok(hit.data.items.some(r => r.order_number === 'T01'), '正常关键词应命中测试需求单');
});

test('AN. 只读源表查询', '检视连接为只读，拒绝任何写入', () => {
  const { openReadonlyDatabase } = require('../server/database.js');
  const ro = openReadonlyDatabase();
  assert.ok(ro, '测试库文件应存在');
  assert.throws(() => ro.prepare("INSERT INTO upgrade_logs (version,title) VALUES ('x','y')").run(), /readonly/i);
  ro.close();
});

test('AN. 只读源表查询', '导出返回 xlsx 附件，表头为中文且只含筛选结果', async () => {
  const r = await fetch(BASE + '/api/db/export?table=requirement_orders&keyword=' + encodeURIComponent('T01'), {
    headers: { Authorization: AUTH }
  });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /spreadsheet|octet-stream/);
  assert.match(r.headers.get('content-disposition') || '', /^attachment/);
  const wb = xlsx.read(Buffer.from(await r.arrayBuffer()), { type: 'buffer' });
  const rows = xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  assert.ok(rows.length >= 1 && rows.length <= 2000);
  assert.ok(rows.every(row => String(row['需求单编号'] || '').includes('T01')));
});

test('AN. 只读源表查询', '前端已接入只读查询区块且不提供 SQL 输入框', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'config.js'), 'utf8');
  assert.match(html, /id="config-body-db-inspect"/);
  assert.match(html, /id="page-dbinspect"/);
  assert.match(html, /id="db-inspect-table"/);
  const pageHtml = html.slice(html.indexOf('id="page-dbinspect"'), html.indexOf('<!-- Upgrade Logs: removed -->'));
  assert.doesNotMatch(pageHtml, /config-group-header/, '源表查询页面不应再有顶层折叠');
  assert.match(pageHtml, /class="db-inspect-panel" id="config-body-db-inspect"/, '内容应直接常显');
  assert.match(pageHtml, /id="db-inspect-count"/, '表数量提示应保留');
  assert.match(js, /function dbInspectQuery\(/);
  assert.match(js, /loadDbInspectTables\(\)/);
  assert.doesNotMatch(html, /id="db-inspect-sql"/, '不应提供 SQL 输入框');
});

// ==================================================================
// AO. 错误日志
// ==================================================================
test('AO. 错误日志', 'logApiError 输出方法/路径/错误摘要，不泄露查询串与敏感信息', () => {
  const { logApiError } = require('../server/utils.js');
  const orig = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));
  try {
    logApiError(
      { method: 'POST', originalUrl: '/api/backup?token=secret&password=demo' },
      new Error('磁盘已满'), '备份失败'
    );
  } finally { console.error = orig; }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /POST \/api\/backup 备份失败: 磁盘已满/);
  assert.doesNotMatch(lines[0], /token|secret|password|demo/, '不得输出查询串或凭据');
});

test('AO. 错误日志', 'logApiError 在无请求对象与无错误对象时仍可用', () => {
  const { logApiError } = require('../server/utils.js');
  const orig = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));
  try { logApiError(null, null, '测试'); } finally { console.error = orig; }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /API  测试: 未知错误/);
});

test('AO. 错误日志', '所有 500 响应分支均带有错误日志调用', () => {
  const dir = path.join(ROOT, 'server', 'routes');
  for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.js'))) {
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!line.includes('status(500)')) return;
      const window = lines.slice(Math.max(0, i - 8), i).join('\n');
      assert.ok(/logApiError\(|console\.error\(/.test(window), `${f}:${i + 1} 的 500 分支缺少错误日志`);
    });
  }
});

// ==================================================================
// AP. 启动脚本与图标
// ==================================================================
test('AP. 启动脚本与图标', 'start.bat 的所有失败路径都保留窗口并显示错误', () => {
  const bat = fs.readFileSync(path.join(ROOT, 'start.bat'), 'utf8');
  assert.match(bat, /where node/, '应预检 Node.js');
  assert.match(bat, /if not exist "server\\index\.js"/, '应预检入口文件');
  assert.match(bat, /:show_error/, '应有统一错误展示子程序');
  assert.match(bat, /:fail/, '应有统一失败出口');
  assert.match(bat, /set "EXITCODE=!ERRORLEVEL!"/, '应捕获 node 退出码');
  assert.match(bat, /node server\\index\.js/, '应以安装目录内的入口启动');
  const pauses = (bat.match(/^pause$/gm) || []).length;
  assert.ok(pauses >= 2, '正常退出与失败退出都应 pause，避免窗口一闪而过');
});

test('AP. 启动脚本与图标', 'app.ico 是包含多种尺寸的有效图标文件', () => {
  const ico = fs.readFileSync(path.join(ROOT, 'app.ico'));
  assert.equal(ico.readUInt16LE(0), 0, 'ICO 保留字段应为 0');
  assert.equal(ico.readUInt16LE(2), 1, 'ICO 类型应为 1');
  assert.ok(ico.readUInt16LE(4) >= 4, '应至少包含 4 种尺寸');
});

test('AP. 启动脚本与图标', '快捷方式脚本使用 cmd /K 保持窗口并绑定图标', () => {
  const ps = fs.readFileSync(path.join(ROOT, 'scripts', 'create-shortcut.ps1'), 'utf8');
  assert.match(ps, /WScript\.Shell/);
  assert.match(ps, /cmd\.exe/);
  assert.ok(ps.indexOf('/K ""') !== -1, '必须用 cmd /K，窗口才不会自动关闭');
  assert.match(ps, /IconLocation/);
  assert.match(ps, /app\.ico/);
});

// ==================================================================
// AQ. 升级脚本目录守卫
// ==================================================================
test('AQ. 升级脚本目录守卫', 'upgrade.bat 拒绝在升级包目录自复制，且部署后校验结果', () => {
  const batPath = path.join(ROOT, 'Release', 'upgrade-v2.5.0', 'upgrade.bat');
  if (!fs.existsSync(batPath)) return;  // 发布包可能不在源码工作区
  const bat = fs.readFileSync(batPath, 'utf8');
  assert.match(bat, /if not exist "%D%\\public\\js\\app\.js" goto :not_install/, '必须校验真实安装目录');
  assert.doesNotMatch(bat, /if not exist "%D%\\data\\config\.json"/, '不得强制要求 data\\config.json（自定义 data_dir 会移走它）');
  assert.match(bat, /:not_install/, '错误目录应有独立失败出口');
  assert.match(bat, /if not exist "%D%\\server\\routes\\db-inspect\.js" goto :deploy_failed/, '部署后应校验新文件');
  assert.match(bat, /findstr \/C:"config-body-db-inspect"/, '应校验新 UI 已部署');
});

test('AQ. 升级脚本目录守卫', 'start.bat 与 upgrade.bat 为纯 ASCII + CRLF，避免 cmd 解析错位', () => {
  for (const rel of ['start.bat', path.join('Release', 'upgrade-v2.5.0', 'upgrade.bat')]) {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) continue;
    const b = fs.readFileSync(p);
    assert.ok(b.every(x => x < 128), rel + ' 含非 ASCII 字节，cmd 会把命令行截断（如 WORKSPACE -> ORKSPACE）');
    assert.equal(b.toString('binary').replace(/[^\r\n]/g, '').length,
      (b.toString('binary').match(/\r\n/g) || []).length * 2, rel + ' 必须使用 CRLF 换行');
  }
});

test('AQ. 升级脚本目录守卫', '升级手册包含看不到入口的排查说明', () => {
  const docPath = path.join(ROOT, 'Release', 'upgrade-v2.5.0', 'UPGRADE_v2.5.0.md');
  if (!fs.existsSync(docPath)) return;
  const doc = fs.readFileSync(docPath, 'utf8');
  assert.match(doc, /看不到入口/);
  assert.match(doc, /默认折叠/);
  assert.match(doc, /Ctrl\+F5/);
  assert.match(doc, /upgrade\.bat "C:\\path\\to\\app"/);
  assert.match(doc, /xcopy \/E \/Y/, '应提供整包复制的省事方案');
});

// ==================================================================
// AR. 自定义数据目录引导
// ==================================================================
test('AR. 自定义数据目录引导', '引导记录写入安装目录根且被启动流程使用', () => {
  const cfg = fs.readFileSync(path.join(ROOT, 'server', 'config.js'), 'utf8');
  assert.match(cfg, /data-location\.txt/);
  assert.match(cfg, /if \(name === 'data_dir'\) setBootstrapDataDir\(value\)/);
  const idx = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.match(idx, /config\.getBootstrapDataDir\(\)/);
  assert.match(idx, /config\.setBootstrapDataDir\(customDataDir\)/);
});

test('AR. 自定义数据目录引导', '默认 config 丢失时可从 data-location.txt 找回自定义目录与口令', () => {
  const config = require('../server/config.js');
  const origDir = path.dirname(config.getConfigPath());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reqmgr-bootstrap-'));
  const customDir = path.join(tmp, 'custom');
  fs.mkdirSync(customDir);
  fs.writeFileSync(path.join(customDir, 'config.json'), JSON.stringify({
    paths: { data_dir: customDir }, auth: { password: 'recovered-pass' }
  }), 'utf8');
  const pointer = path.join(tmp, 'data-location.txt');
  fs.writeFileSync(pointer, customDir, 'utf8');

  const oldEnv = process.env.REQMGR_BOOTSTRAP_FILE;
  process.env.REQMGR_BOOTSTRAP_FILE = pointer;
  try {
    assert.equal(config.getBootstrapDataDir(), customDir);
    const emptyDir = path.join(tmp, 'empty');
    fs.mkdirSync(emptyDir);
    config.setConfigDir(emptyDir);
    assert.equal(config.getPath('data_dir'), '', '默认配置里没有自定义路径');
    const recovered = config.getBootstrapDataDir();
    config.setConfigDir(recovered);
    assert.equal(config.getAuthPassword(), 'recovered-pass', '应找回自定义目录里的口令');
  } finally {
    config.setConfigDir(origDir);
    if (oldEnv === undefined) delete process.env.REQMGR_BOOTSTRAP_FILE;
    else process.env.REQMGR_BOOTSTRAP_FILE = oldEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------
// AS. 数据概览首页（用 2099 年隔离数据，避免与前面测试产生的业务数据相互干扰）
// ------------------------------------------------------------------
test('AS. 数据概览首页', '概览接口必须登录才能访问', async () => {
  const r = await call('/api/dashboard/overview', { auth: null });
  assert.equal(r.status, 401);
});

test('AS. 数据概览首页', '非法周期参数返回 400', async () => {
  const r = await call('/api/dashboard/overview?period=bad');
  assert.equal(r.status, 400);
  assert.equal(r.json().success, false);
});

test('AS. 数据概览首页', '空周期返回全 0 且补齐 12 个月', async () => {
  const r = await call('/api/dashboard/overview?period=year&year=2098');
  assert.equal(r.status, 200);
  const d = r.json().data;
  assert.equal(d.kpis.acceptedOrders, 0);
  assert.equal(d.kpis.scheduledOrders, 0);
  assert.equal(d.kpis.scheduleRate, 0);
  assert.equal(d.monthlyTrend.length, 12);
  assert.ok(d.monthlyTrend.every(x => x.accepted === 0 && x.scheduled === 0));
  assert.equal(d.meta.rangeStart, '2098-01-01');
  assert.equal(d.meta.rangeEnd, '2099-01-01');
});

test('AS. 数据概览首页', '年度统计：日期归一化、部门分布、排期与覆盖率', async () => {
  const o1 = db.prepare('INSERT INTO requirement_orders (order_number,name,department,propose_date,created_at) VALUES (?,?,?,?,?)')
    .run('ZZ9901', '概览测试A', '概览部门A', '2099-03-05', '2099-03-01 10:00:00').lastInsertRowid;
  const o2 = db.prepare('INSERT INTO requirement_orders (order_number,name,department,propose_date,created_at) VALUES (?,?,?,?,?)')
    .run('ZZ9902', '概览测试B', '概览部门B', '2099/7/9', '2099-07-01 10:00:00').lastInsertRowid;
  const o3 = db.prepare('INSERT INTO requirement_orders (order_number,name,department,propose_date,created_at) VALUES (?,?,?,?,?)')
    .run('ZZ9903', '概览测试C', '概览部门A', null, '2099-05-01 10:00:00').lastInsertRowid;
  const p1 = db.prepare('INSERT INTO requirement_points (order_id,point_number,description,system,version) VALUES (?,?,?,?,?)')
    .run(o1, 'ZZ9901-1', '测试需求点', '系统X,系统Y', '2099版本').lastInsertRowid;
  db.prepare('INSERT INTO requirement_points (order_id,point_number,description,system,version) VALUES (?,?,?,?,?)')
    .run(o2, 'ZZ9902-1', '测试需求点2', '系统X', '2099版本');
  const mid = db.prepare("INSERT INTO ccb_meetings (meeting_name,meeting_date) VALUES ('概览测试会议','2099-03-10')").run().lastInsertRowid;
  db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project) VALUES (?,?,?,?,?,?)')
    .run(mid, o1, p1, '系统X,系统Y', '2099版本', 1);
  db.prepare('INSERT INTO spec_documents (version,file_name,file_path) VALUES (?,?,?)')
    .run('2099版本', '2099需规.docx', '/tmp/overview-2099.docx');
  db.prepare('INSERT INTO spec_documents (version,file_name,file_path) VALUES (?,?,?)')
    .run('', '无版本需规.docx', '/tmp/overview-noversion.docx');

  const r = await call('/api/dashboard/overview?period=year&year=2099');
  assert.equal(r.status, 200);
  const d = r.json().data;
  const k = d.kpis;
  assert.equal(k.acceptedOrders, 3, '非补零日期与空日期回退 created_at 都应计入');
  assert.equal(k.scheduledOrders, 1);
  assert.ok(k.scheduledOrders <= k.acceptedOrders);
  assert.equal(k.scheduleRate, 33.3);
  assert.equal(k.points, 2);
  assert.equal(k.scheduledPoints, 1);
  assert.equal(k.projects, 1);
  assert.equal(k.meetings, 1, '兜底会议不应计入');
  const sum = arr => arr.reduce((s, x) => s + x.value, 0);
  assert.equal(sum(d.byDepartment.accepted), k.acceptedOrders);
  assert.equal(sum(d.byDepartment.scheduled), k.scheduledOrders);
  assert.equal(d.monthlyTrend.length, 12);
  assert.equal(d.monthlyTrend[2].accepted, 1, '2099-03-05');
  assert.equal(d.monthlyTrend[2].scheduled, 1);
  assert.equal(d.monthlyTrend[4].accepted, 1, '空日期回退到 2099-05');
  assert.equal(d.monthlyTrend[6].accepted, 1, '2099/7/9 归一化后应落在 7 月');
  assert.ok(d.topSystems.some(x => x.name === '系统X'), '逗号分隔的多系统应拆分统计');
  assert.ok(d.topSystems.some(x => x.name === '系统Y'));
  assert.ok(d.specDocsByVersion.some(x => x.version === '未标注'), '空版本需规归入未标注');
});

test('AS. 数据概览首页', '月度模式只返回一个趋势点，全部模式返回真实月份', async () => {
  const m = (await call('/api/dashboard/overview?period=month&year=2099&month=3')).json().data;
  assert.equal(m.monthlyTrend.length, 1);
  assert.equal(m.monthlyTrend[0].month, '2099-03');
  assert.equal(m.monthlyTrend[0].accepted, 1);
  assert.equal(m.meta.rangeStart, '2099-03-01');
  assert.equal(m.meta.rangeEnd, '2099-04-01');
  const a = (await call('/api/dashboard/overview?period=all')).json().data;
  assert.ok(a.monthlyTrend.length >= 1);
  assert.ok(a.monthlyTrend.every(x => /^\d{4}-\d{2}$/.test(x.month)));
});

test('AS. 数据概览首页', '默认页、导航项、资源版本与接口注册已接线', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /data-page="dashboard"/);
  const dashEl = parseHtmlById(html).get('page-dashboard');
  assert.equal(dashEl?.attrs.get('class'), 'page-content');
  assert.equal(dashEl?.attrs.get('style'), 'display:block');
  assert.match(html, /\/js\/pages\/dashboard\.js\?v=2\.8\.2/);
  assert.match(html, /我的工作平台 v2\.8\.2/);
  assert.ok(!/\?v=2\.5\.[01]/.test(html), '所有静态资源缓存参数应已更新');
  const nav = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'navigation.js'), 'utf8');
  assert.match(nav, /\|\| 'dashboard'/);
  assert.match(nav, /page === 'dashboard'\) loadDashboard\(\)/);
  assert.ok(fs.existsSync(path.join(ROOT, 'public', 'js', 'pages', 'dashboard.js')));
  const idx = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.match(idx, /require\('\.\/routes\/dashboard'\)\(app\)/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version, '2.8.2');
});

test('AS. 自定义统计范围', '闭区间概览：KPI、逐月桶与回显范围按日过滤', async () => {
  const r = await call('/api/dashboard/overview?period=custom&start=2099-03-01&end=2099-06-30');
  assert.equal(r.status, 200);
  const d = r.json().data;
  assert.equal(d.meta.period, 'custom');
  assert.equal(d.meta.rangeStart, '2099-03-01', '闭区间开始日应原样回显');
  assert.equal(d.meta.rangeEnd, '2099-06-30', '闭区间结束日应原样回显，而非排他结束日');
  // 2099 年隔离数据：3/5 受理并排期、5/1（空日期回退）受理、7/9 落在区间外
  assert.equal(d.kpis.acceptedOrders, 2);
  assert.equal(d.kpis.scheduledOrders, 1);
  assert.equal(d.kpis.points, 1);
  assert.equal(d.kpis.scheduledPoints, 1);
  assert.equal(d.monthlyTrend.length, 4);
  assert.deepEqual(d.monthlyTrend.map(x => x.month),
    ['2099-03', '2099-04', '2099-05', '2099-06']);
  assert.equal(d.monthlyTrend[0].accepted, 1);
  assert.equal(d.monthlyTrend[0].scheduled, 1);
  assert.equal(d.monthlyTrend[2].accepted, 1);
  assert.equal(d.monthlyTrend[3].accepted, 0);
});

test('AS. 自定义统计范围', '缺日期、非法日期、起止倒置与超长跨度一律 400', async () => {
  const bad = [
    'period=custom',
    'period=custom&start=2099-01-01',
    'period=custom&start=bad&end=2099-12-31',
    'period=custom&start=2026-02-30&end=2026-03-01',
    'period=custom&start=2099-12-31&end=2099-01-01',
    'period=custom&start=2000-01-01&end=2020-01-01'
  ];
  for (const q of bad) {
    assert.equal((await call('/api/dashboard/overview?' + q)).status, 400, q);
    assert.equal((await call('/api/dashboard/drilldown?dimension=status&value=unscheduled&' + q)).status, 400, q);
    assert.equal((await call('/api/dashboard/export?' + q)).status, 400, q);
  }
});

test('AS. 自定义统计范围', '下钻与导出沿用同一区间，导出文件名含起止日期', async () => {
  const q = 'period=custom&start=2099-03-01&end=2099-06-30';
  const d = await call('/api/dashboard/drilldown?dimension=dept_accepted&value=' +
    encodeURIComponent('概览部门A') + '&' + q);
  assert.equal(d.status, 200);
  assert.equal(d.json().data.total, 2, '区间内该部门应有 2 单（3/5 与 5/1）');

  const e = await fetch(BASE + '/api/dashboard/export?' + q, { headers: { Authorization: AUTH } });
  assert.equal(e.status, 200);
  const disp = e.headers.get('content-disposition') || '';
  assert.match(disp, /2099-03-01_2099-06-30/, '导出文件名应标明自定义区间');
  const wb = xlsx.read(Buffer.from(await e.arrayBuffer()), { type: 'buffer' });
  const ws = wb.Sheets['月度趋势'];
  const rows = xlsx.utils.sheet_to_json(ws, { header: 1, defval: '' });
  assert.equal(rows.length, 5, '月度趋势 sheet 应为表头 + 4 个月');
});

// ------------------------------------------------------------------
// AT. 概览下钻与导出（使用 2099 年独立部门/系统，避免与前面用例相互干扰）
// ------------------------------------------------------------------
test('AT. 概览下钻与导出', '下钻与导出接口均需登录', async () => {
  const d = await call('/api/dashboard/drilldown?dimension=status&value=unscheduled', { auth: null });
  const e = await call('/api/dashboard/export?period=year', { auth: null });
  assert.equal(d.status, 401);
  assert.equal(e.status, 401);
});

test('AT. 概览下钻与导出', '非法周期、未知维度与空值一律返回 400', async () => {
  assert.equal((await call('/api/dashboard/drilldown?dimension=status&value=unscheduled&period=bad')).status, 400);
  assert.equal((await call('/api/dashboard/drilldown?dimension=hack&value=x')).status, 400);
  assert.equal((await call('/api/dashboard/drilldown?dimension=status')).status, 400);
  assert.equal((await call('/api/dashboard/export?period=bad')).status, 400);
});

test('AT. 概览下钻与导出', '准备隔离数据并校验部门/月份维度与概览口径一致', async () => {
  const o1 = db.prepare('INSERT INTO requirement_orders (order_number,name,department,propose_date,status,created_at) VALUES (?,?,?,?,?,?)')
    .run('ZZ9951', '下钻测试一', '下钻部门A', '2099-02-05', 'approved', '2099-02-01 10:00:00').lastInsertRowid;
  db.prepare('INSERT INTO requirement_orders (order_number,name,department,propose_date,status,created_at) VALUES (?,?,?,?,?,?)')
    .run('ZZ9952', '下钻测试二', '下钻部门A', '2099-02-20', 'draft', '2099-02-01 10:00:00');
  db.prepare('INSERT INTO requirement_orders (order_number,name,department,propose_date,status,created_at) VALUES (?,?,?,?,?,?)')
    .run('ZZ9953', '下钻测试三', '下钻部门B', '2099/4/6', 'draft', '2099-04-01 10:00:00');
  const p1 = db.prepare('INSERT INTO requirement_points (order_id,point_number,description,system,version) VALUES (?,?,?,?,?)')
    .run(o1, 'ZZ9951-1', '下钻需求点', '测试系统X,测试系统Y', '2099下钻版本').lastInsertRowid;
  const mid = db.prepare("INSERT INTO ccb_meetings (meeting_name,meeting_date) VALUES ('下钻测试会议','2099-02-10')").run().lastInsertRowid;
  db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project) VALUES (?,?,?,?,?,?)')
    .run(mid, o1, p1, '测试系统X', '2099下钻版本', 1);
  db.prepare('INSERT INTO spec_documents (version,file_name,file_path) VALUES (?,?,?)')
    .run('2099下钻版本', '下钻需规.docx', '/tmp/drilldown-2099.docx');
  db.prepare('INSERT INTO spec_documents (version,file_name,file_path) VALUES (?,?,?)')
    .run('', '下钻无版本需规.docx', '/tmp/drilldown-noversion.docx');

  const q = async (dim, value, extra = '') => {
    const url = `/api/dashboard/drilldown?period=year&year=2099&dimension=${dim}&value=${encodeURIComponent(value)}${extra}`;
    const r = await call(url);
    assert.equal(r.status, 200, url + ' -> ' + r.text);
    return r.json().data;
  };
  const acc = await q('dept_accepted', '下钻部门A');
  assert.equal(acc.total, 2);
  assert.equal(acc.recordType, 'orders');
  assert.ok(acc.items.some(x => x.order_number === 'ZZ9951'));
  assert.ok(acc.items.some(x => x.status === '已立项'));
  const sch = await q('dept_scheduled', '下钻部门A');
  assert.equal(sch.total, 1);
  assert.equal(sch.items[0].order_number, 'ZZ9951');
  const month = await q('trend', '2099-02');
  assert.equal(month.total, 2);
  const monthSch = await q('trend_scheduled', '2099-02');
  assert.equal(monthSch.total, 1);
  for (let i = 1; i <= 11; i++) {
    db.prepare('INSERT INTO requirement_orders (order_number,name,department,propose_date,created_at) VALUES (?,?,?,?,?)')
      .run(`ZP99${String(i).padStart(2, '0')}`, '分页测试' + i, '下钻分页部门',
        `2099-06-${String(i).padStart(2, '0')}`, '2099-06-01 10:00:00');
  }
  const pg1 = await q('dept_accepted', '下钻分页部门', '&page=1&pageSize=10');
  assert.equal(pg1.total, 11);
  assert.equal(pg1.totalPages, 2);
  assert.equal(pg1.items.length, 10);
  assert.equal(pg1.pageSize, 10);
  const pg2 = await q('dept_accepted', '下钻分页部门', '&page=2&pageSize=10');
  assert.equal(pg2.items.length, 1);
  const pg3 = await q('dept_accepted', '下钻分页部门', '&page=1&pageSize=1');
  assert.equal(pg3.pageSize, 20, '非法每页条数应夹取为 20');
});

test('AT. 概览下钻与导出', '状态、系统（精确匹配）与需规版本维度过滤正确', async () => {
  const q = async (dim, value) => {
    const r = await call(`/api/dashboard/drilldown?period=year&year=2099&dimension=${dim}&value=${encodeURIComponent(value)}`);
    assert.equal(r.status, 200);
    return r.json().data;
  };
  const st = await q('status', 'approved');
  assert.equal(st.label, '已立项');
  assert.ok(st.items.some(x => x.order_number === 'ZZ9951'));
  const sys = await q('system', '测试系统X');
  assert.equal(sys.recordType, 'points');
  assert.equal(sys.total, 1, '多系统字段拆分后应精确命中一个系统');
  assert.equal(sys.items[0].order_number, 'ZZ9951');
  const noPartial = await q('system', '测试系统');
  assert.equal(noPartial.total, 0, '按系统名前缀不应命中「测试系统X」');
  const ver = await q('spec_version', '2099下钻版本');
  assert.equal(ver.recordType, 'spec_docs');
  assert.equal(ver.total, 1);
  assert.equal(ver.items[0].file_name, '下钻需规.docx');
  const emptyVer = await q('spec_version', '__EMPTY__');
  assert.ok(emptyVer.total >= 1, '空版本应归入未标注');
  assert.equal(emptyVer.label, '未标注');
});

test('AT. 概览下钻与导出', '两种 Excel 导出可下载且表头正确', async () => {
  const getXlsx = async (url) => {
    const r = await fetch(BASE + url, { headers: { Authorization: AUTH } });
    assert.match(r.headers.get('content-type') || '', /spreadsheet|octet-stream/);
    assert.match(r.headers.get('content-disposition') || '', /^attachment/);
    return xlsx.read(Buffer.from(await r.arrayBuffer()), { type: 'buffer' });
  };
  const overview = await getXlsx('/api/dashboard/export?period=year&year=2099');
  assert.deepEqual(overview.SheetNames, ['关键指标', '部门分布', '月度趋势', '版本分布', '系统Top', '状态分布']);
  const kpi = xlsx.utils.sheet_to_json(overview.Sheets['关键指标'], { header: 1 });
  assert.deepEqual(kpi[0], ['指标', '数值']);
  assert.ok(kpi.some(row => row[0] === '受理需求单'));
  const detail = await getXlsx('/api/dashboard/drilldown?period=year&year=2099&dimension=dept_accepted&value=' + encodeURIComponent('下钻部门A') + '&export=1');
  assert.deepEqual(detail.SheetNames, ['下钻明细']);
  const rows = xlsx.utils.sheet_to_json(detail.Sheets['下钻明细'], { header: 1 });
  assert.deepEqual(rows[0], ['需求单编号', '需求单名称', '提出部门', '提出日期', '状态']);
  assert.equal(rows.length, 3);
});

test('AT. 概览下钻与导出', '弹窗、导出按钮与全局函数已接线', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const drillEls = parseHtmlById(html);
  assert.equal(drillEls.get('drilldown-modal')?.attrs.get('class'), 'modal-overlay');
  assert.equal(drillEls.get('drilldown-table')?.tag, 'table');
  assert.match(html, /data-action="exportDashboard"/);
  assert.match(html, /data-action="exportDrilldown"/);
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'dashboard.js'), 'utf8');
  assert.match(js, /function bindDashboardDelegation/);
  assert.match(js, /function loadDrilldown/);
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assertAppExports(app, ['exportDashboard']);
  assertAppExports(app, ['gotoDrilldownPage']);
});

// ------------------------------------------------------------------
// AU. 派生工作流阶段（互斥分桶；部分排期与全部排期拆分，无需规归档）
// ------------------------------------------------------------------
test('AU. 工作流阶段', '分布含四个阶段，部分/全部排期拆分且会议纪要不算归档', async () => {
  const oPart = db.prepare('INSERT INTO requirement_orders (order_number,name,department,propose_date,created_at) VALUES (?,?,?,?,?)')
    .run('ZZ9961', '阶段测试部分排期', '阶段部门', '2099-08-05', '2099-08-01 10:00:00').lastInsertRowid;
  const pA = db.prepare('INSERT INTO requirement_points (order_id,point_number,description) VALUES (?,?,?)')
    .run(oPart, 'ZZ9961-1', '已排期点').lastInsertRowid;
  db.prepare('INSERT INTO requirement_points (order_id,point_number,description) VALUES (?,?,?)')
    .run(oPart, 'ZZ9961-2', '未排期点');
  const oNone = db.prepare('INSERT INTO requirement_orders (order_number,name,department,propose_date,created_at) VALUES (?,?,?,?,?)')
    .run('ZZ9962', '阶段测试未排期', '阶段部门', '2099-08-06', '2099-08-01 10:00:00').lastInsertRowid;
  const pC = db.prepare('INSERT INTO requirement_points (order_id,point_number,description) VALUES (?,?,?)')
    .run(oNone, 'ZZ9962-1', '未排期点').lastInsertRowid;
  const oArch = db.prepare('INSERT INTO requirement_orders (order_number,name,department,propose_date,created_at) VALUES (?,?,?,?,?)')
    .run('ZZ9963', '阶段测试已归档', '阶段部门', '2099-08-07', '2099-08-01 10:00:00').lastInsertRowid;
  const pD = db.prepare('INSERT INTO requirement_points (order_id,point_number,description) VALUES (?,?,?)')
    .run(oArch, 'ZZ9963-1', '已归档点').lastInsertRowid;
  const oAppr = db.prepare('INSERT INTO requirement_orders (order_number,name,department,propose_date,created_at) VALUES (?,?,?,?,?)')
    .run('ZZ9964', '阶段测试已立项', '阶段部门', '2099-08-08', '2099-08-01 10:00:00').lastInsertRowid;
  const pE = db.prepare('INSERT INTO requirement_points (order_id,point_number,description) VALUES (?,?,?)')
    .run(oAppr, 'ZZ9964-1', '已立项点').lastInsertRowid;
  const mid = db.prepare("INSERT INTO ccb_meetings (meeting_name,meeting_date) VALUES ('阶段测试会议','2099-08-10')").run().lastInsertRowid;
  db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project) VALUES (?,?,?,?,?,?)')
    .run(mid, oPart, pA, '阶段系统', '2099阶段版本', 0);
  db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project) VALUES (?,?,?,?,?,?)')
    .run(mid, oArch, pD, '阶段系统', '2099阶段版本', 0);
  db.prepare('INSERT INTO ccb_schedules (meeting_id,order_id,point_id,system,version,is_project) VALUES (?,?,?,?,?,?)')
    .run(mid, oAppr, pE, '阶段系统', '2099阶段版本', 1);
  const specId = db.prepare("INSERT INTO spec_documents (version,file_name,file_path,doc_type) VALUES (?,?,?,?)")
    .run('2099阶段版本', '阶段需规.docx', '/tmp/stage-spec.docx', 'spec_doc').lastInsertRowid;
  db.prepare('INSERT INTO spec_document_points (spec_id,point_id) VALUES (?,?)').run(specId, pD);
  const minutesId = db.prepare("INSERT INTO spec_documents (version,file_name,file_path,doc_type) VALUES (?,?,?,?)")
    .run('2099阶段版本', '阶段纪要.docx', '/tmp/stage-minutes.docx', 'meeting_minutes').lastInsertRowid;
  db.prepare('INSERT INTO spec_document_points (spec_id,point_id) VALUES (?,?)').run(minutesId, pC);

  const d = (await call('/api/dashboard/overview?period=year&year=2099')).json().data;
  assert.deepEqual(d.statusDistribution.map(x => x.name), ['未排期', '部分排期', '全部排期', '已立项']);
  assert.ok(!d.statusDistribution.some(x => /草稿|需规归档/.test(x.name)), '不再出现草稿或需规归档桶');
  const by = Object.fromEntries(d.statusDistribution.map(x => [x.code, x.value]));
  assert.ok(by.partial_scheduled >= 1, '部分排期单据应单独成桶');
  assert.ok(by.fully_scheduled >= 1, '全部需求点已排期的单据应单独成桶');
  assert.ok(by.unscheduled >= 1);
  assert.ok(by.approved >= 1);
  assert.equal(Object.values(by).reduce((s, x) => s + x, 0), d.kpis.acceptedOrders,
    '四个阶段互斥且加总等于受理需求单数');
});

test('AU. 工作流阶段', '阶段下钻按相同口径返回记录', async () => {
  const q = async code => {
    const r = await call(`/api/dashboard/drilldown?period=year&year=2099&dimension=status&value=${code}`);
    assert.equal(r.status, 200);
    return r.json().data;
  };
  const partial = await q('partial_scheduled');
  assert.equal(partial.label, '部分排期');
  assert.ok(partial.items.some(x => x.order_number === 'ZZ9961'), '部分排期单据应出现在部分排期下钻');
  const full = await q('fully_scheduled');
  assert.equal(full.label, '全部排期');
  assert.ok(full.items.some(x => x.order_number === 'ZZ9963'));
  assert.ok(!full.items.some(x => x.order_number === 'ZZ9961'), '部分排期单据不应出现在全部排期下钻');
  const unscheduled = await q('unscheduled');
  assert.ok(unscheduled.items.some(x => x.order_number === 'ZZ9962'));
  assert.ok(!unscheduled.items.some(x => x.order_number === 'ZZ9963'), '已排期单据不应算未排期');
  const approved = await q('approved');
  assert.ok(approved.items.some(x => x.order_number === 'ZZ9964'));
  assert.equal((await call('/api/dashboard/drilldown?dimension=status&value=spec_archived')).status, 400);
  assert.equal((await call('/api/dashboard/drilldown?dimension=status&value=bogus')).status, 400);
});

test('AU. 工作流阶段', '需求单 Excel 导出新增状态列且可回导', async () => {
  const r = await fetch(BASE + '/api/export', { headers: { Authorization: AUTH } });
  assert.equal(r.status, 200);
  const wb = xlsx.read(Buffer.from(await r.arrayBuffer()), { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = xlsx.utils.sheet_to_json(ws, { defval: '' });
  assert.ok(Object.prototype.hasOwnProperty.call(rows[0], '状态'), '导出应含状态列');
  const find = num => rows.find(x => x['需求单编号'] === num);
  assert.equal(find('ZZ9961')['状态'], '部分排期');
  assert.equal(find('ZZ9962')['状态'], '未排期');
  assert.equal(find('ZZ9963')['状态'], '全部排期');
  assert.equal(find('ZZ9964')['状态'], '已立项');

  // 带新增列的导出文件仍可导入（导入端只校验固定列，忽略额外列）
  rows[0]['需求单编号'] = 'ZZ9999';
  const out = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(out, xlsx.utils.json_to_sheet(rows), wb.SheetNames[0]);
  const buf = xlsx.write(out, { type: 'buffer', bookType: 'xlsx' });
  const imp = await upload('/api/import', {}, 'roundtrip.xlsx', buf);
  assert.equal(imp.status, 200);
});

// ------------------------------------------------------------------
// AV. v2.5.0 → v2.8.0 升级包
// ------------------------------------------------------------------
test('AV. 升级包', '文件清单完整且与工作区版本一致', () => {
  const pkg = path.join(ROOT, 'Release', 'upgrade-v2.5.0-to-v2.8.0');
  if (!fs.existsSync(pkg)) return;  // 发布包可能不在源码工作区
  const files = [
    'CHANGELOG.md', 'package.json', 'start.bat',
    'public/css/style.css', 'public/index.html', 'public/js/app.js',
    'public/js/features/navigation.js', 'public/js/pages/config.js', 'public/js/pages/dashboard.js',
    'scripts/run-tests.js',
    'server/config.js', 'server/index.js', 'server/routes/dashboard.js',
    'server/routes/import-export.js', 'server/workflow-stages.js',
    'upgrade.bat', 'UPGRADE_v2.5.0-to-v2.8.0.md'
  ];
  files.forEach(f => assert.ok(fs.existsSync(path.join(pkg, f)), '升级包缺少 ' + f));
  // 基准取 v2.8.0 发布提交（HEAD），而非会随后续优化变化的工作区；
  // 这样升级包仍与它所属的发布版本逐字节一致，又不会被后续未发布改动误判。
  const hasGit = fs.existsSync(path.join(ROOT, '.git'));
  const gitOpts = { cwd: ROOT, encoding: 'utf8' };
  const releaseRef = hasGit
    ? execFileSync('git', ['log', '-1', '--format=%H', '--grep=v2.8.0'], gitOpts).trim()
    : '';
  const releaseBytes = f => (hasGit && releaseRef)
    ? execFileSync('git', ['show', releaseRef + ':' + f], { cwd: ROOT, maxBuffer: 1 << 24 })
    : fs.readFileSync(path.join(ROOT, f));
  files.filter(f => f !== 'upgrade.bat' && f !== 'UPGRADE_v2.5.0-to-v2.8.0.md').forEach(f => {
    assert.ok(fs.readFileSync(path.join(pkg, f)).equals(releaseBytes(f)),
      '升级包文件与 v2.8.0 发布版本不一致: ' + f);
  });
  assert.equal(JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version, '2.8.0');
});

test('AV. 升级包', 'upgrade.bat 目录守卫与部署校验齐全，且为 ASCII + CRLF', () => {
  const pkg = path.join(ROOT, 'Release', 'upgrade-v2.5.0-to-v2.8.0');
  if (!fs.existsSync(pkg)) return;
  const batPath = path.join(pkg, 'upgrade.bat');
  const bat = fs.readFileSync(batPath, 'utf8');
  const raw = fs.readFileSync(batPath);
  assert.ok(raw.every(x => x < 128), 'upgrade.bat 必须为纯 ASCII');
  assert.equal(raw.toString('binary').replace(/[^\r\n]/g, '').length,
    (raw.toString('binary').match(/\r\n/g) || []).length * 2, 'upgrade.bat 必须为 CRLF');
  assert.match(bat, /if not exist "%D%\\public\\js\\app\.js" goto :not_install/);
  assert.match(bat, /if not exist "%D%\\server\\routes\\orders\.js" goto :not_install/);
  assert.doesNotMatch(bat, /if not exist "%D%\\data\\config\.json"/);
  assert.match(bat, /if not exist "%D%\\server\\routes\\dashboard\.js" goto :deploy_failed/);
  assert.match(bat, /findstr \/C:"2\.8\.0"/);
  const doc = fs.readFileSync(path.join(pkg, 'UPGRADE_v2.5.0-to-v2.8.0.md'), 'utf8');
  assert.match(doc, /看不到入口/);
  assert.match(doc, /Ctrl\+F5/);
  assert.match(doc, /upgrade\.bat "C:\\path\\to\\app"/);
  assert.match(doc, /xcopy \/E \/Y/);
  assert.match(doc, /已排期包含部分排期/);
});

// ------------------------------------------------------------------
// AW. v2.8.1 → v2.8.2 增量升级包
// ------------------------------------------------------------------
test('AW. 增量升级包', '文件清单完整且与工作区一致', () => {
  const pkg = path.join(ROOT, 'Release', 'upgrade-v2.8.1-to-v2.8.2');
  if (!fs.existsSync(pkg)) return;
  const files = [
    'CHANGELOG.md', 'package.json', 'start.bat',
    'public/css/style.css', 'public/index.html', 'public/js/app.js',
    'public/js/pages/dashboard.js', 'public/js/pages/config.js', 'scripts/run-tests.js',
    'server/schema.js', 'server/index.js', 'server/apply-upgrade.js', 'server/routes/dashboard.js', 'server/routes/config-routes.js',
    'server/routes/assessment.js', 'server/routes/upgrade.js', 'server/workflow-stages.js',
    'upgrade.bat', 'UPGRADE_v2.8.1-to-v2.8.2.md'
  ];
  files.forEach(f => assert.ok(fs.existsSync(path.join(pkg, f)), '升级包缺少 ' + f));
  const mf = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8'));
  assert.equal(mf.version, '2.8.2');
  assert.ok(mf.files['public/index.html'] && mf.files['server/routes/orders.js']);
  files.filter(f => f !== 'upgrade.bat' && f !== 'UPGRADE_v2.8.1-to-v2.8.2.md').forEach(f => {
    assert.ok(fs.readFileSync(path.join(pkg, f)).equals(fs.readFileSync(path.join(ROOT, f))),
      '升级包文件与工作区不一致: ' + f);
  });
  assert.equal(JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version, '2.8.2');
});

test('AW. 增量升级包', 'upgrade.bat 守卫与部署校验齐全，且为 ASCII + CRLF', () => {
  const pkg = path.join(ROOT, 'Release', 'upgrade-v2.8.1-to-v2.8.2');
  if (!fs.existsSync(pkg)) return;
  const batPath = path.join(pkg, 'upgrade.bat');
  const bat = fs.readFileSync(batPath, 'utf8');
  const raw = fs.readFileSync(batPath);
  assert.ok(raw.every(x => x < 128), 'upgrade.bat 必须为纯 ASCII');
  assert.equal(raw.toString('binary').replace(/[^\r\n]/g, '').length,
    (raw.toString('binary').match(/\r\n/g) || []).length * 2, 'upgrade.bat 必须为 CRLF');
  assert.match(bat, /if not exist "%D%\\public\\js\\app\.js" goto :not_install/);
  assert.match(bat, /if not exist "%D%\\server\\routes\\orders\.js" goto :not_install/);
  assert.doesNotMatch(bat, /if not exist "%D%\\data\\config\.json"/);
  assert.match(bat, /if not exist "%D%\\server\\routes\\dashboard\.js" goto :deploy_failed/);
  assert.match(bat, /server\\schema\.js/, '升级脚本必须部署 schema.js，否则新字段迁移不会执行');
  assert.match(bat, /findstr \/C:"2\.8\.2"/);
  assert.match(bat, /findstr \/C:"fully_scheduled"/);
  const doc = fs.readFileSync(path.join(pkg, 'UPGRADE_v2.8.1-to-v2.8.2.md'), 'utf8');
  assert.match(doc, /自定义/);
  assert.match(doc, /部分排期/);
  assert.match(doc, /Ctrl\+F5/);
  assert.match(doc, /xcopy \/E \/Y/);
  assert.match(doc, /242 项全部通过/);
});

// ------------------------------------------------------------------
// AX. 意向书评估表：单需求单生成与模板下载
// ------------------------------------------------------------------
let tplBuffer;
test('AX. 意向书评估表', '上传有效模板后状态返回目录与最后更新时间', async () => {
  const JSZip = require('jszip');
  const zip = new JSZip();
  zip.file('word/document.xml', '<w:document xmlns:w="x"><w:body><w:p><w:r><w:t>[需求单名称]</w:t></w:r></w:p></w:body></w:document>');
  tplBuffer = await zip.generateAsync({ type: 'nodebuffer' });
  const up = await upload('/api/config/assessment-template', {}, 'v2.docx', tplBuffer);
  assert.equal(up.status, 200);
  const d = (await call('/api/config/assessment-template')).json();
  assert.equal(d.data.exists, true);
  assert.ok(d.data.dir && d.data.path.startsWith(d.data.dir), '应返回模板所在目录');
  assert.ok(d.data.updated_at, '缺少最后更新时间');
  assert.equal(path.basename(d.data.path), '意向书评估表模板.docx');
});
test('AX. 意向书评估表', '模板可下载且内容与上传一致', async () => {
  const r = await fetch(BASE + '/api/config/assessment-template/download', { headers: { Authorization: AUTH } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition') || '', /attachment/);
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(tplBuffer), '下载内容应为最新模板');
});
test('AX. 意向书评估表', '单需求单生成首次成功、再次生成按批量逻辑跳过', async () => {
  const first = await call('/api/orders/' + orderId + '/generate-assessment', { method: 'POST' });
  assert.equal(first.status, 200);
  const d = first.json();
  assert.equal(d.success, true);
  assert.equal(d.data.generated, true, JSON.stringify(d));
  assert.ok(d.data.file_name.startsWith('【需求意向书及评估表】'));
  const second = (await call('/api/orders/' + orderId + '/generate-assessment', { method: 'POST' })).json();
  assert.equal(second.data.generated, false);
  assert.match(second.message, /已存在，跳过/);
});
let refreshOrderId;
test('AX. 意向书评估表', '准备刷新关联测试需求单', async () => {
  const r = await call('/api/orders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ order_number: 'Z98', name: '刷新关联测试单', department: '交易中心', proposer: '测试', propose_date: '2026-01-01' })
  });
  assert.equal(r.status, 200);
  refreshOrderId = r.json().data.id;
});
test('AX. 意向书评估表', '生成后点击刷新关联，docx 记录不消失', async () => {
  const g = (await call(`/api/orders/${refreshOrderId}/generate-assessment`, { method: 'POST' })).json();
  assert.equal(g.data.generated, true, JSON.stringify(g));
  const s = (await call(`/api/orders/${refreshOrderId}/scan-files?refresh=1`)).json();
  assert.equal(s.cleaned, 0, '刷新不应清理有效的生成文件记录');
  const files = (await call(`/api/orders/${refreshOrderId}`)).json().data.files;
  assert.ok(files.some(f => f.original_name === g.data.file_name && f.file_type === '需求意向书及评估表'));
});
test('AX. 意向书评估表', '记录丢失时刷新关联可重新关联磁盘上的生成 docx', async () => {
  const before = (await call(`/api/orders/${refreshOrderId}`)).json().data.files.find(f => f.file_type === '需求意向书及评估表');
  db.prepare('DELETE FROM flow_files WHERE id=?').run(before.id);
  const s = (await call(`/api/orders/${refreshOrderId}/scan-files?refresh=1`)).json();
  assert.equal(s.count, 1, '应重新发现磁盘上的生成 docx');
  const files = (await call(`/api/orders/${refreshOrderId}`)).json().data.files;
  assert.ok(files.some(f => f.file_path === before.file_path && f.file_type === '需求意向书及评估表'));
});
test('AX. 意向书评估表', '失效路径但同名文件仍在时刷新修正路径而非删除记录', async () => {
  const before = (await call(`/api/orders/${refreshOrderId}`)).json().data.files.find(f => f.file_type === '需求意向书及评估表');
  db.prepare('UPDATE flow_files SET file_path=? WHERE id=?').run(path.join(tmpRoot, 'missing', before.stored_name), before.id);
  const s = (await call(`/api/orders/${refreshOrderId}/scan-files?refresh=1`)).json();
  assert.equal(s.cleaned, 0, '同名文件仍在时不应删除记录');
  const after = (await call(`/api/orders/${refreshOrderId}`)).json().data.files.find(f => f.id === before.id);
  assert.equal(after.file_path, before.file_path, '应修正为磁盘上的实际路径');
});
test('AX. 意向书评估表', '回收站中的旧记录不阻塞重新生成', async () => {
  const before = (await call(`/api/orders/${refreshOrderId}`)).json().data.files.find(f => f.file_type === '需求意向书及评估表');
  db.prepare("UPDATE flow_files SET deleted_at=datetime('now','localtime') WHERE id=?").run(before.id);
  const g = (await call(`/api/orders/${refreshOrderId}/generate-assessment`, { method: 'POST' })).json();
  assert.equal(g.data.generated, true, JSON.stringify(g));
  const files = (await call(`/api/orders/${refreshOrderId}`)).json().data.files;
  assert.ok(files.some(f => f.original_name === g.data.file_name));
});
test('AX. 意向书评估表', '前端入口与下载按钮已接线', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  assertAppExports(app, ['generateAssessmentForOrder']);
  assertAppExports(app, ['downloadAssessmentTemplate']);
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.match(html, /data-action="downloadAssessmentTemplate"/);
  assert.match(html, /data-action="generateAssessmentForOrder"/);
});

// ------------------------------------------------------------------
// AY. 需求单标签
// ------------------------------------------------------------------
let tagOrderId;
test('AY. 需求单标签', '默认标签配置与详情回传数组', async () => {
  const cfg = (await call('/api/config/tag')).json();
  assert.equal(cfg.success, true);
  assert.ok(cfg.data.includes('重点'), '默认应含「重点」标签');
  const d = (await call('/api/orders/' + orderId)).json();
  assert.ok(Array.isArray(d.data.tags), '详情应回传标签数组');
});
test('AY. 需求单标签', '新建/编辑标签归一化去重', async () => {
  const body = {
    order_number: 'Y01', name: '标签测试单', department: '清算部', proposer: '测试',
    propose_date: '2026-12-01', business_launch_date: '2026-12-31', tags: ['重点', '风险', '重点']
  };
  const c = await call('/api/orders', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) });
  assert.equal(c.json().success, true, c.text);
  tagOrderId = c.json().data.id;
  let d = (await call('/api/orders/' + tagOrderId)).json();
  assert.deepEqual(d.data.tags, ['重点', '风险'], '重复标签应去重');
  const u = await call('/api/orders/' + tagOrderId, {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ ...body, tags: '风险,待确认' })
  });
  assert.equal(u.json().success, true, u.text);
  d = (await call('/api/orders/' + tagOrderId)).json();
  assert.deepEqual(d.data.tags, ['风险', '待确认'], '逗号串应解析为数组');
});
test('AY. 需求单标签', '按标签筛选与全局搜索命中', async () => {
  const d = (await call('/api/orders?page=1&pageSize=100&tag=' + encodeURIComponent('待确认'))).json();
  assert.ok(d.items.some(o => o.id === tagOrderId), '筛选结果应含标签单');
  assert.ok(d.items.every(o => (o.tags || []).includes('待确认')), '筛选结果均含该标签');
  const s = (await call('/api/search?keyword=' + encodeURIComponent('待确认'))).json();
  assert.ok(s.data.some(o => o.id === tagOrderId), '搜索应命中标签');
});
test('AY. 需求单标签', '导入模板含标签列，导入与导出保留标签', async () => {
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, xlsx.utils.json_to_sheet([{
    '需求单编号': 'Y02', '需求单名称': '导入标签单', '业务部门': '清算部', '提出人': '测试',
    '提出日期': '2026-12-02', '业务上线预期': '2026-12-31', '需求点描述': '测试需求点', '标签': '重点,待确认'
  }]), 'Sheet1');
  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const up = await upload('/api/import', {}, 'tag.xlsx', buf);
  assert.equal(up.status, 200, up.text);
  const list = (await call('/api/orders?keyword=Y02')).json();
  const o = list.items.find(x => x.order_number === 'Y02');
  assert.ok(o, '导入的需求单应可查询');
  assert.deepEqual(o.tags, ['重点', '待确认']);

  const tplRes = await fetch(BASE + '/api/import/template', { headers: { Authorization: AUTH } });
  const tplWb = xlsx.read(Buffer.from(await tplRes.arrayBuffer()), { type: 'buffer' });
  const tplRows = xlsx.utils.sheet_to_json(tplWb.Sheets[tplWb.SheetNames[0]], { header: 1, defval: '' });
  assert.ok(tplRows[0].includes('标签'), '导入模板应含标签列');

  const expRes = await fetch(BASE + '/api/export', { headers: { Authorization: AUTH } });
  const expWb = xlsx.read(Buffer.from(await expRes.arrayBuffer()), { type: 'buffer' });
  const expRows = xlsx.utils.sheet_to_json(expWb.Sheets[expWb.SheetNames[0]], { defval: '' });
  const exported = expRows.find(r => r['需求单编号'] === 'Y02');
  assert.ok(exported, '导出应含导入的需求单');
  assert.equal(exported['标签'], '重点,待确认', '导出标签应为逗号串');
});
test('AY. 需求单标签', '标签改名可同步更新历史需求单', async () => {
  const impact = (await call('/api/config/tag/rename-impact?label=' + encodeURIComponent('待确认'))).json();
  assert.ok(impact.data.orders >= 2, '影响预览应统计到两张标签单');
  const up = await call('/api/config/tag/' + encodeURIComponent('待确认'), {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: '已确认', update_history: true })
  });
  assert.equal(up.json().success, true, up.text);
  const d = (await call('/api/orders/' + tagOrderId)).json();
  assert.deepEqual(d.data.tags, ['风险', '已确认'], '历史标签应同步改名');
  // 复原配置与历史数据，避免影响后续用例
  await call('/api/config/tag/' + encodeURIComponent('已确认'), {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ label: '待确认', update_history: true })
  });
});
test('AY. 需求单标签', '前端表单、列表与筛选已接线', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'orders.js'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  ['filter-tag', 'order-tags', 'detail-tags'].forEach(id => assert.ok(html.includes('id="' + id + '"'), '缺少 ' + id));
  assert.ok(src.includes('name="tags"'), '表单应有多选标签');
  assert.ok(src.includes('params.tag = tag'), '筛选参数应携带标签');
  assertAppExports(app, ['loadTagCheckboxes']);
});

// ------------------------------------------------------------------
// AZ. 图表轴样式统一
// ------------------------------------------------------------------
test('AZ. 图表轴样式', '部门图与趋势图 X/Y 轴共用样式且不被视口拉伸', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'dashboard.js'), 'utf8');
  const rules = parseCss(css);
  assert.equal(cssDecl(rules, '.axis-label', 'font-size'), '10px', '轴标签应有统一样式');
  assert.equal(cssValue(css, cssDecl(rules, '.axis-label', 'fill')), '#999', '轴标签颜色应统一');
  assert.ok(!rules.has('.dept-axis-label'), '不应再有部门图专用轴标签字号');
  const deptFn = src.slice(src.indexOf('function renderDepartmentChart'), src.indexOf('// ---- 通用横条 ----'));
  const trendFn = src.slice(src.indexOf('function renderTrendChart'), src.indexOf('// ---- 覆盖率仪表条 ----'));
  for (const [name, fn] of [['部门图', deptFn], ['趋势图', trendFn]]) {
    assert.ok(fn.includes('l = 38, r = 14, t = 16, b = 36'), name + ' 页边距应统一');
    assert.ok(fn.includes("class: 'axis-label'"), name + ' X/Y 轴应共用标签样式');
    assert.ok(fn.includes('Math.max(el.clientWidth || 0,'), name + ' viewBox 应贴合容器，避免文字被拉伸');
    assert.ok(fn.includes('y: H - 10'), name + ' X 轴标签位置应统一');
  }
});

// ------------------------------------------------------------------
// BA. 配置分区与搜索
// ------------------------------------------------------------------
test('BA. 配置分区搜索', '五个语义分区就位且原有配置元素 ID 全部保留', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const page = html.slice(html.indexOf('id="page-config"'), html.indexOf('<!-- Source Table Inspect Page -->'));
  ['basic', 'dict', 'rule', 'settings', 'ops']
    .forEach(k => assert.ok(page.includes('data-section="' + k + '"'), '缺少分区：' + k));
  ['config-search', 'config-search-status'].forEach(id => assert.ok(page.includes('id="' + id + '"'), '缺少搜索框：' + id));
  ['department', 'version', 'system', 'project', 'tag', 'file_type', 'system_alias', 'template',
    'nav', 'paths', 'password', 'backup'].forEach(cat => {
    assert.ok(page.includes('id="config-body-' + cat + '"'), '缺少原配置块：' + cat);
  });
});
test('BA. 配置分区搜索', 'CSS 提供分区、折叠与搜索命中样式', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  ['.config-search-bar{', '.config-section{', '.config-section-header{',
    '.config-section.collapsed .config-section-body{',
    '.config-item.config-search-hidden', '.config-item.config-search-hit']
    .forEach(sel => assert.ok(hasCssSelector(parseCss(css), sel.replace(/\{$/, '')), '缺少样式：' + sel));
});
test('BA. 配置分区搜索', '目录浏览返回可选磁盘列表', async () => {
  const d = (await call('/api/config/browse')).json();
  assert.equal(d.success, true);
  assert.ok(Array.isArray(d.data.drives), '应返回磁盘列表字段');
  assert.ok(Array.isArray(d.data.subdirs));
});
test('BA. 配置分区搜索', '文件夹选择器可切换磁盘', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'config.js'), 'utf8');
  assert.ok(html.includes('id="folder-picker-drives"'));
  assert.ok(js.includes('data.drives || []'), '应渲染后端返回的磁盘列表');
  assert.ok(js.includes("drive.replace(/\\\\/g, '/')"), '盘符应以可解析路径传给 browseDir');
});
test('BA. 配置分区搜索', '文件夹选择器不会把提示文案当作路径', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'config.js'), 'utf8');
  assert.ok(js.includes('looksLikePath'), '应校验占位文案是否形如路径');
  assert.ok(js.includes('const url = dirPath ?'), '无路径时应走服务端默认目录');
  assert.ok(js.includes("'/api/config/browse'"));
  assert.ok(js.indexOf("folderPickerTarget.indexOf('path-')") !== -1, '非路径设置的选择不应触发路径保存提示');
});
test('BA. 配置分区搜索', '搜索函数按分组与条目过滤，清空可恢复', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'config.js'), 'utf8');
  ['function toggleConfigSection(header)', 'function filterConfigGroups()', 'function clearConfigSearch()',
    "querySelectorAll('#page-config .config-section')", "querySelectorAll('.config-item')",
    "status.textContent = kw ?", 'filterConfigGroups();'].forEach(s => assert.ok(src.includes(s), '缺少逻辑：' + s));
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  ['toggleConfigSection', 'filterConfigGroups', 'clearConfigSearch']
    .forEach(fn => assertAppExports(app, [fn]));
});

// ------------------------------------------------------------------
// BB. 应用升级包检查（只读）
// ------------------------------------------------------------------
function makeUpgradePkg(label, version, fromVersion) {
  const dir = path.join(tmpRoot, 'upgrade-' + label);
  fs.mkdirSync(dir, { recursive: true });
  const files = {
    'package.json': '{"version":"' + version + '"}',
    'public/index.html': '<html>upgrade</html>',
    'server/routes/orders.js': '// orders'
  };
  const manifest = { version, from_version: fromVersion, title: '测试升级包', changelog: '测试变更', files: {} };
  Object.keys(files).forEach(rel => {
    const fp = path.join(dir, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, files[rel]);
    manifest.files[rel] = crypto.createHash('sha256').update(files[rel]).digest('hex');
  });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}
function checkUpgrade(dir) {
  return call('/api/upgrade/check', {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ path: dir })
  });
}
test('BB. 应用升级包检查', '有效升级包通过校验并识别为可升级', async () => {
  const dir = makeUpgradePkg('valid', '9.9.9', '2.8.2');
  const r = await checkUpgrade(dir);
  assert.equal(r.status, 200, r.text);
  const d = r.json().data;
  assert.equal(d.status, 'ok');
  assert.equal(d.canUpgrade, true);
  assert.equal(d.packageVersion, '9.9.9');
  assert.equal(d.verifiedFiles, 3);
  assert.ok(d.totalBytes > 0);
});
test('BB. 应用升级包检查', '文件篡改或缺少清单时判为无效', async () => {
  const dir = makeUpgradePkg('tampered', '9.9.9', '2.8.2');
  fs.writeFileSync(path.join(dir, 'public/index.html'), 'changed');
  let d = (await checkUpgrade(dir)).json().data;
  assert.equal(d.status, 'invalid');
  assert.ok(d.issues.some(i => i.includes('校验失败')), '应报告校验失败');
  const empty = path.join(tmpRoot, 'upgrade-empty');
  fs.mkdirSync(empty, { recursive: true });
  d = (await checkUpgrade(empty)).json().data;
  assert.equal(d.status, 'invalid');
  assert.ok(d.issues.some(i => i.includes('manifest.json')));
});
test('BB. 应用升级包检查', '清单越界路径被拒绝且不读取包外文件', async () => {
  const dir = makeUpgradePkg('traversal', '9.9.9', '2.8.2');
  const mf = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  mf.files['../../data/config.json'] = crypto.createHash('sha256').update('x').digest('hex');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(mf));
  const d = (await checkUpgrade(dir)).json().data;
  assert.equal(d.status, 'invalid');
  assert.ok(d.issues.some(i => i.includes('非法文件路径')));
});
test('BB. 应用升级包检查', '非法目录参数返回 400', async () => {
  const r = await checkUpgrade(path.join(tmpRoot, 'not-exist'));
  assert.equal(r.status, 400);
});
test('BB. 应用升级包检查', '运维工具 UI 与全局函数已接线', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'config.js'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  ['upgrade-package-path', 'upgrade-check-result', 'upgrade-status'].forEach(id => assert.ok(html.includes('id="' + id + '"'), '缺少 ' + id));
  assert.ok(js.includes('function checkUpgradePackage()'));
  assert.ok(js.includes("api('/api/upgrade/check'"));
  assertAppExports(app, ['checkUpgradePackage', 'clearUpgradeCheck']);
});

// ------------------------------------------------------------------
// BC. 应用升级触发（测试模式，不真实替换与重启）
// ------------------------------------------------------------------
test('BC. 应用升级触发', '未通过检查的升级包不能触发升级', async () => {
  const dir = makeUpgradePkg('apply-invalid', '9.9.9', '2.8.2');
  fs.writeFileSync(path.join(dir, 'public/index.html'), 'tampered');
  const r = await call('/api/upgrade/apply', {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ path: dir })
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json().success, false);
});
test('BC. 应用升级触发', 'dry-run 生成计划、备份、状态与升级日志', async () => {
  testApp.locals.upgradeDryRun = true;
  const dir = makeUpgradePkg('apply-ok', '9.9.9', '2.8.2');
  try {
    const r = await call('/api/upgrade/apply', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ path: dir })
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json().success, true);
    const data = r.json().data;
    assert.ok(fs.existsSync(data.planPath), '应生成升级计划');
    assert.ok(fs.existsSync(data.backupDir), '应备份现有程序文件');
    assert.ok(fs.existsSync(path.join(data.backupDir, 'public/index.html')));
    const plan = JSON.parse(fs.readFileSync(data.planPath, 'utf8'));
    assert.equal(plan.targetVersion, '9.9.9');
    assert.equal(plan.parentPid, process.pid);

    const st = (await call('/api/upgrade/status')).json().data;
    assert.equal(st.status, 'preparing');
    assert.equal(st.targetVersion, '9.9.9');
    assert.equal(st.locked, true);

    const logs = db.prepare("SELECT * FROM upgrade_logs WHERE version='9.9.9'").all();
    assert.ok(logs.length > 0, '应记录升级日志');

    const again = await call('/api/upgrade/apply', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ path: dir })
    });
    assert.equal(again.status, 409, '进行中应拒绝重复升级');
  } finally {
    testApp.locals.upgradeDryRun = false;
    [path.join(tmpRoot, 'upgrade.lock'), path.join(tmpRoot, 'upgrade-state.json'), path.join(tmpRoot, 'upgrade-plan.json')]
      .forEach(f => { try { fs.unlinkSync(f); } catch (e) {} });
  }
});
test('BC. 应用升级触发', '执行器可校验、替换并从备份回滚', async () => {
  const helper = require('../server/apply-upgrade');
  const pkg = makeUpgradePkg('helper-src', '9.9.9', '2.8.2');
  const appRoot = path.join(tmpRoot, 'upgrade-fake-app');
  const backup = path.join(tmpRoot, 'upgrade-fake-backup');
  fs.mkdirSync(path.join(appRoot, 'public'), { recursive: true });
  fs.mkdirSync(path.join(backup, 'public'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'public/index.html'), '<html>old</html>');
  fs.writeFileSync(path.join(backup, 'public/index.html'), '<html>old</html>');
  const plan = {
    appRoot, packageDir: pkg, backupDir: backup,
    files: JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8')).files
  };
  helper.replaceFiles(plan);
  helper.verifyFiles(plan);
  assert.equal(fs.readFileSync(path.join(appRoot, 'public/index.html'), 'utf8'), '<html>upgrade</html>');
  helper.restore(plan);
  assert.equal(fs.readFileSync(path.join(appRoot, 'public/index.html'), 'utf8'), '<html>old</html>');
});
test('BC. 应用升级触发', '前端升级按钮与状态轮询已接线', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'config.js'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.ok(html.includes('id="upgrade-apply-btn"'));
  assert.ok(html.includes('data-action="applyUpgrade"'));
  ['function applyUpgrade()', 'function pollUpgradeStatus()', "apiRaw('/api/upgrade/status')",
    "api('/api/upgrade/apply'", "applyBtn.disabled = r.status !== 'ok'"].forEach(s => assert.ok(js.includes(s), '缺少：' + s));
  assertAppExports(app, ['applyUpgrade', 'pollUpgradeStatus']);
});

// ------------------------------------------------------------------
// BD. 需求单筛选多选（部门 / 是否排期 / CCB会议 / 标签）
// ------------------------------------------------------------------
const msIds = {};
const msMeetings = {};
async function msCreateOrder(num, department, tags) {
  const r = await call('/api/orders', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ order_number: num, name: '多选测试-' + num, department, tags }) });
  assert.equal(r.json().success, true, r.text);
  return r.json().data.id;
}
async function msAddPoint(oid, desc) {
  const r = await call('/api/orders/' + oid + '/points', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ description: desc }) });
  assert.equal(r.json().success, true, r.text);
  return r.json().data.id;
}
async function msAddSchedule(meetingId, oid, pid) {
  const r = await call('/api/meetings/' + meetingId + '/schedules', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ order_id: oid, point_id: pid, system: '交易系统', version: 'v1' }) });
  assert.equal(r.json().success, true, r.text);
}
function msNums(qs) {
  return call('/api/orders?keyword=Q0&pageSize=100&' + qs).then(r => {
    assert.equal(r.status, 200, r.text);
    return r.json().items.map(o => o.order_number).sort();
  });
}

test('BD. 需求单筛选多选', '准备测试数据：4 张需求单、3 个会议与排期/标签', async () => {
  const fb = await getFallbackMeeting();
  msMeetings['-'] = fb.id;
  for (const name of ['多选会议甲-', '多选会议乙']) {
    const r = await call('/api/meetings', { method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ meeting_name: name, meeting_date: '2026-12-20' }) });
    assert.equal(r.json().success, true, r.text);
    msMeetings[name] = r.json().data.id;
  }
  msIds.Q01 = await msCreateOrder('Q01', '多选用部门A', ['重点']);
  await msAddSchedule(msMeetings['多选会议甲-'], msIds.Q01, await msAddPoint(msIds.Q01, '多选测试点1'));
  msIds.Q02 = await msCreateOrder('Q02', '多选用部门B', ['风险']);
  await msAddSchedule(msMeetings['多选会议乙'], msIds.Q02, await msAddPoint(msIds.Q02, '多选测试点2'));
  msIds.Q03 = await msCreateOrder('Q03', '多选用部门A', ['风险', '待确认']);
  await msAddSchedule(msMeetings['-'], msIds.Q03, await msAddPoint(msIds.Q03, '多选测试点3'));
  await msAddPoint(msIds.Q03, '多选测试点4未排期');
  msIds.Q04 = await msCreateOrder('Q04', '多选用部门B', ['待确认']);
  await msAddPoint(msIds.Q04, '多选测试点5未排期');
  assert.deepEqual(await msNums(''), ['Q01', 'Q02', 'Q03', 'Q04']);
});

test('BD. 需求单筛选多选', '部门多选 OR、逗号分隔兼容与别名展开', async () => {
  assert.deepEqual(await msNums('department=' + encodeURIComponent('多选用部门A')), ['Q01', 'Q03']);
  assert.deepEqual(await msNums('department=' + encodeURIComponent('多选用部门A') + '&department=' + encodeURIComponent('多选用部门B')),
    ['Q01', 'Q02', 'Q03', 'Q04']);
  assert.deepEqual(await msNums('department=' + encodeURIComponent('多选用部门A,多选用部门B')),
    ['Q01', 'Q02', 'Q03', 'Q04']);
  const snapshot = cfgModule.snapshot();
  try {
    cfgModule.getAll().department_alias.push('多选用部门A旧名=多选用部门A');
    cfgModule.restore(cfgModule.getAll()); // 触发别名缓存失效
    assert.deepEqual(await msNums('department=' + encodeURIComponent('多选用部门A旧名') + '&department=' + encodeURIComponent('多选用部门B')),
      ['Q01', 'Q02', 'Q03', 'Q04']);
  } finally {
    cfgModule.restore(snapshot);
  }
});

test('BD. 需求单筛选多选', '是否排期多选 OR 且单值口径不变', async () => {
  assert.deepEqual(await msNums('is_scheduled=1'), ['Q01', 'Q02', 'Q03'], '已排期包含部分排期');
  assert.deepEqual(await msNums('is_scheduled=2'), ['Q03']);
  assert.deepEqual(await msNums('is_scheduled=0'), ['Q04']);
  assert.deepEqual(await msNums('is_scheduled=1&is_scheduled=0'), ['Q01', 'Q02', 'Q03', 'Q04'], '"1 已排期"包含部分排期');
  assert.deepEqual(await msNums('is_scheduled=2&is_scheduled=0'), ['Q03', 'Q04']);
  assert.deepEqual(await msNums('is_scheduled=1&is_scheduled=2&is_scheduled=0'), ['Q01', 'Q02', 'Q03', 'Q04']);
});

test('BD. 需求单筛选多选', 'CCB会议多选 OR 且兜底会议 "-" 精确匹配', async () => {
  assert.deepEqual(await msNums('meeting_name=-'), ['Q03'], '兜底会议不应命中以 "-" 结尾的普通会议');
  assert.deepEqual(await msNums('meeting_name=' + encodeURIComponent('多选会议甲-')), ['Q01']);
  assert.deepEqual(await msNums('meeting_name=-&meeting_name=' + encodeURIComponent('多选会议乙')), ['Q02', 'Q03']);
  assert.deepEqual(await msNums('meeting_name=' + encodeURIComponent('多选会议甲-') + '&meeting_name=' + encodeURIComponent('多选会议乙')),
    ['Q01', 'Q02']);
  assert.deepEqual(await msNums('meeting_name=' + encodeURIComponent('多选会议甲-,多选会议乙')), ['Q01', 'Q02']);
});

test('BD. 需求单筛选多选', '标签多选 OR、跨字段 AND 与汇总一致', async () => {
  assert.deepEqual(await msNums('tag=' + encodeURIComponent('重点')), ['Q01']);
  assert.deepEqual(await msNums('tag=' + encodeURIComponent('风险')), ['Q02', 'Q03']);
  assert.deepEqual(await msNums('tag=' + encodeURIComponent('重点') + '&tag=' + encodeURIComponent('风险')),
    ['Q01', 'Q02', 'Q03']);
  assert.deepEqual(await msNums('tag=' + encodeURIComponent('重点,待确认')), ['Q01', 'Q03', 'Q04']);
  const qs = 'department=' + encodeURIComponent('多选用部门A') + '&department=' + encodeURIComponent('多选用部门B')
    + '&tag=' + encodeURIComponent('重点') + '&tag=' + encodeURIComponent('待确认')
    + '&is_scheduled=1&is_scheduled=0';
  assert.deepEqual(await msNums(qs), ['Q01', 'Q03', 'Q04'], '跨字段应保持 AND');
  const r = (await call('/api/orders?keyword=Q0&pageSize=100&' + qs)).json();
  assert.equal(r.summary.orders, 3, '汇总应按全部筛选结果统计');
  assert.equal(r.summary.points, 4);
});

test('BD. 需求单筛选多选', '筛选导出与列表结果一致（含 tag 与 is_scheduled）', async () => {
  const qs = 'keyword=Q0&department=' + encodeURIComponent('多选用部门A') + '&department=' + encodeURIComponent('多选用部门B')
    + '&is_scheduled=1&is_scheduled=0&tag=' + encodeURIComponent('重点') + '&tag=' + encodeURIComponent('待确认')
    + '&meeting_name=' + encodeURIComponent('多选会议甲-');
  const list = (await call('/api/orders?pageSize=100&' + qs)).json();
  assert.deepEqual(list.items.map(o => o.order_number), ['Q01']);
  const exp = await fetch(BASE + '/api/export/filtered?' + qs, { headers: { Authorization: AUTH } });
  assert.equal(exp.status, 200);
  const wb = xlsx.read(Buffer.from(await exp.arrayBuffer()), { type: 'buffer' });
  const rows = xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
  assert.deepEqual([...new Set(rows.map(r => r['需求单编号']))].sort(), ['Q01']);

  const tagSchedQs = 'keyword=Q0&tag=' + encodeURIComponent('风险') + '&is_scheduled=2';
  const list2 = (await call('/api/orders?pageSize=100&' + tagSchedQs)).json();
  assert.deepEqual(list2.items.map(o => o.order_number), ['Q03']);
  const exp2 = await fetch(BASE + '/api/export/filtered?' + tagSchedQs, { headers: { Authorization: AUTH } });
  const wb2 = xlsx.read(Buffer.from(await exp2.arrayBuffer()), { type: 'buffer' });
  const rows2 = xlsx.utils.sheet_to_json(wb2.Sheets[wb2.SheetNames[0]]);
  assert.deepEqual([...new Set(rows2.map(r => r['需求单编号']))].sort(), ['Q03'], '导出应按标签与排期状态过滤');
});

test('BD. 需求单筛选多选', '前端多选控件与重复参数编码已接线', () => {
  const vm = require('vm');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const comp = fs.readFileSync(path.join(ROOT, 'public', 'js', 'components.js'), 'utf8');
  const orders = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages/orders.js'), 'utf8');
  const exp = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features/import-export.js'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  ['filter-department', 'filter-is-scheduled', 'filter-ccb-meeting', 'filter-tag'].forEach(id => {
    assert.ok(html.includes('id="' + id + '"') && html.includes('id="' + id + '-panel"'), '缺少多选控件 ' + id);
    assert.ok(html.includes('data-action="msTogglePanel" data-args=\'[\"' + id + '\"]\''), '缺少面板触发 ' + id);
  });
  assert.ok(html.includes('<option value="1">已排期</option>') && html.includes('<option value="2">部分排期</option>')
    && html.includes('<option value="0">未排期</option>'), '是否排期应包含三种状态');
  ['msGetValues', 'msSetValues', 'msSetOptions', 'msUpdateLabel', 'buildFilterQuery'].forEach(fn =>
    assert.ok(comp.includes('function ' + fn + '('), '缺少组件函数 ' + fn));
  assertAppExports(app, ['msTogglePanel', 'msClosePanels', 'msToggleAll']);
  assert.ok(orders.includes("msGetValues('filter-department')") && orders.includes('params.tag = tag')
    && orders.includes('buildFilterQuery(params)'), 'orders.js 多选参数未接线');
  assert.ok(exp.includes('buildFilterQuery(params)'), 'exportFiltered 应共用参数编码');

  const sandbox = { encodeURIComponent, Set, Array, Object, document: undefined };
  vm.createContext(sandbox);
  vm.runInContext(comp, sandbox);
  assert.equal(sandbox.buildFilterQuery({ department: ['多选用部门A', '多选用部门B'], tag: '重点', page: 1 }),
    'department=' + encodeURIComponent('多选用部门A') + '&department=' + encodeURIComponent('多选用部门B')
    + '&tag=' + encodeURIComponent('重点') + '&page=1');
  assert.equal(sandbox.buildFilterQuery({ tag: [], keyword: '' }), '');

  // 用极简 DOM 模拟验证摘要文案
  const vals = [];
  const opts = ['甲', '乙', '丙'].map(v => ({ value: v, textContent: v }));
  const labelEl = { textContent: '', title: '' };
  sandbox.document = {
    getElementById(id) {
      if (id === 'filter-x') return { options: opts, get selectedOptions() { return opts.filter(o => vals.includes(o.value)); }, dataset: { placeholder: '全部部门' } };
      if (id === 'filter-x-label') return labelEl;
      return null;
    }
  };
  vm.runInContext('msUpdateLabel("filter-x")', sandbox);
  assert.equal(labelEl.textContent, '全部部门');
  vals.push('甲');
  vm.runInContext('msUpdateLabel("filter-x")', sandbox);
  assert.equal(labelEl.textContent, '甲');
  vals.push('乙', '丙');
  vm.runInContext('msUpdateLabel("filter-x")', sandbox);
  assert.equal(labelEl.textContent, '全部部门', '全选时也显示占位文案');
});

// ------------------------------------------------------------------
// BE. 流转文件关联规则提示与已排期列表需求单详情链接
// ------------------------------------------------------------------
test('BE. 规则提示与详情链接', '需求单详情「流转文件」Tab 简要展示关联规则', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const tabStart = html.indexOf('id="dtab-files"');
  const tabEnd = html.indexOf('id="detail-files"', tabStart);
  assert.ok(tabStart > 0 && tabEnd > tabStart, '应能定位流转文件 Tab');
  const tab = html.slice(tabStart, tabEnd);
  assert.ok(tab.includes('关联规则'), '流转文件 Tab 应展示关联规则说明');
  assert.ok(tab.includes('服务单目录') && tab.includes('流转文件目录'));
  assert.ok(tab.includes('PDF') && tab.includes('docx') && tab.includes('刷新关联'));
  assert.ok(tab.includes('class="form-hint"'), '规则提示应使用弱化小号文字样式');
});
test('BE. 规则提示与详情链接', '已排期列表需求单标题可点击查看详情', () => {
  const vm = require('vm');
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'renderers.js'), 'utf8');
  const ctx = { esc: s => s };
  vm.runInNewContext(src, ctx);
  const html = ctx.renderScheduleHierarchy(
    [{ order_id: 42, order_number: 'A01', order_name: '测试单', point_number: 'A01-1' }],
    () => ''
  );
  assert.match(html, /<a\b[^>]*data-action="viewOrder" data-args='\[42\]'/, '需求单标题应链接到需求单详情');
  assert.match(html, /data-action="toggleScheduleOrder"/, '点击链接不应触发折叠切换');
  assert.ok(html.includes('A01') && html.includes('测试单'));
  const sc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'schedules.js'), 'utf8');
  assert.ok(sc.includes('renderMeetingSchedules') && sc.includes('renderScheduleHierarchy'), '已排期列表应使用该层级渲染');
});

// ------------------------------------------------------------------
// BF. 排期版本列与清单列宽
// ------------------------------------------------------------------
test('BF. 排期版本列', '需求单列表接口返回去重后的排期版本', async () => {
  const orderNo = 'V' + String(Date.now()).slice(-6);
  const o = await call('/api/orders', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ order_number: orderNo, name: '多版本排期需求', department: '交易中心' }) });
  assert.equal(o.json().success, true);
  const oid = o.json().data.id;
  const p1 = await call('/api/orders/' + oid + '/points', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ description: '需求点一' }) });
  const p2 = await call('/api/orders/' + oid + '/points', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ description: '需求点二' }) });
  const p3 = await call('/api/orders/' + oid + '/points', { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ description: '需求点三' }) });
  const mtg = (await call('/api/meetings')).json().data[0];
  for (const [pid, ver] of [[p1.json().data.id, 'v2.0'], [p2.json().data.id, 'v1.0'], [p3.json().data.id, 'v2.0']]) {
    const s = await call('/api/meetings/' + mtg.id + '/schedules', { method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ order_id: oid, point_id: pid, system: '交易系统', version: ver }) });
    assert.equal(s.json().success, true);
  }
  const list = (await call('/api/orders?keyword=' + encodeURIComponent(orderNo))).json();
  const item = list.items.find(x => x.id === oid);
  assert.ok(item, '新需求单应出现在列表中');
  assert.deepEqual(item.schedule_summary.versions, ['v1.0', 'v2.0'], '应返回去重后的排期版本');
});
test('BF. 排期版本列', '清单与详情在上线预期后增加排期版本，并调整关联部门列宽', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const table = html.slice(html.indexOf('<table id="orders-table">'), html.indexOf('id="orders-pagination"'));
  const head = table.slice(table.indexOf('<thead>'), table.indexOf('</thead>'));
  const headers = [...head.matchAll(/<th>([^<]+)<\/th>/g)].map(m => m[1]);
  assert.equal(headers[headers.indexOf('上线预期') + 1], '排期版本', '排期版本应紧跟上线预期');
  assert.equal(headers.length, 11);
  const cols = [...table.matchAll(/<col style="width:([\d.]+)%">/g)].map(m => parseFloat(m[1]));
  assert.equal(cols.length, 11, '每列应有明确宽度');
  assert.ok(cols[3] < cols[1], '关联部门宽度应小于名称列');
  assert.ok(Math.abs(cols.reduce((a, b) => a + b, 0) - 100) < 0.01, '列宽合计应为 100%');
  const detail = html.slice(html.indexOf('id="detail-modal"'), html.indexOf('id="drilldown-modal"'));
  assert.ok(detail.indexOf('id="detail-schedule-versions"') > detail.indexOf('id="detail-launch-date"'),
    '需求单详情排期版本应位于上线预期之后');
  assert.ok(detail.indexOf('id="detail-tags"') > detail.indexOf('id="detail-schedule-versions"'));
});
test('BF. 排期版本列', '多版本上下叠放且清单/详情列宽样式生效', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  const rules = parseCss(css);
  assert.equal(cssDecl(rules, '.version-stack', 'flex-direction'), 'column');
  assert.equal(cssDecl(rules, '#detail-modal .detail-grid', 'grid-template-columns'), '.9fr 1.4fr 1fr');
  assert.equal(cssDecl(rules, '.table-container table', 'table-layout'), 'fixed');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'orders.js'), 'utf8');
  assert.ok(js.includes('class="version-stack"'), '清单行应上下叠放排期版本');
  assert.ok(js.includes("(o.schedules || []).map(s => (s.version || '').trim())"), '详情应从排期去重取版本');
  assert.ok(js.includes('detail-schedule-versions'), '详情应渲染排期版本');
  assert.equal((js.match(/colspan="11"/g) || []).length, 2, '空态与分组行 colspan 应同步为 11');
});

// ------------------------------------------------------------------
// BG. 全局界面统一：设计令牌、断点与表格平铺
// ------------------------------------------------------------------
test('BG. 全局界面统一', '色彩收敛为语义令牌，断点统一为三档', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  const root = css.match(/:root\{([\s\S]*?)\}/)[1];
  const tokens = [...root.matchAll(/(--[a-z0-9-]+)\s*:/g)].map(m => m[1]);
  assert.ok(tokens.length >= 20 && tokens.length <= 60, '设计令牌应成体系且不过度膨胀');
  const body = css.replace(/:root\{[\s\S]*?\}/, '');
  assert.doesNotMatch(body, /#[0-9a-fA-F]{3,6}/, '业务规则不应残留硬编码色值');
  assert.ok((body.match(/var\(--/g) || []).length >= 200, '主要色值应引用设计令牌');
  const breakpoints = [...css.matchAll(/@media\(max-width:(\d+)px\)/g)].map(m => +m[1]);
  assert.deepEqual([...new Set(breakpoints)].sort((a, b) => b - a), [1320, 900, 720], '断点应统一为三档');
  assert.equal((css.match(/!important/g) || []).length, 2, '仅保留表单内联校验覆盖行内样式所需的 !important');
});
test('BG. 全局界面统一', '四个主要列表统一平铺且无最小宽度约束', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const rules = parseCss(css);
  assert.equal(cssDecl(rules, '.table-container table', 'table-layout'), 'fixed');
  assert.equal(cssDecl(rules, '.table-container table', 'width'), '100%');
  assert.doesNotMatch(css, /table-container table\{min-width/);
  for (const id of ['orders-table', 'sq-table', 'ledgers-table', 'drilldown-table']) {
    assert.ok(html.includes(`id="${id}"`), '缺少列表：' + id);
  }
  for (const id of ['orders-table', 'sq-table', 'ledgers-table']) {
    const start = html.indexOf(`id="${id}"`);
    const table = html.slice(start, html.indexOf('</table>', start));
    const cols = [...table.matchAll(/<col style="width:([\d.]+)%">/g)].map(m => parseFloat(m[1]));
    assert.ok(cols.length > 0 && Math.abs(cols.reduce((a, b) => a + b, 0) - 100) < 0.01, id + ' 列宽应合计 100%');
  }
});

// ------------------------------------------------------------------
// BH. 前端架构收敛：请求层、弹窗管理器与模块注册表
// ------------------------------------------------------------------
const FRONTEND_JS = [
  'public/js/app.js', 'public/js/api.js', 'public/js/components.js',
  ...fs.readdirSync(path.join(ROOT, 'public', 'js', 'features')).map(f => 'public/js/features/' + f),
  ...fs.readdirSync(path.join(ROOT, 'public', 'js', 'pages')).map(f => 'public/js/pages/' + f)
];
test('BH. 前端架构收敛', '请求层统一收敛至 api.js，移除 fetch 全局补丁', () => {
  const api = fs.readFileSync(path.join(ROOT, 'public', 'js', 'api.js'), 'utf8');
  for (const fn of ['apiFetch', 'api', 'apiRaw', 'shouldRedirectOn401']) {
    assert.ok(new RegExp('(async )?function ' + fn + '\\(').test(api), '缺少请求层函数：' + fn);
  }
  assert.doesNotMatch(api, /window\.fetch\s*=/, '不应再 monkey-patch window.fetch');
  for (const f of FRONTEND_JS.filter(x => x !== 'public/js/api.js')) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(src, /\bfetch\(/, f + ' 应通过 api/apiRaw/apiFetch 发请求');
  }
});
test('BH. 前端架构收敛', '统一弹窗管理器提供 Esc、焦点与确认弹窗', () => {
  const modal = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'modal.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  for (const fn of ['openModal', 'closeModal', 'closeAllModals', 'confirmDialog', 'ModalManager']) {
    assert.ok(modal.includes(fn), '弹窗管理器缺少：' + fn);
  }
  for (const token of ["e.key === 'Escape'", 'aria-modal', '_returnFocus', 'closeHooks']) {
    assert.ok(modal.includes(token), '弹窗管理器缺少能力：' + token);
  }
  assert.ok(html.includes('id="confirm-modal"'), '应提供统一确认弹窗');
  assert.ok(html.includes('/js/features/modal.js'), '应加载弹窗管理器');
  const api = fs.readFileSync(path.join(ROOT, 'public', 'js', 'api.js'), 'utf8');
  assert.doesNotMatch(api, /function openModal|function closeModal/, 'api.js 不应再分散实现弹窗');
  for (const f of FRONTEND_JS.filter(x => x.includes('/pages/'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), 'utf8'), /(?<!confirmDialog)\bconfirm\(/,
      f + ' 不应再使用原生 confirm');
  }
});
test('BH. 前端架构收敛', '144 个全局赋值收敛为单一模块注册表', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.ok(app.includes('const MODULES = {'), '应有按模块分组的导出注册表');
  assert.ok(app.includes('window.App = App'), '应有单一全局命名空间');
  assert.doesNotMatch(app, /^window\.(?!App\b)[A-Za-z0-9_]+\s*=/m, '不应再有散落的 window.xxx = xxx');
  assert.doesNotMatch(app, /Object\.assign\(window/, '事件改为委托后不再需要全局兼容桥');
  const registry = app.slice(app.indexOf('const MODULES ='), app.indexOf('const App ='));
  const names = new Set([...registry.matchAll(/\b([A-Za-z][A-Za-z0-9_]*)\b/g)].map(m => m[1]));
  assert.ok(names.size >= 140, '注册表应覆盖原有导出规模');
  assertAppExports(app, ['openModal', 'confirmDialog', 'apiFetch', 'loadOrders', 'navigate']);
});

// ------------------------------------------------------------------
// BI. 事件委托：消除内联事件属性
// ------------------------------------------------------------------
test('BI. 事件委托', '全站无内联事件属性且动作均已在注册表登记', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  const registry = app.slice(app.indexOf('const MODULES ='), app.indexOf('const App ='));
  const exports = new Set([...registry.matchAll(/\b([A-Za-z][A-Za-z0-9_]*)\b/g)].map(m => m[1]));
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  let total = 0;
  for (const f of ['public/index.html', ...FRONTEND_JS]) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(src, /\bon(?:click|change|keydown|input|dragstart|dragover|drop|dragend|mouseover|mouseout|submit)="/,
      f + ' 不应残留内联事件属性');
    for (const m of src.matchAll(/data-action="([A-Za-z][A-Za-z0-9_ ]*)"/g)) {
      m[1].trim().split(/\s+/).forEach(name => {
        assert.ok(exports.has(name), f + ' 的 data-action 未注册：' + name);
        total++;
      });
    }
  }
  assert.ok(total >= 250, '应有足量动作迁入委托：' + total);
  assert.ok(html.includes('/js/features/actions.js'), '应加载统一事件委托模块');
});
test('BI. 事件委托', '委托器支持占位参数、按键过滤与多事件映射', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'actions.js'), 'utf8');
  for (const token of ['@el', '@event', '@checked', '@value:', '@attr:', 'data-key',
    'onList.indexOf(type)', 'JSON.parse', 'ActionDispatcher']) {
    assert.ok(src.includes(token), '委托器缺少能力：' + token);
  }
  // 用纯函数语义验证参数解析不依赖浏览器
  const vm = require('vm');
  const ctx = { document: { addEventListener() {}, getElementById: id => id === 'x' ? { value: 'V1' } : null }, App: {} };
  vm.runInNewContext(src + '\nthis.ActionDispatcher = ActionDispatcher;', ctx);
  const calls = [];
  ctx.App.toggle = (...args) => calls.push(args);
  const el = {
    dataset: { action: 'toggle', args: '[1,"@el","@checked","@value:x","@attr:data-dept"]' },
    checked: true,
    getAttribute: k => k === 'data-dept' ? '研发部' : null
  };
  const ev = { target: { closest: () => el }, key: 'Enter' };
  ctx.ActionDispatcher.dispatch(ev, 'click');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 1);
  assert.equal(calls[0][1], el);
  assert.equal(calls[0][2], true);
  assert.equal(calls[0][3], 'V1');
  assert.equal(calls[0][4], '研发部');
});

// ------------------------------------------------------------------
// BJ. P1 加固：参数转义、委托器健壮性与弹窗可访问性
// ------------------------------------------------------------------
test('BJ. P1 加固', 'actionAttrs 统一转义参数且字符串参数不再裸拼进 data-args', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'actions.js'), 'utf8');
  assert.ok(src.includes('function actionAttrs('), '应提供 actionAttrs 统一生成动作属性');
  const vm = require('vm');
  const ctx = {
    esc: s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    document: { addEventListener() {} }
  };
  vm.runInNewContext(src, ctx);
  const attrs = ctx.actionAttrs('demo', 'a"b&c', 1, '@el');
  assert.match(attrs, /^data-action="demo" data-args="/, '应生成 data-action 与双引号包裹的 data-args');
  assert.ok(attrs.includes('&quot;') && !attrs.includes('"a"'), '参数中的引号必须 HTML 转义');
  const raw = attrs.match(/data-args="([^"]*)"/)[1];
  const decoded = raw.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  assert.deepEqual(JSON.parse(decoded), ['a"b&c', 1, '@el'], '解码后应还原原始参数');
  for (const f of ['public/js/pages/orders.js', 'public/js/pages/config.js']) {
    const s = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(s, /data-args='\["\$\{/, f + ' 不应把字符串插值裸拼进 data-args');
    assert.ok(s.includes('actionAttrs('), f + ' 应使用 actionAttrs 生成动态动作参数');
  }
});
test('BJ. P1 加固', '委托器捕获同步与异步动作异常并提示', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'actions.js'), 'utf8');
  const vm = require('vm');
  const toasts = [];
  const ctx = {
    esc: s => String(s),
    showToast: (m, t) => toasts.push([m, t]),
    document: { addEventListener() {}, getElementById: () => null },
    App: {
      boom: () => { throw new Error('同步失败'); },
      reject: () => Promise.reject(new Error('异步失败'))
    }
  };
  vm.runInNewContext(src + '\nthis.ActionDispatcher = ActionDispatcher;', ctx);
  const el = { dataset: { action: 'boom' }, tagName: 'BUTTON' };
  ctx.ActionDispatcher.dispatch({ target: { closest: () => el } }, 'click');
  el.dataset.action = 'reject';
  ctx.ActionDispatcher.dispatch({ target: { closest: () => el } }, 'click');
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(toasts, [['同步失败', 'error'], ['异步失败', 'error']], '同步/异步异常都应转为错误提示');
});
test('BJ. P1 加固', '非原生控件可键盘激活且具备 role 与 tabindex', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'actions.js'), 'utf8');
  const vm = require('vm');
  const listeners = {};
  const calls = [];
  const ctx = {
    esc: s => String(s),
    showToast() {},
    document: { addEventListener: (type, fn) => { listeners[type] = fn; }, getElementById: () => null },
    App: { go: (arg) => calls.push(arg) }
  };
  vm.runInNewContext(src + '\nthis.ActionDispatcher = ActionDispatcher;', ctx);
  ctx.ActionDispatcher.init();
  let prevented = 0;
  const divEl = { dataset: { action: 'go', args: '["x"]' }, tagName: 'DIV' };
  listeners.keydown({ key: 'Enter', target: { closest: () => divEl }, preventDefault: () => prevented++ });
  listeners.keydown({ key: ' ', target: { closest: () => divEl }, preventDefault: () => prevented++ });
  assert.deepEqual(calls, ['x', 'x'], 'Enter/空格应触发点击型动作');
  assert.equal(prevented, 2, '应阻止空格滚动等默认行为');
  calls.length = 0;
  const btnEl = { dataset: { action: 'go', args: '["y"]' }, tagName: 'BUTTON' };
  listeners.keydown({ key: 'Enter', target: { closest: () => btnEl }, preventDefault: () => prevented++ });
  assert.deepEqual(calls, [], '原生按钮由浏览器自行触发，委托器不重复触发');

  let total = 0;
  for (const f of ['public/index.html', ...FRONTEND_JS]) {
    const s = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const m of s.matchAll(/<([a-zA-Z0-9]+)\b[^>]*data-action="[^"]*"[^>]*>/g)) {
      if (!['div', 'span', 'tr'].includes(m[1].toLowerCase())) continue;
      total++;
      assert.ok(/role="(button|option)"/.test(m[0]) && /tabindex="0"/.test(m[0]),
        f + ' 可点击非原生控件应带 role="button" 与 tabindex="0"');
    }
  }
  assert.ok(total >= 50, '应覆盖全部可点击非原生控件：' + total);
});
test('BJ. P1 加固', '弹窗补充 dialog 语义、标题关联与 Tab 焦点圈定', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'features', 'modal.js'), 'utf8');
  for (const token of ["'role', 'dialog'", 'aria-labelledby', "aria-label", 'aria-modal',
    "e.key !== 'Tab'", 'shiftKey', 'getFocusable', 'handleKeydown', 'topEl.contains(active)']) {
    assert.ok(src.includes(token), '弹窗管理器缺少可访问性能力：' + token);
  }
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  assert.ok(css.includes('[data-action]:focus-visible'), '应有统一键盘焦点样式');

  const vm = require('vm');
  const attrs = {};
  const focused = [];
  const mkBtn = name => ({ offsetParent: 1, getClientRects: () => [1], focus: () => focused.push(name) });
  const btnA = mkBtn('first'), btnB = mkBtn('last');
  const title = { id: '' };
  const modal = {
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    style: {},
    dataset: {},
    setAttribute(k, v) { attrs[k] = v; },
    removeAttribute(k) { delete attrs[k]; },
    getAttribute(k) { return attrs[k]; },
    querySelector: sel => sel.includes('h3') ? title : null,
    querySelectorAll: () => [btnA, btnB],
    contains: node => node === btnA || node === btnB
  };
  const listeners = {};
  const ctx = {
    window: { confirm: () => true },
    setTimeout: fn => fn(),
    document: {
      activeElement: null,
      getElementById: id => id === 'm' ? modal : null,
      querySelectorAll: () => [],
      addEventListener: (t, fn) => { listeners[t] = fn; },
      contains: () => true
    }
  };
  vm.runInNewContext(src + '\nthis.ModalManager = ModalManager;', ctx);
  ctx.ModalManager.init();
  ctx.ModalManager.open('m');
  assert.equal(attrs.role, 'dialog');
  assert.equal(attrs['aria-modal'], 'true');
  assert.equal(attrs['aria-labelledby'], 'm-title');
  assert.equal(title.id, 'm-title');
  assert.deepEqual(focused, ['first'], '打开时应聚焦首个可聚焦元素');
  let prevented = 0;
  ctx.document.activeElement = btnB;
  listeners.keydown({ key: 'Tab', shiftKey: false, preventDefault: () => prevented++ });
  assert.equal(prevented, 1, 'Tab 到最后一个元素应循环回首个');
  assert.equal(focused[focused.length - 1], 'first');
  ctx.document.activeElement = btnA;
  listeners.keydown({ key: 'Tab', shiftKey: true, preventDefault: () => prevented++ });
  assert.equal(focused[focused.length - 1], 'last', 'Shift+Tab 在首个元素应循环到末尾');
  listeners.keydown({ key: 'Escape', preventDefault: () => {} });
  assert.equal(modal.classList.contains('open'), false, 'Esc 应关闭顶层弹窗');
});

// ------------------------------------------------------------------
(async () => {
  let passed = 0, failed = 0;
  console.log('我的工作平台 — 自动化回归测试\n');
  await setup();
  for (const [group, list] of groups) {
    console.log(`── ${group} ──`);
    for (const c of list) {
      try { await c.fn(); console.log('  ✅ ' + c.name); passed++; }
      catch (e) { console.log('  ❌ ' + c.name + '\n     ' + e.message); failed++; }
    }
  }
  await teardown();
  console.log(`\n结果：${passed} 通过 / ${failed} 失败 / 共 ${passed + failed} 项`);
  process.exit(failed ? 1 : 0);
})().catch(async e => {
  console.error('测试框架异常:', e);
  await teardown().catch(() => {});
  process.exit(1);
});
