/**
 * 应用升级执行器（独立进程）
 *
 * 由 /api/upgrade/apply 以 detached 方式启动；主服务退出后才替换文件，
 * 以规避 Windows 下无法覆盖正在运行程序的问题。负责：校验 → 原子替换 →
 * 落盘校验 → 写状态 → 脱离父进程重启；任一步失败则从备份回滚并重启旧版本。
 *
 * 用法：node server/apply-upgrade.js <dataDir/upgrade-plan.json>
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function waitForExit(pid, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    if (!pid) return resolve();
    const started = Date.now();
    const tick = () => {
      let alive = false;
      try { process.kill(pid, 0); alive = true; }
      catch (e) { alive = e.code === 'EPERM'; }
      if (!alive) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('等待主服务退出超时'));
      setTimeout(tick, 200);
    };
    tick();
  });
}

function listFiles(plan) {
  // manifest 自身与执行器不参与替换，避免运行中覆盖自己
  return Object.keys(plan.files || {})
    .filter(rel => rel !== 'manifest.json' && rel !== 'server/apply-upgrade.js');
}

function replaceFiles(plan) {
  for (const rel of listFiles(plan)) {
    const src = path.join(plan.packageDir, rel);
    const dst = path.join(plan.appRoot, rel);
    if (!fs.existsSync(src)) throw new Error(`升级包缺少文件：${rel}`);
    if (sha256(src) !== String(plan.files[rel]).toLowerCase()) throw new Error(`升级包文件校验失败：${rel}`);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const tmp = dst + '.upgrade-tmp';
    fs.copyFileSync(src, tmp);
    try {
      fs.renameSync(tmp, dst);
    } catch (e) {
      // Windows 上目标文件被短暂占用时，删除后再复制
      try { if (fs.existsSync(dst)) fs.unlinkSync(dst); } catch (e2) {}
      try { fs.renameSync(tmp, dst); }
      catch (e3) { fs.copyFileSync(tmp, dst); fs.unlinkSync(tmp); }
    }
  }
}

function verifyFiles(plan) {
  for (const rel of listFiles(plan)) {
    const fp = path.join(plan.appRoot, rel);
    if (!fs.existsSync(fp)) throw new Error(`落盘校验失败（缺少）：${rel}`);
    if (sha256(fp) !== String(plan.files[rel]).toLowerCase()) throw new Error(`落盘校验失败：${rel}`);
  }
}

function restore(plan) {
  for (const rel of listFiles(plan)) {
    const backup = path.join(plan.backupDir, rel);
    if (!fs.existsSync(backup)) continue;
    const dst = path.join(plan.appRoot, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(backup, dst);
  }
}

function restart(plan) {
  // 日志写到数据目录（planPath 所在目录），由 run() 注入
  const logFile = plan.logFile || path.join(require('os').tmpdir(), 'upgrade-restart.log');
  let out;
  try { out = fs.openSync(logFile, 'a'); } catch (e) { out = 'ignore'; }
  const opts = { cwd: plan.appRoot, detached: true, stdio: ['ignore', out, out] };
  let child;
  if (process.platform === 'win32') {
    child = spawn('cmd', ['/c', 'start', '', 'cmd', '/c', 'start.bat'], opts);
  } else {
    child = spawn(process.execPath, ['server/index.js'], opts);
  }
  child.unref();
}

async function run(planPath) {
  if (!planPath) throw new Error('缺少升级计划文件路径');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const dataDir = path.dirname(planPath);
  plan.logFile = path.join(dataDir, 'upgrade-restart.log');
  const stateFile = path.join(dataDir, 'upgrade-state.json');
  const lockFile = path.join(dataDir, 'upgrade.lock');
  const writeState = (status, message, extra = {}) => {
    fs.writeFileSync(stateFile, JSON.stringify({
      status, message, targetVersion: plan.targetVersion,
      updatedAt: new Date().toISOString(), ...extra
    }, null, 2));
  };
  const clearLock = () => { try { fs.unlinkSync(lockFile); } catch (e) {} };

  try {
    await waitForExit(plan.parentPid);
    writeState('applying', '正在替换程序文件');
    replaceFiles(plan);
    verifyFiles(plan);
    writeState('done', '升级完成，正在重启应用');
    clearLock();
    restart(plan);
  } catch (e) {
    const msg = e.message || String(e);
    writeState('failed', `升级失败：${msg}，已回滚并重启旧版本`, { issues: [msg] });
    try { restore(plan); } catch (e2) {}
    clearLock();
    restart(plan);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  run(process.argv[2]).catch(e => {
    console.error('升级执行器异常:', e);
    process.exit(1);
  });
}

module.exports = { sha256, waitForExit, replaceFiles, verifyFiles, restore, restart, run };
