/**
 * 只读源表查询路由
 *
 * 仅开放下方白名单中的表与字段；客户端不能提交 SQL，筛选值一律参数化绑定。
 * 使用独立只读连接，与业务写连接隔离，避免检视操作误改数据。
 */
const { getDatabase, openReadonlyDatabase } = require('../database');
const { wrap } = require('../middleware/error-handler');
const xlsx = require('xlsx');

const MAX_PAGE_SIZE = 200;
const MAX_EXPORT_ROWS = 2000;

// [列名, 中文名, 类型] —— 列名全部来自本文件，绝不取客户端输入
const TABLES = {
  requirement_orders: {
    label: '需求单', dateField: 'propose_date',
    searchable: ['order_number', 'name', 'proposer', 'department', 'related_departments', 'background'],
    columns: [
      ['id', 'ID', 'number'], ['order_number', '需求单编号', 'text'], ['name', '需求单名称', 'text'],
      ['department', '业务部门', 'text'], ['related_departments', '关联部门', 'text'],
      ['proposer', '提出人', 'text'], ['propose_date', '提出日期', 'date'],
      ['business_launch_date', '业务上线预期', 'text'], ['status', '状态', 'text'],
      ['background', '提出背景', 'text'], ['created_at', '创建时间', 'date'], ['updated_at', '更新时间', 'date']
    ]
  },
  requirement_points: {
    label: '需求点', dateField: 'created_at',
    searchable: ['point_number', 'description', 'system', 'version', 'sub_batch'],
    columns: [
      ['id', 'ID', 'number'], ['order_id', '需求单ID', 'number'], ['point_number', '需求点编号', 'text'],
      ['description', '需求点描述', 'text'], ['system', '涉及系统', 'text'], ['version', '上线版本', 'text'],
      ['sub_batch', '子批次', 'text'], ['created_at', '创建时间', 'date'], ['updated_at', '更新时间', 'date']
    ]
  },
  flow_files: {
    label: '流转文件', dateField: 'uploaded_at',
    searchable: ['file_type', 'original_name', 'stored_name', 'file_path', 'sub_batch'],
    columns: [
      ['id', 'ID', 'number'], ['order_id', '需求单ID', 'number'], ['file_type', '文件类型', 'text'],
      ['original_name', '原始文件名', 'text'], ['stored_name', '存储文件名', 'text'],
      ['file_path', '文件路径', 'text'], ['sub_batch', '子批次', 'text'],
      ['uploaded_at', '上传时间', 'date'], ['deleted_at', '删除时间', 'date']
    ]
  },
  ccb_meetings: {
    label: 'CCB会议', dateField: 'meeting_date',
    searchable: ['meeting_name', 'notes', 'file_name', 'file_path'],
    columns: [
      ['id', 'ID', 'number'], ['meeting_name', '会议名称', 'text'], ['meeting_date', '会议日期', 'date'],
      ['notes', '会议备注', 'text'], ['file_name', '纪要文件名', 'text'], ['file_path', '纪要路径', 'text'],
      ['is_fallback', '兜底会议', 'number'], ['created_at', '创建时间', 'date']
    ]
  },
  ccb_schedules: {
    label: '排期记录', dateField: 'created_at',
    searchable: ['system', 'version', 'project_name'],
    columns: [
      ['id', 'ID', 'number'], ['meeting_id', '会议ID', 'number'], ['order_id', '需求单ID', 'number'],
      ['point_id', '需求点ID', 'number'], ['system', '涉及系统', 'text'], ['version', '上线版本', 'text'],
      ['is_project', '是否立项', 'number'], ['project_name', '项目名称', 'text'], ['created_at', '创建时间', 'date']
    ]
  },
  spec_documents: {
    label: '需规文档', dateField: 'meeting_date',
    searchable: ['version', 'file_name', 'file_path', 'doc_type', 'archive_category', 'matched_systems', 'matched_department', 'notes'],
    columns: [
      ['id', 'ID', 'number'], ['version', '版本', 'text'], ['file_name', '文件名', 'text'],
      ['file_path', '文件路径', 'text'], ['doc_type', '文档类型', 'text'], ['archive_category', '归档类别', 'text'],
      ['meeting_date', '会议日期', 'date'], ['matched_systems', '匹配系统', 'text'],
      ['matched_department', '匹配部门', 'text'], ['auto_matched', '自动匹配', 'number'],
      ['notes', '备注', 'text'], ['created_at', '创建时间', 'date'], ['updated_at', '更新时间', 'date']
    ]
  },
  spec_document_points: {
    label: '需规-需求点关联', dateField: null, searchable: [],
    columns: [
      ['id', 'ID', 'number'], ['spec_id', '需规文档ID', 'number'], ['point_id', '需求点ID', 'number']
    ]
  },
  work_ledgers: {
    label: '工作台账', dateField: 'entry_date',
    searchable: ['category', 'work_name', 'issuing_department', 'work_content', 'involved_people', 'related_materials', 'remarks'],
    columns: [
      ['id', 'ID', 'number'], ['category', '台账类别', 'text'], ['entry_date', '录入日期', 'date'],
      ['work_name', '工作名称', 'text'], ['issuing_department', '下发部门', 'text'],
      ['work_content', '工作内容', 'text'], ['involved_people', '涉及人员', 'text'],
      ['completion_date', '完成日期', 'date'], ['related_materials', '相关材料', 'text'],
      ['remarks', '备注', 'text'], ['created_at', '创建时间', 'date'], ['updated_at', '更新时间', 'date']
    ]
  },
  upgrade_logs: {
    label: '升级日志', dateField: 'created_at',
    searchable: ['version', 'title', 'content'],
    columns: [
      ['id', 'ID', 'number'], ['version', '版本', 'text'], ['title', '标题', 'text'],
      ['content', '内容', 'text'], ['created_at', '记录时间', 'date']
    ]
  }
};

// 表名写入定义，SQL 中的表名一律取自此处，不接受客户端输入
Object.keys(TABLES).forEach(name => { TABLES[name].name = name; });

function getTableDef(name) {
  return Object.prototype.hasOwnProperty.call(TABLES, name) ? TABLES[name] : null;
}

function normalizeInt(value, fallback, min, max) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 根据白名单定义生成 WHERE 子句与绑定参数；客户端值全部走 ? 占位符 */
function buildWhere(def, query) {
  const clauses = ['1=1'];
  const params = [];
  const keyword = String(query.keyword || '').trim().slice(0, 200);
  if (keyword && def.searchable.length) {
    const like = `%${keyword}%`;
    clauses.push('(' + def.searchable.map(c => `${c} LIKE ?`).join(' OR ') + ')');
    def.searchable.forEach(() => params.push(like));
  }
  if (def.dateField) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(query.date_from || ''))) {
      clauses.push(`${def.dateField} >= ?`);
      params.push(String(query.date_from));
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(query.date_to || ''))) {
      clauses.push(`${def.dateField} <= ?`);
      params.push(String(query.date_to));
    }
  }
  return { where: clauses.join(' AND '), params };
}

function columnSql(def) {
  return def.columns.map(c => c[0]).join(', ');
}

module.exports = function (app) {

  /** 懒加载只读连接；先确保 schema 迁移已完成（只读连接本身不会建表） */
  function withReadonlyDb(fn) {
    getDatabase();
    const ro = openReadonlyDatabase();
    if (!ro) return { error: '数据库文件不存在，暂无可查询数据' };
    try { return { value: fn(ro) }; }
    finally { try { ro.close(); } catch (e) {} }
  }

  // ---- 表结构清单 ----
  app.get('/api/db/tables', wrap((req, res) => {
    const result = withReadonlyDb(ro => Object.keys(TABLES).map(name => {
      const def = TABLES[name];
      let rowCount = 0;
      try { rowCount = ro.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n; } catch (e) {}
      return {
        name, label: def.label, rowCount, dateField: def.dateField,
        columns: def.columns.map(c => ({ name: c[0], label: c[1], type: c[2] }))
      };
    }));
    if (result.error) return res.json({ success: true, data: [] });
    res.json({ success: true, data: result.value });
  }));

  // ---- 分页查询 ----
  app.get('/api/db/query', wrap((req, res) => {
    const def = getTableDef(String(req.query.table || ''));
    if (!def) return res.status(400).json({ success: false, message: '未知的数据表' });
    const page = normalizeInt(req.query.page, 1, 1, 100000);
    const pageSize = normalizeInt(req.query.page_size, 50, 1, MAX_PAGE_SIZE);
    const { where, params } = buildWhere(def, req.query);

    const result = withReadonlyDb(ro => {
      const total = ro.prepare(`SELECT COUNT(*) AS n FROM ${def.name} WHERE ${where}`).get(...params).n;
      const items = ro.prepare(`SELECT ${columnSql(def)} FROM ${def.name} WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
        .all(...params, pageSize, (page - 1) * pageSize);
      return { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
    });
    if (result.error) return res.status(400).json({ success: false, message: result.error });
    res.json({ success: true, data: result.value });
  }));

  // ---- 导出当前筛选结果 ----
  app.get('/api/db/export', wrap((req, res) => {
    const def = getTableDef(String(req.query.table || ''));
    if (!def) return res.status(400).json({ success: false, message: '未知的数据表' });
    const { where, params } = buildWhere(def, req.query);

    const result = withReadonlyDb(ro => ro.prepare(
      `SELECT ${columnSql(def)} FROM ${def.name} WHERE ${where} ORDER BY id DESC LIMIT ?`
    ).all(...params, MAX_EXPORT_ROWS));
    if (result.error) return res.status(400).json({ success: false, message: result.error });

    const rows = result.value.map(row => def.columns.map(c => {
      const v = row[c[0]];
      return v === null || v === undefined ? '' : v;
    }));
    const ws = xlsx.utils.aoa_to_sheet([def.columns.map(c => c[1]), ...rows]);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, def.label.slice(0, 31));
    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(def.label + '-源表数据.xlsx')}`);
    res.send(buf);
  }));
};
