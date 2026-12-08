/**
 * 我的工作平台 — 主入口
 *
 * 职责：Express 配置、目录初始化、路由注册、服务器启动
 * 路由逻辑已拆分到 server/routes/ 各模块
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const { initDataDir } = require('./database');
const config = require('./config');
const { errorHandler, fallbackHandler } = require('./middleware/error-handler');
const paths = require('./paths');

const app = express();
const PORT = 3000;

// ---- 基础中间件 ----
// 前后端同源，不需要 CORS；放开会让任意站点读取本机 API
app.use(express.json());

// ---- 目录路径解析 ----
// pkg 环境下 __dirname 指向虚拟快照路径，根目录解析统一由 paths.js 处理
const ROOT_DIR = paths.getRootDir();

// ---- 自定义 data 目录初始化与数据迁移 ----
// 引导记录放在安装目录根的 data-location.txt，不依赖 data\config.json，
// 这样即使安装目录的 data 文件夹被误删，也能找回真正的配置与口令。
let customDataDir = config.getPath('data_dir');
if (customDataDir) {
  config.setBootstrapDataDir(customDataDir);  // 旧版本用户首次启动时补写记录
} else {
  const recordedDir = config.getBootstrapDataDir();
  if (recordedDir && fs.existsSync(recordedDir)) {
    customDataDir = recordedDir;
    console.log(`已从 data-location.txt 恢复自定义数据目录: ${recordedDir}`);
  }
}
if (customDataDir) {
  initDataDir(customDataDir);
  if (!fs.existsSync(customDataDir)) fs.mkdirSync(customDataDir, { recursive: true });

  // 自动迁移旧 config.json
  const oldCfg = path.join(ROOT_DIR, 'data', 'config.json');
  const newCfg = path.join(customDataDir, 'config.json');
  if (!fs.existsSync(newCfg) && fs.existsSync(oldCfg)) {
    try { fs.copyFileSync(oldCfg, newCfg); console.log(`已迁移配置到: ${customDataDir}`); } catch (e) { console.error(`配置迁移失败: ${e.message}`); }
  }
  config.setConfigDir(customDataDir);

  // 自动迁移旧数据库
  const oldDb = path.join(ROOT_DIR, 'data', 'requirements.db');
  const newDb = path.join(customDataDir, 'requirements.db');
  if (!fs.existsSync(newDb) && fs.existsSync(oldDb)) {
    try {
      fs.copyFileSync(oldDb, newDb);
      for (const ext of ['-wal', '-shm']) {
        const f = oldDb + ext;
        if (fs.existsSync(f)) fs.copyFileSync(f, newDb + ext);
      }
      console.log(`已迁移数据库到: ${customDataDir}`);
    } catch (e) { console.error(`数据库迁移失败: ${e.message}`); }
  }
}

// ---- 访问鉴权（登录页 + 签名 Cookie 会话；Basic Auth 仅作脚本备用）----
// 必须挂在静态资源之前，否则首页和 JS/CSS 不受保护
const { authMiddleware } = require('./middleware/auth');
app.use(authMiddleware);
require('./routes/auth-routes')(app);

console.log('\n============================================');
console.log('  访问认证：已启用登录认证');
console.log('  登录地址: /login（首次使用请在登录页设置口令）');
console.log(`  局域网访问: http://<本机IP>:${PORT}`);
console.log('  修改口令: 登录后到「参数配置 → 访问口令」');
console.log('============================================\n');

// ---- 静态文件 ----
// 静态资源带 ?v= 版本号做缓存失效，可安全设置长缓存；ETag 用于协商缓存
app.use(express.static(path.join(ROOT_DIR, 'public'), { maxAge: '1h', etag: true, lastModified: true }));

// ---- 首页 ----
app.get('/', (req, res) => {
  res.sendFile(path.join(ROOT_DIR, 'public', 'index.html'));
});

// ---- 上传目录初始化（目录解析统一由 paths.js 提供）----
function ensureUploadDirs() {
  const dirs = [
    paths.getUploadBaseDir(), paths.getFlowFileDir(), paths.getMeetingFileDir(),
    paths.getServiceOrderDir(), paths.getSpecDocDir()
  ];
  dirs.forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });
}
ensureUploadDirs();

// ============================================================
// 路由注册
// ============================================================
require('./routes/dashboard')(app);
require('./routes/orders')(app);
require('./routes/meetings')(app);
require('./routes/schedules')(app);
require('./routes/files')(app);
require('./routes/specs')(app);
require('./routes/config-routes')(app);
require('./routes/ledgers')(app);
require('./routes/import-export')(app);
require('./routes/assessment')(app);
require('./routes/upgrade')(app);
require('./routes/backup-routes')(app);
require('./routes/db-inspect')(app);

// ============================================================
// 错误处理
// ============================================================
app.use(errorHandler);
app.use(fallbackHandler);

// ============================================================
// 启动服务器
// ============================================================
const server = app.listen(PORT, () => {
  console.log(`我的工作平台已启动: http://localhost:${PORT}`);
  // Auto-open browser
  setTimeout(() => {
    try {
      const url = `http://localhost:${PORT}`;
      const cp = require('child_process');
      if (process.platform === 'win32') cp.exec(`cmd /c start "" "${url}"`);
      else if (process.platform === 'darwin') cp.exec(`open "${url}"`);
      else cp.exec(`xdg-open "${url}"`);
    } catch (e) {}
  }, 500);
});

// 供应用升级等场景使用：先停止接收请求，再退出进程
app.locals.shutdown = (cb) => server.close(cb);

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n错误: 端口 ${PORT} 已被占用！`);
    console.error('请关闭占用该端口的程序后重试。');
    console.error(`\n如果浏览器已打开，请直接访问: http://localhost:${PORT}`);
    try {
      const cp = require('child_process');
      const url = `http://localhost:${PORT}`;
      if (process.platform === 'win32') cp.exec(`cmd /c start "" "${url}"`);
    } catch (e) {}
  } else {
    console.error('启动失败:', err.message);
  }
});
