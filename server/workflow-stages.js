/**
 * 需求单工作流阶段（派生口径，不依赖 requirement_orders.status）
 *
 * 阶段互斥，按优先级从高到低：
 *   已立项 > 全部排期 > 部分排期 > 未排期
 *
 * 「全部排期」= 该单至少有一个需求点，且所有需求点都有排期记录；
 * 「部分排期」= 有排期记录但并非全部需求点都已排期（含无需求点的历史单据）。
 * 需规归档不再作为阶段：会议纪要本就不算归档，归档改由需规模块自身体现。
 * 该定义被概览分布、下钻和 Excel 导出共用，避免三处口径漂移。
 */

const STAGE_LABELS = {
  approved: '已立项',
  fully_scheduled: '全部排期',
  partial_scheduled: '部分排期',
  unscheduled: '未排期'
};

// 图表展示顺序（业务推进顺序），与优先级相反
const STAGE_ORDER = ['unscheduled', 'partial_scheduled', 'fully_scheduled', 'approved'];
const STAGE_CODES = new Set(Object.keys(STAGE_LABELS));

/** 各阶段的判定谓词；alias 只允许内部传入的表别名 */
function stagePredicates(alias) {
  const a = String(alias || 'requirement_orders').replace(/[^A-Za-z_]/g, '');
  const hasAny = `EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.order_id=${a}.id)`;
  const hasPoints = `EXISTS (SELECT 1 FROM requirement_points rp WHERE rp.order_id=${a}.id)`;
  const hasOpenPoint = `EXISTS (
    SELECT 1 FROM requirement_points rp
    WHERE rp.order_id=${a}.id
      AND NOT EXISTS (SELECT 1 FROM ccb_schedules cs WHERE cs.point_id=rp.id)
  )`;
  return {
    approved: `EXISTS (SELECT 1 FROM ccb_schedules cs
      WHERE cs.order_id=${a}.id AND COALESCE(cs.is_project,0)=1)`,
    fully_scheduled: `${hasAny} AND ${hasPoints} AND NOT ${hasOpenPoint}`,
    partial_scheduled: `${hasAny} AND (NOT ${hasPoints} OR ${hasOpenPoint})`,
    unscheduled: `NOT ${hasAny}`
  };
}

/** 生成互斥阶段的 CASE 表达式 */
function orderStageSql(alias) {
  const p = stagePredicates(alias);
  return `CASE
    WHEN ${p.approved} THEN 'approved'
    WHEN ${p.fully_scheduled} THEN 'fully_scheduled'
    WHEN ${p.partial_scheduled} THEN 'partial_scheduled'
    ELSE 'unscheduled' END`;
}

/** 下钻过滤：用与 CASE 完全相同的谓词，保证分布数与明细数一致 */
function stageWhereSql(code, alias) {
  const p = stagePredicates(alias);
  return p[code] || p.unscheduled;
}

module.exports = { STAGE_LABELS, STAGE_ORDER, STAGE_CODES, orderStageSql, stageWhereSql };
