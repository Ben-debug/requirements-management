/**
 * 需求单 CRUD 路由
 * 需求单列表、详情、创建、更新、删除、文件扫描
 */
const { getDatabase } = require('../database');
const config = require('../config');
const { normalizeDate, paginate, walkDirAsync, selectByIn, normalizeTags, tagsToJson, tagEqualsSql } = require('../utils');
const { wrap } = require('../middleware/error-handler');
const path = require('path');
const fs = require('fs');
const { getFlowFileDir, getServiceOrderDir } = require('../paths');

module.exports = function (app) {


  // ---- 需求单列表（筛选 + 分页 + 分组 + 排期摘要） ----
  app.get('/api/orders', wrap((req, res) => {
      const db = getDatabase();
      const { page = 1, pageSize = 10, department, keyword, tag, date_from, date_to, is_project, is_scheduled, meeting_name, sort = 'created_at', order = 'desc', group_by } = req.query;
      // 筛选条件与排序分开拼装：汇总/分组查询要复用无 ORDER BY 的基础 SQL
      let baseSql = 'SELECT id, order_number, name, department, related_departments, proposer, propose_date, business_launch_date, status, tags, created_at, updated_at FROM requirement_orders WHERE 1=1';
      const params = [];
      if (department) {
        const names = config.expandNames('department', department);
        baseSql += ` AND department IN (${names.map(() => '?').join(',')})`;
        params.push(...names);
      }
      if (keyword) {
        // 与全局搜索保持一致的字段范围，便于「查看全部结果」跳转后看到完整匹配集
        const k = `%${keyword}%`;
        baseSql += ' AND (order_number LIKE ? OR name LIKE ? OR proposer LIKE ? OR department LIKE ? OR EXISTS (SELECT 1 FROM requirement_points rp WHERE rp.order_id=requirement_orders.id AND (rp.description LIKE ? OR rp.point_number LIKE ?)))';
        params.push(k, k, k, k, k, k);
      }
      if (tag) {
        baseSql += ` AND ${tagEqualsSql('requirement_orders.tags')}`;
        params.push(tag);
      }
      if (date_from) { baseSql += ' AND propose_date >= ?'; params.push(date_from); }
      if (date_to) { baseSql += ' AND propose_date <= ?'; params.push(date_to); }
      const hasSchedule = "EXISTS (SELECT 1 FROM ccb_schedules cs JOIN requirement_points rp ON cs.point_id=rp.id WHERE rp.order_id=requirement_orders.id)";
      if (is_project === '1') {
        baseSql += ` AND EXISTS (SELECT 1 FROM ccb_schedules cs JOIN requirement_points rp ON cs.point_id=rp.id WHERE rp.order_id=requirement_orders.id AND cs.is_project=1)`;
      } else if (is_project === '0') {
        baseSql += ` AND NOT EXISTS (SELECT 1 FROM ccb_schedules cs JOIN requirement_points rp ON cs.point_id=rp.id WHERE rp.order_id=requirement_orders.id AND cs.is_project=1)`;
      }
      if (is_scheduled === '1') {
        baseSql += ` AND ${hasSchedule}`;
      } else if (is_scheduled === '2') {
        // 部分排期：有排期，且仍存在未排期的需求点
        baseSql += ` AND ${hasSchedule} AND EXISTS (SELECT 1 FROM requirement_points rp WHERE rp.order_id=requirement_orders.id AND NOT EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.point_id=rp.id))`;
      } else if (is_scheduled === '0') {
        baseSql += ` AND NOT ${hasSchedule}`;
      }
      if (meeting_name) {
        // 兜底会议名 '-' 用精确匹配，避免 LIKE '%-' 命中所有含连字符的会议
        const exactFallback = meeting_name === '-';
        baseSql += ` AND EXISTS (SELECT 1 FROM ccb_schedules cs JOIN ccb_meetings cm ON cs.meeting_id=cm.id WHERE cs.order_id=requirement_orders.id AND cm.meeting_name ${exactFallback ? "= '-'" : 'LIKE ?'})`;
        if (!exactFallback) params.push(`%${meeting_name}%`);
      }
      // 排序白名单
      const sortFields = { 'created_at': 'created_at', 'order_number': 'order_number', 'propose_date': 'propose_date', 'department': 'department', 'name': 'name' };
      const sortCol = sortFields[sort] || 'created_at';
      const sortDir = order === 'asc' ? 'ASC' : 'DESC';
      const orderBy = sort === 'order_number'
        ? `SUBSTR(order_number, 1, 1) ${sortDir}, CAST(SUBSTR(order_number, 2) AS INTEGER) ${sortDir}`
        : `${sortCol} ${sortDir}`;
      const result = paginate(`${baseSql} ORDER BY ${orderBy}`, params, page, pageSize);

      // 汇总按全部筛选结果统计，不受分页与分组展示影响
      const querySummary = db.prepare(`SELECT
          COUNT(DISTINCT f.id) AS orders,
          COUNT(DISTINCT rp.id) AS points,
          COUNT(DISTINCT cs.point_id) AS scheduled,
          COUNT(DISTINCT CASE WHEN cs.is_project=1 THEN cs.id END) AS projects
        FROM (${baseSql}) f
        LEFT JOIN requirement_points rp ON rp.order_id=f.id
        LEFT JOIN ccb_schedules cs ON cs.point_id=rp.id`).get(...params);

      // 分组处理
      let grouped = null;
      if (group_by === 'department') {
        const allItems = db.prepare(`${baseSql} ORDER BY department, ${orderBy}`).all(...params);
        grouped = {};
        allItems.forEach(o => {
          const key = o.department || '未指定';
          if (!grouped[key]) grouped[key] = [];
          grouped[key].push(o);
        });
      }

      // 排期摘要
      const allIds = [...new Set([
        ...(result.items || []).map(o => o.id),
        ...(grouped ? Object.values(grouped).flat().map(o => o.id) : [])
      ])];
      const summary = getScheduleSummary(allIds, db);
      const enrich = (o) => {
        o.tags = normalizeTags(o.tags);
        o.schedule_summary = summary[o.id] || { total: 0, scheduled: 0 };
        return o;
      };
      result.items = result.items.map(enrich);
      if (grouped) {
        Object.keys(grouped).forEach(k => { grouped[k] = grouped[k].map(enrich); });
      }

      const departments = config.getCategory('department');
      const tags = config.getCategory('tag');
      const meetings = db.prepare('SELECT DISTINCT meeting_name FROM ccb_meetings ORDER BY meeting_name').all().map(m => m.meeting_name);
      res.json({ success: true, ...result, grouped, summary: querySummary, filters: { departments, meetings, tags } });
  }));

  // ---- 需求单详情 ----
  app.get('/api/orders/:id', wrap((req, res) => {
      const db = getDatabase();
      const order = db.prepare('SELECT * FROM requirement_orders WHERE id=?').get(req.params.id);
      if (!order) return res.status(404).json({ success: false });
      order.tags = normalizeTags(order.tags);
      const points = db.prepare('SELECT * FROM requirement_points WHERE order_id=? ORDER BY id').all(req.params.id);
      const files = db.prepare('SELECT * FROM flow_files WHERE order_id=? AND deleted_at IS NULL ORDER BY id').all(req.params.id);
      const schedules = db.prepare(`SELECT cs.*, cm.meeting_name, cm.meeting_date FROM ccb_schedules cs JOIN ccb_meetings cm ON cs.meeting_id=cm.id WHERE cs.order_id=?`).all(req.params.id);
      const schedByPoint = groupSchedulesByPoint(schedules);
      const pointsWithSchedule = points.map(p => attachSchedules(p, schedByPoint));
      res.json({ success: true, data: { ...order, points: pointsWithSchedule, files, schedules } });
  }));

  // ---- 文件自动扫描 / 刷新关联 ----
  app.get('/api/orders/:id/scan-files', wrap(async (req, res) => {
      const db = getDatabase();
      const orderId = parseInt(req.params.id);
      const order = db.prepare('SELECT id, order_number FROM requirement_orders WHERE id=?').get(orderId);
      if (!order) return res.status(404).json({ success: false, message: '需求单不存在' });

      // ---- 刷新模式：先清理已失效的记录（文件已被手动删除） ----
      let cleaned = 0;
      if (req.query.refresh === '1') {
        const staleRecords = db.prepare('SELECT id, file_path FROM flow_files WHERE order_id=? AND deleted_at IS NULL').all(orderId);
        const toDelete = staleRecords.filter(r => !fs.existsSync(r.file_path));
        if (toDelete.length) {
          const delStmt = db.prepare('DELETE FROM flow_files WHERE id=?');
          db.transaction(() => {
            for (const r of toDelete) { delStmt.run(r.id); }
          })();
          cleaned = toDelete.length;
        }
      }

      const existing = new Set(
        db.prepare('SELECT file_path FROM flow_files WHERE order_id=? AND deleted_at IS NULL').all(orderId).map(r => path.resolve(r.file_path))
      );
      const validSubBatches = new Set(
        db.prepare('SELECT DISTINCT sub_batch FROM requirement_points WHERE order_id=? AND sub_batch IS NOT NULL AND sub_batch != ?').all(orderId, '').map(r => r.sub_batch)
      );

      const discovered = [];
      const orderNum = order.order_number;

      // ---- 扫描服务单目录（任意文件类型、任意格式） ----
      const serviceDir = getServiceOrderDir();
      if (fs.existsSync(serviceDir)) {
        for (const filePath of await walkDirAsync(serviceDir)) {
          if (existing.has(path.resolve(filePath))) continue;
          const fileName = path.basename(filePath);
          const ext = path.extname(fileName).toLowerCase();
          let fileType, matchStr;
          const bracketEnd = fileName.indexOf('】');
          if (bracketEnd !== -1) {
            matchStr = fileName.substring(bracketEnd + 1);
            if (!matchStr.startsWith(orderNum)) continue;
            const typeMatch = fileName.match(/【([^】]+)】/);
            fileType = typeMatch ? typeMatch[1] : '未知';
          } else if (ext === '.pdf') {
            const nameWithoutExt = path.basename(fileName, ext);
            if (!nameWithoutExt.startsWith(orderNum)) continue;
            matchStr = nameWithoutExt;
            fileType = '需求服务单';
          } else {
            continue;
          }
          let subBatch = null;
          const restAfterOrder = matchStr.substring(orderNum.length);
          const subBatchMatch = restAfterOrder.match(/^-(\d+)-\s*/);
          if (subBatchMatch) {
            const extracted = subBatchMatch[1];
            if (validSubBatches.has(extracted)) subBatch = extracted;
          }
          discovered.push({ original_name: fileName, stored_name: fileName, file_path: filePath, file_type: fileType, sub_batch: subBatch });
        }
      }

      // ---- 扫描流转文件目录（仅 PDF，仅匹配指定文件类型） ----
      const flowDir = getFlowFileDir();
      if (fs.existsSync(flowDir)) {
        for (const filePath of await walkDirAsync(flowDir)) {
          if (existing.has(path.resolve(filePath))) continue;
          const fileName = path.basename(filePath);
          const ext = path.extname(fileName).toLowerCase();
          if (ext !== '.pdf') continue;

          // 必须严格以 【需求意向书及评估表】 或 【项目需求书】 开头
          const match = fileName.match(/^【(需求意向书及评估表|项目需求书)】(.+)$/);
          if (!match) continue;
          const fileType = match[1];
          const rest = match[2];
          // 文件名中 【类型】 之后必须紧跟需求单编号
          if (!rest.startsWith(orderNum)) continue;

          let subBatch = null;
          const restAfterOrder = rest.substring(orderNum.length);
          const subBatchMatch = restAfterOrder.match(/^-(\d+)-\s*/);
          if (subBatchMatch) {
            const extracted = subBatchMatch[1];
            if (validSubBatches.has(extracted)) subBatch = extracted;
          }
          discovered.push({ original_name: fileName, stored_name: fileName, file_path: filePath, file_type: fileType, sub_batch: subBatch });
        }
      }

      let count = 0;
      if (discovered.length) {
        const ins = db.prepare('INSERT OR IGNORE INTO flow_files (order_id, file_type, original_name, file_path, stored_name, sub_batch) VALUES (?,?,?,?,?,?)');
        db.transaction(() => {
          for (const f of discovered) { ins.run(orderId, f.file_type, f.original_name, f.file_path, f.stored_name, f.sub_batch); count++; }
        })();
      }
      res.json({ success: true, data: discovered, count, cleaned });
  }));

  // ---- 编号唯一性检查 ----
  app.get('/api/orders/check/:orderNumber', wrap((req, res) => {
      const db = getDatabase();
      res.json({ success: true, exists: !!db.prepare('SELECT id FROM requirement_orders WHERE order_number=?').get(req.params.orderNumber) });
  }));

  // ---- 创建需求单 ----
  app.post('/api/orders', wrap((req, res) => {
      const db = getDatabase();
      const { order_number, name, department, related_departments, proposer, propose_date, business_launch_date, background, tags } = req.body;
      if (!/^[A-Z]\d+$/.test(order_number)) return res.status(400).json({ success: false, message: '编号格式不正确（需大写字母开头+数字，如 A01）' });
      if (db.prepare('SELECT id FROM requirement_orders WHERE order_number=?').get(order_number)) return res.status(400).json({ success: false, message: '编号已存在' });
      const rds = related_departments ? (Array.isArray(related_departments) ? related_departments.join(',') : related_departments) : '';
      const nd = normalizeDate(propose_date);
      const tagsJson = tagsToJson(tags);
      const r = db.prepare('INSERT INTO requirement_orders (order_number,name,department,related_departments,proposer,propose_date,business_launch_date,background,tags) VALUES (?,?,?,?,?,?,?,?,?)').run(order_number, name, department, rds, proposer, nd, business_launch_date, background, tagsJson);
      res.json({ success: true, data: { id: r.lastInsertRowid } });
  }));

  // ---- 更新需求单 ----
  app.put('/api/orders/:id', wrap((req, res) => {
      const db = getDatabase();
      const { order_number, name, department, related_departments, proposer, propose_date, business_launch_date, background, tags } = req.body;
      if (order_number) {
        if (!/^[A-Z]\d+$/.test(order_number)) return res.status(400).json({ success: false, message: '编号格式不正确（需大写字母开头+数字，如 A01）' });
        const dup = db.prepare('SELECT id FROM requirement_orders WHERE order_number=? AND id!=?').get(order_number, req.params.id);
        if (dup) return res.status(400).json({ success: false, message: '该编号已被其他需求单使用' });
      }
      const rds = related_departments ? (Array.isArray(related_departments) ? related_departments.join(',') : related_departments) : '';
      const nd = normalizeDate(propose_date);
      const tagsJson = tagsToJson(tags);
      if (order_number) {
        db.prepare("UPDATE requirement_orders SET order_number=?,name=?,department=?,related_departments=?,proposer=?,propose_date=?,business_launch_date=?,background=?,tags=?,updated_at=datetime('now','localtime') WHERE id=?").run(order_number, name, department, rds, proposer, nd, business_launch_date, background, tagsJson, req.params.id);
      } else {
        db.prepare("UPDATE requirement_orders SET name=?,department=?,related_departments=?,proposer=?,propose_date=?,business_launch_date=?,background=?,tags=?,updated_at=datetime('now','localtime') WHERE id=?").run(name, department, rds, proposer, nd, business_launch_date, background, tagsJson, req.params.id);
      }
      res.json({ success: true });
  }));

  // ---- 删除需求单 ----
  app.delete('/api/orders/:id', wrap((req, res) => {
      const db = getDatabase();
      db.prepare('DELETE FROM requirement_orders WHERE id=?').run(req.params.id);
      res.json({ success: true });
  }));

  // ---- 需求点 ----
  app.post('/api/orders/:orderId/points', wrap((req, res) => {
      const db = getDatabase();
      const { description, sub_batch } = req.body;
      const order = db.prepare('SELECT order_number FROM requirement_orders WHERE id=?').get(req.params.orderId);
      if (!order) return res.status(404).json({ success: false, message: '需求单不存在' });
      const max = db.prepare("SELECT point_number FROM requirement_points WHERE order_id=? ORDER BY id DESC LIMIT 1").get(req.params.orderId);
      let seq = 1;
      if (max) { const m = max.point_number.match(/(\d{3})$/); seq = m ? parseInt(m[1]) + 1 : 1; }
      const pointNumber = `${order.order_number}${String(seq).padStart(3, '0')}`;
      const r = db.prepare('INSERT INTO requirement_points (order_id,point_number,description,sub_batch) VALUES (?,?,?,?)').run(req.params.orderId, pointNumber, description, sub_batch || null);
      res.json({ success: true, data: { id: r.lastInsertRowid, point_number: pointNumber } });
  }));

  app.put('/api/points/:id', wrap((req, res) => {
      const db = getDatabase();
      const { description, sub_batch } = req.body;
      db.prepare("UPDATE requirement_points SET description=?, sub_batch=?, updated_at=datetime('now','localtime') WHERE id=?").run(description, sub_batch || null, req.params.id);
      res.json({ success: true });
  }));

  app.delete('/api/points/:id', wrap((req, res) => {
      const db = getDatabase();
      db.prepare('DELETE FROM requirement_points WHERE id=?').run(req.params.id);
      res.json({ success: true });
  }));

  // ---- 搜索（保留在 orders 中，因为是对需求单的搜索） ----
  app.get('/api/search', wrap((req, res) => {
      const db = getDatabase();
      const kw = String(req.query.keyword || '').trim();
      if (!kw) return res.json({ success: true, data: [], total: 0, truncated: false });
      const like = `%${kw}%`;
      const where = 'ro.order_number LIKE ? OR ro.name LIKE ? OR ro.department LIKE ? OR ro.proposer LIKE ? OR rp.description LIKE ? OR rp.point_number LIKE ? OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(ro.tags) THEN ro.tags ELSE \'[]\' END) WHERE value LIKE ?)';
      const params = [like, like, like, like, like, like, like];
      // 先统计全量匹配数，供前端提示结果是否被 50 条上限截断
      const total = db.prepare(`SELECT COUNT(*) AS c FROM (SELECT DISTINCT ro.id FROM requirement_orders ro LEFT JOIN requirement_points rp ON ro.id=rp.order_id WHERE ${where})`).get(...params).c;
      // 限制结果条数，并批量取需求点/排期，避免每个订单各查两次（N+1）
      const orders = db.prepare(`SELECT DISTINCT ro.* FROM requirement_orders ro LEFT JOIN requirement_points rp ON ro.id=rp.order_id WHERE ${where} ORDER BY ro.created_at DESC LIMIT 50`).all(...params);
      if (!orders.length) return res.json({ success: true, data: [], total, truncated: total > 0 });
      const ids = orders.map(o => o.id);
      const ph = ids.map(() => '?').join(',');
      const lowerKw = kw.toLowerCase();
      const pointsByOrder = {}, matchedByOrder = {};
      for (const p of db.prepare(`SELECT * FROM requirement_points WHERE order_id IN (${ph}) ORDER BY point_number`).all(...ids)) {
        if (!pointsByOrder[p.order_id]) pointsByOrder[p.order_id] = [];
        pointsByOrder[p.order_id].push(p);
        if (String(p.description || '').toLowerCase().includes(lowerKw) || String(p.point_number || '').toLowerCase().includes(lowerKw)) {
          if (!matchedByOrder[p.order_id]) matchedByOrder[p.order_id] = [];
          matchedByOrder[p.order_id].push(p);
        }
      }
      const schedByOrder = {};
      for (const s of db.prepare(`SELECT cs.*, cm.meeting_name FROM ccb_schedules cs JOIN ccb_meetings cm ON cs.meeting_id=cm.id WHERE cs.order_id IN (${ph})`).all(...ids)) {
        if (!schedByOrder[s.order_id]) schedByOrder[s.order_id] = [];
        schedByOrder[s.order_id].push(s);
      }
      const allSchedules = Object.values(schedByOrder).flat();
      const schedByPoint = groupSchedulesByPoint(allSchedules);
      const result = orders.map(order => ({
        ...order,
        // 只回传命中的需求点，避免整单需求点淹没真正匹配项
        matchedPoints: (matchedByOrder[order.id] || []).map(p => attachSchedules(p, schedByPoint)),
        pointCount: (pointsByOrder[order.id] || []).length
      }));
      res.json({ success: true, data: result, total, truncated: total > orders.length });
  }));

};

/** 按需求点归集排期，供详情与搜索复用 */
function groupSchedulesByPoint(schedules) {
  const map = new Map();
  for (const s of schedules) {
    if (!map.has(s.point_id)) map.set(s.point_id, []);
    map.get(s.point_id).push(s);
  }
  return map;
}

/** 给需求点挂载全部排期；schedule_* 兼容字段仍取第一条 */
function attachSchedules(point, byPoint) {
  const list = byPoint.get(point.id) || [];
  const s = list[0];
  return {
    ...point,
    schedules: list,
    schedule_system: s ? s.system : point.system,
    schedule_version: s ? s.version : point.version,
    meeting_name: s ? s.meeting_name : null,
    meeting_date: s ? s.meeting_date : null,
    schedule_id: s ? s.id : null,
    meeting_id: s ? s.meeting_id : null,
    is_project: s ? s.is_project : 0,
    project_name: s ? s.project_name : null
  };
}

// ---- 排期摘要：按需求点去重，避免一点多排期导致计数虚高 ----
function getScheduleSummary(orderIds, db) {
  if (!orderIds.length) return {};
  const rows = selectByIn(db, `SELECT rp.order_id,
    COUNT(DISTINCT rp.id) as total,
    COUNT(DISTINCT cs.point_id) as scheduled,
    COUNT(DISTINCT CASE WHEN cs.is_project=1 THEN cs.id END) as project_count
    FROM requirement_points rp LEFT JOIN ccb_schedules cs ON cs.point_id=rp.id
    WHERE rp.order_id IN (__IDS__) GROUP BY rp.order_id`, orderIds);
  const map = {};
  rows.forEach(r => { map[r.order_id] = { total: r.total, scheduled: r.scheduled, project_count: r.project_count || 0 }; });
  return map;
}
