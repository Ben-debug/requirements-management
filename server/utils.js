/**
 * 通用工具函数
 * 从 server/index.js 中提取的跨模块共用函数
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const xlsx = require('xlsx');
const paths = require('./paths');
const config = require('./config');

/** 数字补零 */
/** 归一化标签：接受 JSON 数组、逗号分隔字符串或数组，去空去重 */
function normalizeTags(raw) {
  let arr = raw;
  if (typeof arr === 'string') {
    const s = arr.trim();
    if (!s) return [];
    if (s.startsWith('[')) {
      try { arr = JSON.parse(s); } catch (e) { arr = s.split(/[,，]/); }
    } else {
      arr = s.split(/[,，]/);
    }
  }
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const v = String(item == null ? '' : item).trim();
    if (v && !seen.has(v)) { seen.add(v); out.push(v); }
  }
  return out;
}

/** 标签统一序列化为 JSON 数组字符串 */
function tagsToJson(raw) { return JSON.stringify(normalizeTags(raw)); }

/** SQL 片段：按标签精确匹配；对历史脏数据做 json_valid 容错 */
function tagEqualsSql(column) {
  return `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${column}) THEN ${column} ELSE '[]' END) WHERE value = ?)`;
}

/** 查询参数多值归一化：兼容重复参数（数组）与逗号分隔串，去空去重 */
function queryValues(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(/[,，]/);
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const v = String(item == null ? '' : item).trim();
    if (v && !seen.has(v)) { seen.add(v); out.push(v); }
  }
  return out;
}

function firstQueryValue(raw) {
  return Array.isArray(raw) ? raw[0] : raw;
}

/**
 * 需求单列表与筛选导出的公共 WHERE 条件构造
 * 同字段多选为 OR（整体加括号），跨字段为 AND；兼容单值与逗号分隔
 * 返回 { whereSql, params }，whereSql 不含 WHERE 关键字
 */
function buildOrderFilterWhere(query) {
  const q = query || {};
  const clauses = [];
  const params = [];

  const depts = queryValues(q.department);
  if (depts.length) {
    const names = [...new Set(depts.flatMap(d => config.expandNames('department', d)))];
    if (names.length) {
      clauses.push(`department IN (${names.map(() => '?').join(',')})`);
      params.push(...names);
    } else {
      clauses.push('1=0');
    }
  }

  const keyword = firstQueryValue(q.keyword);
  if (keyword) {
    // 与全局搜索保持一致的字段范围，便于「查看全部结果」跳转后看到完整匹配集
    const k = `%${keyword}%`;
    clauses.push('(order_number LIKE ? OR name LIKE ? OR proposer LIKE ? OR department LIKE ? OR EXISTS (SELECT 1 FROM requirement_points rp WHERE rp.order_id=requirement_orders.id AND (rp.description LIKE ? OR rp.point_number LIKE ?)))');
    params.push(k, k, k, k, k, k);
  }

  const tags = queryValues(q.tag);
  if (tags.length) {
    clauses.push(`(${tags.map(t => { params.push(t); return tagEqualsSql('requirement_orders.tags'); }).join(' OR ')})`);
  }

  const dateFrom = firstQueryValue(q.date_from);
  const dateTo = firstQueryValue(q.date_to);
  if (dateFrom) { clauses.push('propose_date >= ?'); params.push(dateFrom); }
  if (dateTo) { clauses.push('propose_date <= ?'); params.push(dateTo); }

  const isProject = firstQueryValue(q.is_project);
  if (isProject === '1') {
    clauses.push('EXISTS (SELECT 1 FROM ccb_schedules cs JOIN requirement_points rp ON cs.point_id=rp.id WHERE rp.order_id=requirement_orders.id AND cs.is_project=1)');
  } else if (isProject === '0') {
    clauses.push('NOT EXISTS (SELECT 1 FROM ccb_schedules cs JOIN requirement_points rp ON cs.point_id=rp.id WHERE rp.order_id=requirement_orders.id AND cs.is_project=1)');
  }

  const hasSchedule = 'EXISTS (SELECT 1 FROM ccb_schedules cs JOIN requirement_points rp ON cs.point_id=rp.id WHERE rp.order_id=requirement_orders.id)';
  const schedMap = {
    '1': hasSchedule,
    '2': `${hasSchedule} AND EXISTS (SELECT 1 FROM requirement_points rp WHERE rp.order_id=requirement_orders.id AND NOT EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.point_id=rp.id))`,
    '0': `NOT ${hasSchedule}`
  };
  const schedParts = [...new Set(queryValues(q.is_scheduled).map(v => schedMap[v]).filter(Boolean))];
  if (schedParts.length) clauses.push(`(${schedParts.join(' OR ')})`);

  const meetings = queryValues(q.meeting_name);
  if (meetings.length) {
    const meetingParts = meetings.map(m => {
      if (m === '-') {
        // 兜底会议名 '-' 用精确匹配，避免 LIKE '%-' 命中所有含连字符的会议
        return "EXISTS (SELECT 1 FROM ccb_schedules cs JOIN ccb_meetings cm ON cs.meeting_id=cm.id WHERE cs.order_id=requirement_orders.id AND cm.meeting_name = '-')";
      }
      params.push(`%${m}%`);
      return 'EXISTS (SELECT 1 FROM ccb_schedules cs JOIN ccb_meetings cm ON cs.meeting_id=cm.id WHERE cs.order_id=requirement_orders.id AND cm.meeting_name LIKE ?)';
    });
    clauses.push(`(${meetingParts.join(' OR ')})`);
  }

  return { whereSql: clauses.join(' AND '), params };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 直接以内存缓冲下发 xlsx：省去临时文件写入与延迟清理，并发导出互不影响 */
function sendWorkbook(res, wb, fileName) {
  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  res.send(buf);
}

/**
 * 按 id 列表分块查询，避免 IN 参数过多触发 SQLite 变量上限；SQL 中用 __IDS__ 占位
 */
function selectByIn(db, sql, ids, chunkSize = 500) {
  const rows = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    rows.push(...db.prepare(sql.replace('__IDS__', placeholders)).all(...chunk));
  }
  return rows;
}

/**
 * 日期统一格式化：支持 2026/6/11、2026-6-11、20260611 → 2026-06-11
 * 兼容 Excel M/D/YY 和 Excel 序列号格式
 */
function normalizeDate(v) {
  if (!v) return '';
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  let m = s.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})$/);
  if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // 兼容 Excel M/D/YY 或 M/D/YYYY 格式
  m = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})$/);
  if (m) {
    let y = parseInt(m[3]);
    if (y < 100) y += y < 50 ? 2000 : 1900;
    return `${y}-${pad2(parseInt(m[1]))}-${pad2(parseInt(m[2]))}`;
  }
  // 兼容 Excel 序列号（如 46185 → 2026-06-12）
  const num = Number(v);
  if (!isNaN(num) && num > 1 && num < 200000) {
    const d = new Date((num - 25569) * 86400000);
    if (!isNaN(d.getTime())) return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  return s;
}

const MAX_PAGE_SIZE = 500;

/** 分页参数归一：非法值回退默认，超出上限截断（避免 LIMIT -1 全表返回或 NaN 触发 SQL 报错） */
function normalizePaging(page, pageSize, defaultSize = 20) {
  const p = Number.parseInt(page, 10);
  const ps = Number.parseInt(pageSize, 10);
  return {
    page: Number.isFinite(p) && p > 0 ? p : 1,
    pageSize: Number.isFinite(ps) && ps > 0 ? Math.min(ps, MAX_PAGE_SIZE) : defaultSize
  };
}

/**
 * 分页查询辅助
 * @param {string} sql - 完整查询 SQL（不含 LIMIT/OFFSET）
 * @param {any[]} params - SQL 参数
 * @param {number} page - 页码（从 1 开始）
 * @param {number} pageSize - 每页条数
 * @returns {{ items, total, page, pageSize, totalPages }}
 */
function paginate(sql, params, page, pageSize) {
  const { getDatabase } = require('./database');
  const db = getDatabase();
  const pg = normalizePaging(page, pageSize);
  const countSql = `SELECT COUNT(*) as total FROM (${sql})`;
  const total = db.prepare(countSql).get(...params).total;
  const offset = (pg.page - 1) * pg.pageSize;
  const items = db.prepare(`${sql} LIMIT ? OFFSET ?`).all(...params, pg.pageSize, offset);
  return { items, total, page: pg.page, pageSize: pg.pageSize, totalPages: Math.ceil(total / pg.pageSize) };
}

/**
 * 递归遍历目录，返回所有文件的完整路径数组
 * 使用 withFileTypes 避免跟随符号链接造成死循环；单个条目异常只跳过，不让整次扫描失败
 */
function walkDir(dir, maxDepth = 32) {
  const results = [];
  if (maxDepth < 0) return results;
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return results; }
  for (const entry of list) {
    const fullPath = path.join(dir, entry.name);
    try {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) results.push(...walkDir(fullPath, maxDepth - 1));
      else if (entry.isFile()) results.push(fullPath);
    } catch (e) { /* 跳过无法访问的条目 */ }
  }
  return results;
}

/** walkDir 的异步版本：扫描期间让出事件循环，避免局域网多人操作时界面卡顿 */
async function walkDirAsync(dir, maxDepth = 32) {
  const results = [];
  if (maxDepth < 0) return results;
  let list;
  try { list = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { return results; }
  for (const entry of list) {
    const fullPath = path.join(dir, entry.name);
    try {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) results.push(...await walkDirAsync(fullPath, maxDepth - 1));
      else if (entry.isFile()) results.push(fullPath);
    } catch (e) { /* 跳过无法访问的条目 */ }
  }
  return results;
}

/**
 * 在目录内生成不冲突的文件路径：name.ext → name(1).ext → name(2).ext …
 * @param {string} dir 目标目录
 * @param {string} fileName 初始候选文件名
 * @param {string} [baseName] 冲突时用于加序号的基础文件名，默认与 fileName 相同
 */
function uniqueFilePath(dir, fileName, baseName = fileName) {
  let candidate = path.join(dir, fileName);
  if (!fs.existsSync(candidate)) return candidate;
  const ext = path.extname(baseName);
  const base = path.basename(baseName, ext);
  let counter = 1;
  do {
    candidate = path.join(dir, `${base}(${counter++})${ext}`);
  } while (fs.existsSync(candidate));
  return candidate;
}

/**
 * 移动文件：优先 rename（原子、同卷快），跨卷时回退为复制后删除，
 * 避免自定义上传目录与回收站不在同一分区时抛 EXDEV
 */
function moveFile(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
  }
}

/**
 * 修正文件名编码（latin1 → utf8）
 */
function encodeName(name) {
  try { return Buffer.from(name, 'latin1').toString('utf8'); } catch (e) { return name; }
}

/** 浏览器可原生内联渲染的类型；其余类型即使 inline 也会被浏览器下载 */
const PREVIEW_MIME = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.txt': 'text/plain; charset=utf-8'
};

/**
 * 在浏览器中内联打开文件；浏览器无法渲染的类型回退为附件下载
 * @returns {boolean} 是否走的内联预览
 */
function sendFileInline(res, filePath, fileName) {
  const mime = PREVIEW_MIME[path.extname(filePath).toLowerCase()];
  if (!mime) { res.download(filePath, fileName); return false; }
  res.sendFile(path.resolve(filePath), {
    headers: {
      'Content-Type': mime,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      'X-Content-Type-Options': 'nosniff'
    }
  });
  return true;
}

/** 判断请求是否来自服务器本机（含通过本机局域网 IP 访问） */
function isLocalClient(req) {
  const raw = (req && req.socket && req.socket.remoteAddress) || '';
  const ip = raw.replace(/^::ffff:/, '');
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  const locals = new Set(['127.0.0.1', '::1']);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if (a && a.address) locals.add(a.address);
  }
  return locals.has(ip);
}

/** 允许被「打开目录」访问的根目录，防止任意路径被打开 */
function defaultAllowedRoots() {
  const config = require('./config');
  const roots = [paths.getUploadBaseDir(), paths.getDataDir()];
  for (const k of ['data_dir', 'flow_files_dir', 'meeting_files_dir', 'service_order_dir', 'spec_docs_dir']) {
    const v = config.getPath(k);
    if (v) roots.push(v);
  }
  return roots;
}

/** 在系统文件管理器中显示文件所在目录（只在服务器本机有意义） */
function revealInFolder(filePath) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const allowed = defaultAllowedRoots().map(r => path.resolve(r));
  if (!allowed.some(r => dir === r || dir.startsWith(r + path.sep))) {
    return { ok: false, message: '该目录不在允许的上传目录范围内' };
  }
  const { spawn } = require('child_process');
  const opts = { detached: true, stdio: 'ignore' };
  try {
    if (process.platform === 'win32') spawn('explorer.exe', ['/select,', resolved], opts).unref();
    else if (process.platform === 'darwin') spawn('open', ['-R', resolved], opts).unref();
    else spawn('xdg-open', [dir], opts).unref();
    return { ok: true, dir: dir };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

function htmlEscape(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * 把服务端错误打到 start.bat 启动窗口。
 * 只记录方法、无查询串的路径与错误摘要；不记录请求体、口令或令牌。
 */
function logApiError(req, err, label) {
  const method = (req && req.method) || 'API';
  const url = String((req && (req.originalUrl || req.url)) || '').split('?')[0];
  const time = new Date().toLocaleString('zh-CN', { hour12: false });
  const msg = err && err.message ? err.message : String(err || '未知错误');
  console.error(`[${time}] ${method} ${url} ${label}: ${msg}`);
}

function infoPage(title, bodyHtml) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${htmlEscape(title)}</title>
<style>body{margin:0;background:#f5f7fa;font:14px/1.6 -apple-system,"Microsoft YaHei",Arial,sans-serif;color:#333;display:flex;justify-content:center;padding:60px 20px}
.card{background:#fff;border:1px solid #e8e8e8;border-radius:8px;padding:26px 30px;max-width:640px;width:100%;box-shadow:0 2px 12px rgba(0,0,0,.06)}
h2{margin:0 0 14px;font-size:20px}p{margin:8px 0;color:#666}code{display:block;background:#f7f7f7;padding:10px 12px;border-radius:4px;word-break:break-all;font-size:12px;color:#555;margin:10px 0}</style></head>
<body><div class="card">${bodyHtml}</div></body></html>`;
}

/** 文件缺失时的友好提示页（替代裸 JSON） */
function sendFileMissing(res, fileName, filePath) {
  const body = `<h2>⚠️ 文件不存在</h2>
    <p>无法打开「${htmlEscape(fileName)}」。数据库记录指向的本地文件已不在磁盘上。</p>
    <p>记录中的本地路径：</p><code>${htmlEscape(filePath)}</code>
    <p>可能原因：文件被移动、删除，或该记录是历史遗留数据。请确认该路径，或重新上传文件。</p>`;
  return res.status(404).type('html').send(infoPage('文件不存在', body));
}

/**
 * 智能打开：
 *   可预览类型            → 浏览器内联打开
 *   不可预览 + 服务器本机 → 打开本地文件目录
 *   不可预览 + 远程访问   → 下载文件
 */
function handleFileOpen(req, res, filePath, fileName) {
  if (!fs.existsSync(filePath)) return sendFileMissing(res, fileName, filePath);
  if (PREVIEW_MIME[path.extname(filePath).toLowerCase()]) return sendFileInline(res, filePath, fileName);
  if (!isLocalClient(req)) return res.download(filePath, fileName);

  const r = revealInFolder(filePath);
  const body = r.ok
    ? `<h2>📂 已在服务器打开文件目录</h2>
       <p>「${htmlEscape(fileName)}」属于浏览器无法直接预览的类型，已在服务器本机的文件管理器中打开其所在目录。</p>
       <p>目录：</p><code>${htmlEscape(r.dir)}</code>
       <p>如需下载该文件，请使用页面上的「📥 下载」按钮。</p>`
    : `<h2>⚠️ 无法打开目录</h2><p>${htmlEscape(r.message)}</p><code>${htmlEscape(path.dirname(filePath))}</code>`;
  return res.type('html').send(infoPage(r.ok ? '已打开目录' : '无法打开目录', body));
}

module.exports = {
  normalizeTags, tagsToJson, tagEqualsSql, queryValues, buildOrderFilterWhere,
  pad2, normalizeDate, paginate, normalizePaging, selectByIn, sendWorkbook,
  walkDir, walkDirAsync, uniqueFilePath, moveFile, encodeName,
  PREVIEW_MIME, sendFileInline, isLocalClient, defaultAllowedRoots,
  revealInFolder, htmlEscape, logApiError, sendFileMissing, handleFileOpen
};
