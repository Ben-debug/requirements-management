/**
 * 需求单工作流阶段（派生口径，不依赖 requirement_orders.status）
 *
 * 阶段互斥，按优先级从高到低：
 *   需规归档 > 已立项 > 已排期 > 未排期
 *
 * 关键口径：已排期 = 存在任意排期记录，包含「部分排期」；
 * 部分排期不单独作为阶段，未排期 = 完全没有排期记录。
 * 该定义被概览分布、下钻和 Excel 导出共用，避免三处口径漂移。
 */

const STAGE_LABELS = {
  spec_archived: '需规归档',
  approved: '已立项',
  scheduled: '已排期',
  unscheduled: '未排期'
};

// 图表展示顺序（业务推进顺序），与优先级相反
const STAGE_ORDER = ['unscheduled', 'scheduled', 'approved', 'spec_archived'];
const STAGE_CODES = new Set(Object.keys(STAGE_LABELS));

/** 各阶段的判定谓词；alias 只允许内部传入的表别名 */
function stagePredicates(alias) {
  const a = String(alias || 'requirement_orders').replace(/[^A-Za-z_]/g, '');
  return {
    spec_archived: `EXISTS (SELECT 1 FROM spec_documents sd
        JOIN spec_document_points sdp ON sdp.spec_id=sd.id
        JOIN requirement_points rp ON rp.id=sdp.point_id
      WHERE sd.doc_type='spec_doc' AND rp.order_id=${a}.id)`,
    approved: `EXISTS (SELECT 1 FROM ccb_schedules cs
      WHERE cs.order_id=${a}.id AND COALESCE(cs.is_project,0)=1)`,
    // 包含部分排期：只要有一个需求点被排期即计入
    scheduled: `EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.order_id=${a}.id)`,
    unscheduled: `NOT EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.order_id=${a}.id)`
  };
}

/** 生成互斥阶段的 CASE 表达式 */
function orderStageSql(alias) {
  const p = stagePredicates(alias);
  return `CASE
    WHEN ${p.spec_archived} THEN 'spec_archived'
    WHEN ${p.approved} THEN 'approved'
    WHEN ${p.scheduled} THEN 'scheduled'
    ELSE 'unscheduled' END`;
}

/** 下钻过滤：用与 CASE 完全相同的谓词，保证分布数与明细数一致 */
function stageWhereSql(code, alias) {
  const p = stagePredicates(alias);
  return p[code] || p.unscheduled;
}

module.exports = { STAGE_LABELS, STAGE_ORDER, STAGE_CODES, orderStageSql, stageWhereSql };
