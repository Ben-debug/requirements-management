/**
 * 应用升级路由
 * - 检查：只读解析 manifest、版本比较、文件白名单与 SHA-256 校验
 * - 触发：备份现有文件、生成升级计划、启动独立 helper 后优雅退出；helper 负责替换与重启
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { wrap } = require('../middleware/error-handler');
const config = require('../config');
const paths = require('../paths');
const { getDatabase } = require('../database');

const ROOT_DIRS = new Set(['server', 'public', 'scripts']);
const ROOT_FILES = new Set(['CHANGELOG.md', 'package.json', 'start.bat', 'upgrade.bat', 'manifest.json']);
const REQUIRED_FILES = ['package.json', 'public/index.html', 'server/routes/orders.js'];

function getDataDir() {
  return config.getPath('data_dir') || paths.getDataDir();
}
function lockFile() { return path.join(getDataDir(), 'upgrade.lock'); }
function stateFile() { return path.join(getDataDir(), 'upgrade-state.json'); }
function readJson(fp) { try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { return null; } }
function writeJson(fp, obj) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(obj, null, 2));
}
function isAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}
function stamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 清单内文件必须是升级包根目录下的相对路径，且落在允许的代码文件范围内 */
function isSafeRelative(rel) {
  const s = String(rel || '').replace(/\\/g, '/');
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.includes('\0')) return false;
  if (s.split('/').includes('..')) return false;
  if (s === 'manifest.json') return true;
  if (ROOT_FILES.has(s) || /^UPGRADE_[^/]+\.md$/.test(s)) return true;
  const parts = s.split('/');
  return ROOT_DIRS.has(parts[0]) && parts.length > 1;
}

function parseVersion(v) {
  const m = String(v || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareVersion(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function currentVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(paths.getRootDir(), 'package.json'), 'utf8')).version || '';
  } catch (e) { return ''; }
}

/** 只读检查升级包；返回 { error } 或 { data, files, pkgDir } */
function inspect(rawPath) {
  const p = String(rawPath || '').trim();
  if (!p) return { error: { status: 400, message: '请先选择升级包目录' } };
  const pkgDir = path.resolve(p);
  if (!fs.existsSync(pkgDir) || !fs.statSync(pkgDir).isDirectory()) {
    return { error: { status: 400, message: '目录不存在或不是文件夹' } };
  }
  if (pkgDir.split(path.sep).includes('node_modules')) {
    return { error: { status: 400, message: '不允许选择 node_modules 下的目录' } };
  }

  const manifestPath = path.join(pkgDir, 'manifest.json');
  const base = {
    path: pkgDir,
    currentVersion: currentVersion(),
    packageVersion: '', fromVersion: '', title: '', releasedAt: '', changelog: '',
    status: 'invalid', canUpgrade: false, compatible: false,
    fileCount: 0, verifiedFiles: 0, totalBytes: 0, issues: []
  };
  if (!fs.existsSync(manifestPath)) {
    return { data: { ...base, issues: ['缺少 manifest.json，无法识别为有效升级包'] }, files: {}, pkgDir };
  }

  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
  catch (e) { return { data: { ...base, issues: ['manifest.json 格式无效：' + e.message] }, files: {}, pkgDir }; }

  const issues = [];
  const data = {
    ...base,
    packageVersion: String(manifest.version || ''),
    fromVersion: String(manifest.from_version || ''),
    title: String(manifest.title || ''),
    releasedAt: String(manifest.released_at || ''),
    changelog: String(manifest.changelog || '')
  };
  const files = manifest.files && typeof manifest.files === 'object' && !Array.isArray(manifest.files) ? manifest.files : {};
  const names = Object.keys(files);
  data.fileCount = names.length;
  if (!names.length) issues.push('manifest.json 未声明任何升级文件');
  REQUIRED_FILES.forEach(f => { if (!names.includes(f)) issues.push(`清单缺少核心文件：${f}`); });

  names.forEach(rel => {
    if (!isSafeRelative(rel)) { issues.push(`非法文件路径：${rel}`); return; }
    if (rel === 'manifest.json') return;
    const fp = path.join(pkgDir, rel);
    if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) { issues.push(`缺少文件：${rel}`); return; }
    const expected = String(files[rel] || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expected)) { issues.push(`哈希格式无效：${rel}`); return; }
    if (sha256(fp) !== expected) { issues.push(`校验失败：${rel}`); return; }
    data.verifiedFiles++;
    data.totalBytes += fs.statSync(fp).size;
  });

  const cmp = compareVersion(data.packageVersion, data.currentVersion);
  data.compatible = !data.fromVersion || data.fromVersion === data.currentVersion;
  data.issues = issues;
  if (issues.length || !data.packageVersion || cmp === null) {
    data.status = 'invalid';
  } else if (cmp < 0) {
    data.status = 'older';
  } else if (cmp === 0) {
    data.status = 'same';
  } else if (!data.compatible) {
    data.status = 'incompatible';
  } else {
    data.status = 'ok';
    data.canUpgrade = true;
  }
  return { data, files, pkgDir };
}

module.exports = function (app) {
  // ---- 只读检查 ----
  app.post('/api/upgrade/check', wrap((req, res) => {
    const r = inspect(req.body && req.body.path);
    if (r.error) return res.status(r.error.status).json({ success: false, message: r.error.message });
    res.json({ success: true, data: r.data });
  }));

  // ---- 查看升级进度（helper 写入状态文件）----
  app.get('/api/upgrade/status', wrap((req, res) => {
    const s = readJson(stateFile()) || { status: 'idle', message: '', updatedAt: null };
    const lock = readJson(lockFile());
    res.json({
      success: true,
      data: {
        status: s.status || 'idle', message: s.message || '',
        targetVersion: s.targetVersion || '', updatedAt: s.updatedAt || null,
        issues: s.issues || [], locked: !!lock, running: !!lock && isAlive(lock.pid)
      }
    });
  }));

  // ---- 触发升级 ----
  app.post('/api/upgrade/apply', wrap((req, res) => {
    if (process.pkg) {
      return res.status(400).json({ success: false, message: '打包版（exe）不支持在线升级，请使用手工升级包' });
    }
    const lock = lockFile();
    if (fs.existsSync(lock)) {
      const l = readJson(lock);
      if (l && isAlive(l.pid)) return res.status(409).json({ success: false, message: '已有升级任务正在进行，请勿重复操作' });
      try { fs.unlinkSync(lock); } catch (e) {}
    }

    const r = inspect(req.body && req.body.path);
    if (r.error) return res.status(r.error.status).json({ success: false, message: r.error.message });
    if (r.data.status !== 'ok') {
      return res.status(400).json({ success: false, message: '升级包未通过检查，不能升级', data: r.data });
    }

    const appRoot = paths.getRootDir();
    const ts = stamp();
    const backupDir = path.join(getDataDir(), 'backups', 'upgrade-rollback-' + ts);
    const rels = Object.keys(r.files).filter(rel => rel !== 'manifest.json' && isSafeRelative(rel));
    for (const rel of rels) {
      const src = path.join(appRoot, rel);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(backupDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }

    const planPath = path.join(getDataDir(), 'upgrade-plan.json');
    const plan = {
      appRoot, packageDir: r.pkgDir, backupDir,
      targetVersion: r.data.packageVersion, fromVersion: r.data.currentVersion,
      files: r.files, parentPid: process.pid, createdAt: new Date().toISOString()
    };
    writeJson(planPath, plan);
    writeJson(lock, { pid: process.pid, createdAt: plan.createdAt });
    writeJson(stateFile(), {
      status: 'preparing', message: '升级已启动，服务即将重启',
      targetVersion: plan.targetVersion, updatedAt: plan.createdAt
    });

    try {
      getDatabase().prepare('INSERT INTO upgrade_logs (version,title,content) VALUES (?,?,?)')
        .run(plan.targetVersion, '应用升级已启动', `由 ${plan.fromVersion} 升级至 ${plan.targetVersion}；升级包：${plan.packageDir}`);
    } catch (e) {}

    const dryRun = !!req.app.locals.upgradeDryRun;
    if (!dryRun) {
      const helper = path.join(__dirname, '..', 'apply-upgrade.js');
      const child = spawn(process.execPath, [helper, planPath], {
        cwd: appRoot, detached: true, stdio: 'ignore'
      });
      child.unref();

      res.json({ success: true, message: '升级已启动，服务即将重启', data: { targetVersion: plan.targetVersion } });
      setTimeout(() => {
        const shutdown = req.app.locals.shutdown;
        if (shutdown) shutdown(() => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
      }, 600);
    } else {
      res.json({ success: true, message: '升级已准备（测试模式，不执行替换与重启）', data: { targetVersion: plan.targetVersion, planPath, backupDir } });
    }
  }));
};
