/**
 * 数据概览路由
 * 为登录后首页提供 KPI、图表聚合、图表下钻明细与 Excel 导出（只读）
 *
 * 时间口径：以需求单 propose_date 落在本期作为「受理」；
 * 「已排期」= 这些受理单中至少存在一条 ccb_schedules 记录。
 * 二者使用同一批需求单，保证 已排期 ≤ 受理 且部门分布可加总。
 * 需规文档是版本维度资产，按版本分组，不受时间周期过滤。
 */
const xlsx = require('xlsx');
const { getDatabase } = require('../database');
const { wrap } = require('../middleware/error-handler');
const { paginate, logApiError, pad2, sendWorkbook } = require('../utils');
const config = require('../config');
const { STAGE_LABELS, STAGE_ORDER, STAGE_CODES, orderStageSql, stageWhereSql } = require('../workflow-stages');

const PERIODS = ['year', 'month', 'all', 'custom'];
const DIMENSIONS = new Set([
  'dept_accepted', 'dept_scheduled', 'trend', 'trend_accepted', 'trend_scheduled', 'status', 'system', 'spec_version'
]);
const MAX_EXPORT_ROWS = 2000;
const MAX_CUSTOM_MONTHS = 120;

function pct(a, b) { return b > 0 ? Math.round((a / b) * 1000) / 10 : 0; }

/** 严格校验 YYYY-MM-DD：格式 + 真实日历日期（排除 2026-02-30 这类） */
function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** 把闭区间结束日转为排他结束日，沿用现有 d < ? 的 SQL 口径 */
function plusOneDay(s) {
  const d = new Date(s + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** 自定义范围校验：返回错误文案或 null（调用方返回 400） */
function customRangeError(query) {
  const start = String(query.start || '').trim();
  const end = String(query.end || '').trim();
  if (!isRealDate(start) || !isRealDate(end)) {
    return '自定义范围的开始/结束日期需为合法的 YYYY-MM-DD 日期';
  }
  if (start > end) return '开始日期不能晚于结束日期';
  const months = (+end.slice(0, 4) - +start.slice(0, 4)) * 12 + (+end.slice(5, 7) - +start.slice(5, 7));
  if (months > MAX_CUSTOM_MONTHS) return `自定义范围不能超过 ${MAX_CUSTOM_MONTHS} 个月`;
  return null;
}

/** 三个入口共用：custom 周期且日期非法时直接返回 400 响应 */
function guardCustomPeriod(req, res) {
  if (String(req.query.period || 'year') !== 'custom') return null;
  const err = customRangeError(req.query);
  return err ? res.status(400).json({ success: false, message: err }) : null;
}

/** 生成闭区间内的逐月桶 key（YYYY-MM） */
function monthKeysBetween(start, end) {
  const keys = [];
  let y = +start.slice(0, 4), m = +start.slice(5, 7);
  const ey = +end.slice(0, 4), em = +end.slice(5, 7);
  while (y < ey || (y === ey && m <= em)) {
    keys.push(`${y}-${pad2(m)}`);
    m++;
    if (m === 13) { y++; m = 1; }
  }
  return keys;
}

/**
 * 归一化日期 SQL 片段：兼容 ISO、2026/6/1（非补零）、带时间、空值。
 * 导入流程已由 utils.normalizeDate 写为 ISO，此处仅兜底历史脏数据；
 * propose_date 为空时回退到 created_at。
 */
const ORDER_DATE = `COALESCE(
  CASE WHEN length(replace(substr(propose_date,1,10),'/','-')) = 8
    THEN substr(replace(substr(propose_date,1,10),'/','-'),1,4) || '-0' ||
         substr(replace(substr(propose_date,1,10),'/','-'),6,1) || '-0' ||
         substr(replace(substr(propose_date,1,10),'/','-'),8,1)
    ELSE date(replace(substr(propose_date,1,10),'/','-')) END,
  date(substr(created_at,1,10))
)`;

/** 需求单 CTE：可选按提出部门筛选，空串归一为「未填写」，所有需求单口径共用 */
function orderCte(deptNames) {
  const where = deptNames && deptNames.length
    ? ` WHERE COALESCE(NULLIF(department,''),'未填写') IN (${deptNames.map(() => '?').join(',')})`
    : '';
  return `WITH ord AS (
    SELECT id, order_number, name, department, status, ${ORDER_DATE} AS d FROM requirement_orders${where}
  )`;
}

/** 解析多选提出部门：兼容逗号分隔与重复参数；空表示全部；沿用部门历史别名 */
function resolveDepartments(query) {
  const raw = query.departments !== undefined ? query.departments : query.department;
  const parts = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const names = [];
  parts.forEach(part => String(part == null ? '' : part).split(/[,，]/).forEach(n => {
    const s = String(n).trim();
    if (s && names.indexOf(s) === -1) names.push(s);
  }));
  if (!names.length) return [];
  const expanded = [];
  names.forEach(n => config.expandNames('department', n).forEach(x => {
    if (x && expanded.indexOf(x) === -1) expanded.push(x);
  }));
  return expanded.length ? expanded : names;
}

/** 可选部门清单：配置项 + 数据中实际值 + （存在空部门时）「未填写」 */
function collectDepartments(db) {
  const used = db.prepare("SELECT DISTINCT department FROM requirement_orders WHERE department IS NOT NULL AND department<>'' ORDER BY department")
    .all().map(r => r.department);
  const out = [];
  config.getCategory('department').concat(used).forEach(n => {
    if (n && out.indexOf(n) === -1) out.push(n);
  });
  const hasEmpty = db.prepare("SELECT 1 FROM requirement_orders WHERE department IS NULL OR department='' LIMIT 1").get();
  if (hasEmpty && out.indexOf('未填写') === -1) out.push('未填写');
  return out;
}

/** 周期解析：返回 {period, year, month, start, end, clause, params}；clause 直接拼在 WHERE 后 */
function resolvePeriod(query) {
  const period = PERIODS.includes(query.period) ? query.period : 'year';
  const now = new Date();
  const yearRaw = String(query.year || '').trim();
  const monthRaw = String(query.month || '').trim();
  const year = /^\d{4}$/.test(yearRaw) && +yearRaw >= 2000 && +yearRaw <= 2100
    ? +yearRaw : now.getFullYear();
  const month = /^\d{1,2}$/.test(monthRaw) && +monthRaw >= 1 && +monthRaw <= 12
    ? +monthRaw : now.getMonth() + 1;

  if (period === 'all') {
    return { period, year, month, start: '', end: '', clause: '', params: [] };
  }
  if (period === 'custom') {
    // 已由 customRangeError 校验，这里只做区间换算
    const start = String(query.start).trim();
    const end = String(query.end).trim();
    const exclusiveEnd = plusOneDay(end);
    return {
      period, year: +start.slice(0, 4), month: +start.slice(5, 7),
      start, end: exclusiveEnd, displayStart: start, displayEnd: end,
      monthKeys: monthKeysBetween(start, end),
      clause: ' AND d >= ? AND d < ?', params: [start, exclusiveEnd]
    };
  }
  let start, end;
  if (period === 'year') {
    start = `${year}-01-01`;
    end = `${year + 1}-01-01`;
  } else {
    start = `${year}-${pad2(month)}-01`;
    const d = new Date(year, month, 1); // month 从 1 开始，Date 月份从 0 开始，自然得到下月 1 号
    end = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-01`;
  }
  return {
    period, year, month, start, end,
    clause: ' AND d >= ? AND d < ?',
    params: [start, end]
  };
}

/** 概览聚合：overview 与 export 共用，保证两个入口口径完全一致 */
function buildOverviewData(p, db) {
  const cte = orderCte(p.deptParams || []);
  // CTE 中的部门占位符排在周期条件之前，参数顺序必须一致
  const par = [...(p.deptParams || []), ...p.params];
  const one = (sql, params = []) => db.prepare(sql).get(...params) || {};
  const many = (sql, params = []) => db.prepare(sql).all(...params);

  // ---- KPI 主指标 ----
  const accepted = one(`${cte} SELECT COUNT(*) c FROM ord WHERE 1=1 ${p.clause}`, par).c || 0;
  const scheduled = one(`${cte} SELECT COUNT(DISTINCT o.id) c FROM ord o
    WHERE 1=1 ${p.clause} AND EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.order_id=o.id)`, par).c || 0;
  const points = one(`${cte} SELECT
      COUNT(*) total,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.point_id=rp.id) THEN 1 ELSE 0 END) scheduled
    FROM requirement_points rp JOIN ord o ON o.id=rp.order_id WHERE 1=1 ${p.clause}`, par);
  const projects = one(`${cte} SELECT COUNT(DISTINCT cs.order_id) c
    FROM ccb_schedules cs JOIN ord o ON o.id=cs.order_id
    WHERE 1=1 ${p.clause} AND COALESCE(cs.is_project,0)=1`, par).c || 0;
  // 会议无「提出部门」口径，仅套周期条件（不带部门占位符）
  const meetings = one(`SELECT COUNT(*) c FROM (
      SELECT date(substr(meeting_date,1,10)) d FROM ccb_meetings WHERE COALESCE(is_fallback,0)=0
    ) m WHERE 1=1 ${p.clause}`, p.params).c || 0;
  // 流转文件按其所属需求单的提出部门筛选；全选时保持原有统计口径不变
  const fileTimeClause = p.period === 'all'
    ? ''
    : ' AND date(substr(f.uploaded_at,1,10)) >= ? AND date(substr(f.uploaded_at,1,10)) < ?';
  const files = (p.deptParams || []).length
    ? one(`${cte} SELECT COUNT(*) c FROM flow_files f JOIN ord o ON f.order_id=o.id
        WHERE f.deleted_at IS NULL${fileTimeClause}`, par).c || 0
    : one(`SELECT COUNT(*) c FROM (
        SELECT date(substr(uploaded_at,1,10)) d FROM flow_files WHERE deleted_at IS NULL
      ) f WHERE 1=1 ${p.clause}`, p.params).c || 0;
  const specDocs = one('SELECT COUNT(*) c FROM spec_documents').c || 0;
  const scheduledVersions = one(`${cte} SELECT COUNT(DISTINCT cs.version) c
    FROM ccb_schedules cs JOIN ord o ON o.id=cs.order_id WHERE 1=1 ${p.clause}`, par).c || 0;
  const specVersions = one("SELECT COUNT(DISTINCT NULLIF(version,'')) c FROM spec_documents").c || 0;

  const kpis = {
    acceptedOrders: accepted,
    scheduledOrders: scheduled,
    scheduleRate: pct(scheduled, accepted),
    points: points.total || 0,
    scheduledPoints: points.scheduled || 0,
    pointScheduleRate: pct(points.scheduled || 0, points.total || 0),
    projects,
    projectRate: pct(projects, scheduled),
    meetings,
    flowFiles: files,
    specDocs,
    specVersionCoverage: pct(specVersions, scheduledVersions)
  };

  // ---- 部门分布 ----
  const byDepartment = {
    accepted: many(`${cte} SELECT COALESCE(NULLIF(o.department,''),'未填写') name,
      COUNT(*) value FROM ord o WHERE 1=1 ${p.clause}
      GROUP BY 1 ORDER BY value DESC, name`, par),
    scheduled: many(`${cte} SELECT COALESCE(NULLIF(o.department,''),'未填写') name,
      COUNT(*) value FROM ord o WHERE 1=1 ${p.clause}
      AND EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.order_id=o.id)
      GROUP BY 1 ORDER BY value DESC, name`, par)
  };

  // ---- 需规文档按版本（不受时间周期过滤） ----
  const specDocsByVersion = many(`SELECT COALESCE(NULLIF(version,''),'未标注') version,
    COUNT(*) count FROM spec_documents GROUP BY 1 ORDER BY count DESC, version`);

  // ---- 月度趋势：受理 vs 已排期（按受理单的提出月份） ----
  const trendRows = many(`${cte} SELECT strftime('%Y-%m', o.d) m, COUNT(*) accepted,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.order_id=o.id) THEN 1 ELSE 0 END) scheduled
    FROM ord o WHERE 1=1 ${p.clause} GROUP BY m ORDER BY m`, par);
  const trendMap = new Map(trendRows.map(r => [r.m, r]));
  const monthlyTrend = [];
  if (p.period === 'year') {
    for (let m = 1; m <= 12; m++) {
      const key = `${p.year}-${pad2(m)}`;
      const r = trendMap.get(key);
      monthlyTrend.push({ month: key, accepted: r ? r.accepted : 0, scheduled: r ? r.scheduled : 0 });
    }
  } else if (p.period === 'month') {
    const key = `${p.year}-${pad2(p.month)}`;
    const r = trendMap.get(key);
    monthlyTrend.push({ month: key, accepted: r ? r.accepted : 0, scheduled: r ? r.scheduled : 0 });
  } else if (p.period === 'custom') {
    p.monthKeys.forEach(key => {
      const r = trendMap.get(key);
      monthlyTrend.push({ month: key, accepted: r ? r.accepted : 0, scheduled: r ? r.scheduled : 0 });
    });
  } else {
    trendRows.forEach(r => monthlyTrend.push({
      month: r.m, accepted: r.accepted || 0, scheduled: r.scheduled || 0
    }));
  }

  // ---- 系统 Top 8（字段可能为逗号分隔的多系统，先拆分再计数） ----
  const systemRows = many(`${cte} SELECT rp.system name, COUNT(*) value
    FROM requirement_points rp JOIN ord o ON o.id=rp.order_id
    WHERE 1=1 ${p.clause} AND COALESCE(rp.system,'')<>'' GROUP BY 1`, par);
  const systemCounts = new Map();
  systemRows.forEach(r => {
    String(r.name).split(/[,，]/).map(s => s.trim()).filter(Boolean).forEach(name => {
      systemCounts.set(name, (systemCounts.get(name) || 0) + r.value);
    });
  });
  const systemSorted = Array.from(systemCounts, ([name, value]) => ({ name, value }))
    .sort((a, b) => b.value - a.value || a.name.localeCompare(b.name, 'zh-CN'));
  const topSystems = systemSorted.slice(0, 7);
  if (systemSorted.length > 7) {
    topSystems.push({ name: '其他', value: systemSorted.slice(7).reduce((s, r) => s + r.value, 0) });
  }

  // ---- 工作流阶段分布（派生口径：已排期含部分排期，不拆出部分排期桶） ----
  const stageRows = many(`${cte} SELECT ${orderStageSql('o')} stage,
    COUNT(*) value FROM ord o WHERE 1=1 ${p.clause} GROUP BY stage`, par);
  const stageMap = new Map(stageRows.map(r => [r.stage, r.value]));
  const statusDistribution = STAGE_ORDER.map(code => ({
    name: STAGE_LABELS[code], code, value: stageMap.get(code) || 0
  }));

  return {
    meta: {
      period: p.period, year: p.year, month: p.month,
      // 自定义周期回显用户输入的闭区间；year/month/all 沿用原有排他结束日
      rangeStart: p.displayStart || p.start, rangeEnd: p.displayEnd || p.end,
      generatedAt: new Date().toISOString()
    },
    kpis, byDepartment, specDocsByVersion, monthlyTrend, topSystems, statusDistribution
  };
}

/** 统一输出 Excel：sheets = [{name, headers, rows}] */
function sendXlsx(res, sheets, filename) {
  const wb = xlsx.utils.book_new();
  sheets.forEach(s => {
    const ws = xlsx.utils.aoa_to_sheet([s.headers, ...s.rows.slice(0, MAX_EXPORT_ROWS)]);
    xlsx.utils.book_append_sheet(wb, ws, String(s.name).slice(0, 31));
  });
  sendWorkbook(res, wb, filename);
}

function parsePaging(query) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const raw = parseInt(query.pageSize, 10);
  const pageSize = [10, 20, 50, 100].includes(raw) ? raw : 20;
  return { page, pageSize };
}

const COLUMNS = {
  orders: [
    { key: 'order_number', label: '需求单编号' },
    { key: 'name', label: '需求单名称' },
    { key: 'department', label: '提出部门' },
    { key: 'propose_date', label: '提出日期' },
    { key: 'status', label: '状态' },
    { key: 'detail', label: '操作' }
  ],
  points: [
    { key: 'order_number', label: '需求单编号' },
    { key: 'point_number', label: '需求点编号' },
    { key: 'description', label: '需求点描述' },
    { key: 'system', label: '涉及系统' },
    { key: 'version', label: '版本' },
    { key: 'detail', label: '操作' }
  ],
  spec_docs: [
    { key: 'version', label: '版本' },
    { key: 'file_name', label: '文档名称' },
    { key: 'doc_type', label: '文档类型' },
    { key: 'archive_category', label: '归档类别' },
    { key: 'meeting_date', label: '评审日期' }
  ]
};

/** 按维度构造明细 SQL；返回 {sql, params, recordType, columns} */
function buildDrillSql(p, dimension, value, db) {
  const cte = orderCte(p.deptParams || []);
  const par = [...(p.deptParams || []), ...p.params];
  let where = '';
  let recordType = 'orders';

  if (dimension === 'dept_accepted' || dimension === 'dept_scheduled') {
    const names = config.expandNames('department', value).map(n => (n === '' ? '未填写' : n));
    if (!names.length) names.push(value);
    where = ` AND COALESCE(NULLIF(o.department,''),'未填写') IN (${names.map(() => '?').join(',')})`;
    par.push(...names);
    if (dimension === 'dept_scheduled') {
      where += ' AND EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.order_id=o.id)';
    }
  } else if (dimension === 'trend' || dimension === 'trend_accepted' || dimension === 'trend_scheduled') {
    if (!/^\d{4}-\d{2}$/.test(value)) return null;
    where = " AND strftime('%Y-%m', o.d) = ?";
    par.push(value);
    // 与图表口径一致：受理线包含当月全部受理单，已排期线只包含其中有排期记录的单据
    if (dimension === 'trend_scheduled') {
      where += ' AND EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.order_id=o.id)';
    }
  } else if (dimension === 'status') {
    if (!STAGE_CODES.has(value)) return null;
    where = ` AND ${stageWhereSql(value, 'o')}`;
  } else if (dimension === 'system') {
    recordType = 'points';
    if (!String(value || '').trim()) return null;
    where = " AND instr(',' || replace(COALESCE(rp.system,''),'，',',') || ',', ',' || ? || ',') > 0";
    par.push(String(value).trim());
  } else if (dimension === 'spec_version') {
    recordType = 'spec_docs';
    par.length = 0; // 需规文档不套周期过滤，不能带周期参数
    where = " AND COALESCE(NULLIF(version,''),'未标注') = ?";
    par.push(value === '__EMPTY__' ? '未标注' : value);
  } else {
    return null;
  }

  let sql;
  if (recordType === 'orders') {
    sql = `${cte} SELECT o.id, o.order_number, o.name,
      COALESCE(NULLIF(o.department,''),'未填写') department, o.d propose_date,
      ${orderStageSql('o')} stage
      FROM ord o WHERE 1=1 ${p.clause}${where}
      ORDER BY o.d DESC, o.order_number`;
  } else if (recordType === 'points') {
    sql = `${cte} SELECT rp.id, o.id order_id, o.order_number, rp.point_number,
      COALESCE(NULLIF(rp.description,''),'-') description,
      COALESCE(NULLIF(rp.system,''),'未指定') system,
      COALESCE(NULLIF(rp.version,''),'未标注') version
      FROM requirement_points rp JOIN ord o ON o.id=rp.order_id
      WHERE 1=1 ${p.clause}${where}
      ORDER BY o.d DESC, o.order_number, rp.point_number`;
  } else {
    sql = `SELECT id, COALESCE(NULLIF(version,''),'未标注') version, file_name,
      COALESCE(NULLIF(doc_type,''),'未指定') doc_type,
      COALESCE(NULLIF(archive_category,''),'未分类') archive_category,
      COALESCE(NULLIF(meeting_date,''),'-') meeting_date
      FROM spec_documents WHERE 1=1${where}
      ORDER BY version, file_name`; // 需规文档不受周期过滤，故意不拼 p.clause
  }
  return { sql, params: par, recordType, columns: COLUMNS[recordType] };
}

/** 把明细行转成前端展示对象（状态转中文、详情按钮所需 id） */
function mapRow(row, recordType) {
  if (recordType === 'orders') {
    return {
      id: row.id, order_id: row.id,
      order_number: row.order_number, name: row.name,
      department: row.department, propose_date: row.propose_date,
      status: STAGE_LABELS[row.stage] || '', detail: row.id
    };
  }
  if (recordType === 'points') {
    return {
      order_id: row.order_id, order_number: row.order_number,
      point_number: row.point_number, description: row.description,
      system: row.system, version: row.version, detail: row.order_id
    };
  }
  return {
    version: row.version, file_name: row.file_name,
    doc_type: row.doc_type, archive_category: row.archive_category,
    meeting_date: row.meeting_date
  };
}

module.exports = function (app) {
  app.get('/api/dashboard/overview', wrap(async (req, res) => {
    const rawPeriod = String(req.query.period || 'year');
    if (!PERIODS.includes(rawPeriod)) {
      return res.status(400).json({ success: false, message: '周期参数无效，仅支持 year / month / all / custom' });
    }
    const bad = guardCustomPeriod(req, res);
    if (bad) return bad;
    const p = resolvePeriod(req.query);
    p.deptParams = resolveDepartments(req.query);
    const db = getDatabase();
    res.json({ success: true, data: buildOverviewData(p, db), filters: { departments: collectDepartments(db) } });
  }));

  // ---- 图表下钻：按维度返回底层记录（分页），export=1 时导出该维度全部明细 ----
  app.get('/api/dashboard/drilldown', wrap(async (req, res) => {
    const dimension = String(req.query.dimension || '');
    const value = String(req.query.value ?? '');
    if (!PERIODS.includes(String(req.query.period || 'year'))) {
      return res.status(400).json({ success: false, message: '周期参数无效，仅支持 year / month / all / custom' });
    }
    const bad = guardCustomPeriod(req, res);
    if (bad) return bad;
    if (!DIMENSIONS.has(dimension)) {
      return res.status(400).json({ success: false, message: '下钻维度无效' });
    }
    if (!value) {
      return res.status(400).json({ success: false, message: '下钻维度值不能为空' });
    }
    const p = resolvePeriod(req.query);
    p.deptParams = resolveDepartments(req.query);
    const db = getDatabase();
    const built = buildDrillSql(p, dimension, value, db);
    if (!built) {
      return res.status(400).json({ success: false, message: '下钻维度值无效' });
    }

    if (String(req.query.export || '') === '1') {
      const rows = db.prepare(built.sql).all(...built.params)
        .slice(0, MAX_EXPORT_ROWS).map(r => mapRow(r, built.recordType));
      const exportCols = built.columns.filter(c => c.key !== 'detail');
      const headers = exportCols.map(c => c.label);
      const body = rows.map(r => exportCols.map(c => r[c.key] ?? ''));
      return sendXlsx(res, [{ name: '下钻明细', headers, rows: body }],
        `数据概览明细-${dimension}-${value}.xlsx`);
    }

    const { page, pageSize } = parsePaging(req.query);
    const pg = paginate(built.sql, built.params, page, pageSize);
    const items = pg.items.map(r => mapRow(r, built.recordType));
    res.json({
      success: true,
      data: {
        dimension, value,
        label: dimension === 'status' ? (STAGE_LABELS[value] || value)
          : (value === '__EMPTY__' ? '未标注' : value),
        recordType: built.recordType, columns: built.columns,
        items, total: pg.total, page: pg.page, pageSize: pg.pageSize, totalPages: pg.totalPages
      }
    });
  }));

  // ---- 概览整体导出：6 个中文 sheet，口径与 overview 完全一致 ----
  app.get('/api/dashboard/export', wrap(async (req, res) => {
    const rawPeriod = String(req.query.period || 'year');
    if (!PERIODS.includes(rawPeriod)) {
      return res.status(400).json({ success: false, message: '周期参数无效，仅支持 year / month / all / custom' });
    }
    const bad = guardCustomPeriod(req, res);
    if (bad) return bad;
    try {
      const p = resolvePeriod(req.query);
      p.deptParams = resolveDepartments(req.query);
      const d = buildOverviewData(p, getDatabase());
      const kpiLabels = {
        // 显式写出分子/分母，避免「覆盖率」口径含混；版本覆盖因跨实体、可超 100% 不再导出
        acceptedOrders: '受理需求单', scheduledOrders: '已排期需求单',
        scheduleRate: '排期覆盖率(%) = 已排期单/受理单',
        points: '需求点数', scheduledPoints: '已排期需求点',
        pointScheduleRate: '需求点排期率(%) = 已排期点/需求点',
        projects: '立项需求单', projectRate: '立项率(%) = 立项单/已排期单',
        meetings: 'CCB会议场次', flowFiles: '流转文件数', specDocs: '需规文档数'
      };
      const sheets = [
        {
          name: '关键指标', headers: ['指标', '数值'],
          rows: Object.keys(kpiLabels).map(k => [kpiLabels[k], d.kpis[k]])
        },
        {
          name: '部门分布', headers: ['部门', '受理需求单', '已排期需求单'],
          rows: Array.from(new Set(d.byDepartment.accepted.concat(d.byDepartment.scheduled).map(r => r.name)))
            .map(name => [
              name,
              d.byDepartment.accepted.find(r => r.name === name)?.value || 0,
              d.byDepartment.scheduled.find(r => r.name === name)?.value || 0
            ])
        },
        {
          name: '月度趋势', headers: ['月份', '受理需求单', '已排期需求单'],
          rows: d.monthlyTrend.map(r => [r.month, r.accepted, r.scheduled])
        },
        {
          name: '版本分布', headers: ['版本', '需规文档数'],
          rows: d.specDocsByVersion.map(r => [r.version, r.count])
        },
        {
          name: '系统Top', headers: ['涉及系统', '需求点数'],
          rows: d.topSystems.map(r => [r.name, r.value])
        },
        {
          name: '状态分布', headers: ['状态', '需求单数'],
          rows: d.statusDistribution.map(r => [r.name, r.value])
        }
      ];
      const suffix = p.period === 'custom'
        ? `${p.displayStart}_${p.displayEnd}`
        : `${p.year}${p.period === 'month' ? '-' + pad2(p.month) : ''}`;
      sendXlsx(res, sheets, `数据概览-${p.period}-${suffix}.xlsx`);
    } catch (err) {
      logApiError(req, err, 'dashboard export');
      throw err;
    }
  }));
};
