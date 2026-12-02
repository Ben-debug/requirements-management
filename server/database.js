const path = require('path');
const fs = require('fs');
const { initDatabase } = require('./schema');
const paths = require('./paths');

let Database;
if (process.pkg) {
  // In pkg, load better-sqlite3 from filesystem (JS wrapper + native) alongside exe
  const pkgDir = path.dirname(process.execPath);
  const modDir = path.join(pkgDir, 'node_modules', 'better-sqlite3');
  Database = require(path.join(modDir, 'lib', 'database'));
} else {
  Database = require('better-sqlite3');
}

// Determine data directory - next to executable for pkg, or in project root
const DATA_DIR = paths.getDataDir();

// Allow custom data dir from main server (set via initDataDir)
let customDataDir = null;

function getDataDir() {
  return customDataDir || DATA_DIR;
}

function initDataDir(dir) {
  if (dir) customDataDir = dir;
}

let db;

/**
 * 重新打开数据库（用于 data_dir 热切换，无需重启服务）
 */
function reopenDatabase(newDir) {
  if (!newDir || newDir === getDataDir()) return;
  if (!fs.existsSync(newDir)) fs.mkdirSync(newDir, { recursive: true });
  // 迁移数据库文件到新路径
  const oldPath = path.join(getDataDir(), 'requirements.db');
  const newPath = path.join(newDir, 'requirements.db');
  if (!fs.existsSync(newPath) && fs.existsSync(oldPath)) {
    if (db) db.pragma('wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(oldPath, newPath);
    for (const ext of ['-wal', '-shm']) {
      const f = oldPath + ext;
      if (fs.existsSync(f)) fs.copyFileSync(f, newPath + ext);
    }
  }
  // 关闭旧连接
  if (db) { try { db.close(); } catch (e) {} db = null; }
  // 切换目录
  customDataDir = newDir;
  // 重新打开
  getDatabase();
}

function getDatabasePath() {
  return path.join(getDataDir(), 'requirements.db');
}

function getDatabase() {
  if (!db) {
    const dataDir = getDataDir();
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    db = new Database(getDatabasePath());
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    initDatabase(db);
  }
  return db;
}

/** 打开独立只读连接：用于源表检视，杜绝误写。文件不存在时返回 null。 */
function openReadonlyDatabase() {
  const dbPath = getDatabasePath();
  if (!fs.existsSync(dbPath)) return null;
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

module.exports = { getDatabase, getDatabasePath, openReadonlyDatabase, initDataDir, reopenDatabase };