/**
 * 我的工作平台 — 主入口
 *
 * 职责：
 * 1. 全局 state 定义
 * 2. 加载各个页面/功能模块
 * 3. 模块导出注册表与内联事件兼容桥
 */

// ============================================================
// 全局状态
// ============================================================
const state = {
  currentPage: 'dashboard', dashboardPeriod: 'year', dashboardData: null, dashboardRange: null,
  orders: [], currentOrder: null, meetings: [],
  editingOrderId: null, editingPointId: null, editingMeetingId: null, editingScheduleId: null,
  orderPage: 1, schedulePage: 1, specPage: 1,
  ledgerPage: 1, ledgerTab: 'ledger-discipline', editingLedgerId: null,
  departmentFilterOptions: null, meetingFilterOptions: null, tagFilterOptions: null,
  prefs: null
};

// ============================================================
// 模块导出注册表：按归属分组，单一命名空间 window.App
// 历史内联事件处理器依赖的全局别名由底部兼容桥统一生成
// ============================================================
const MODULES = {
  // 请求、提示与弹窗
  core: [
    api, apiFetch, apiRaw, showToast, copyText, logout,
    openModal, closeModal, closeAllModals, confirmDialog,
    toggleFileGroup, toggleBatchCollapsed, actionAttrs
  ],
  // dashboard
  dashboard: [
    loadDashboard, setDashboardPeriod, exportDashboard, openDrilldown, loadDrilldown, gotoDrilldownPage,
    exportDrilldown, openCustomRangeModal, confirmCustomRange, toggleDashDeptPanel, closeDashDeptPanel, toggleAllDashDepts,
    onDashDeptChange, renderDashDeptOptions
  ],
  // config
  config: [
    switchConfigTab, toggleConfigSection, filterConfigGroups, clearConfigSearch, checkUpgradePackage, clearUpgradeCheck,
    applyUpgrade, pollUpgradeStatus, loadConfig, showAddConfig, addConfigItem, deleteConfigItem,
    loadPaths, savePaths, onPathChange, openFolderPicker, browseDir, loadTemplateStatus,
    uploadTemplate, downloadAssessmentTemplate, deleteTemplate, changePassword, loadDropdowns, loadRelatedDeptCheckboxes,
    onDeptChange, loadNavModules, saveNavModules, configDragStart, configDragOver, configDrop, configDragEnd,
    editConfigItemFromEvent, deleteConfigItemFromEvent, createBackup, deleteBackup, downloadBackup, loadBackups,
    dbInspectQuery, dbInspectExport, dbInspectReset, onDbInspectTableChange
  ],
  // components
  components: [
    msTogglePanel, msClosePanels, msToggleAll, msOnOptionChange, toggleConfigGroup
  ],
  // orders
  orders: [
    loadOrders, applyFilters, onFilterChange, resetFilters, gotoOrderPage, toggleOrderGroup,
    showCreateOrder, loadTagCheckboxes, viewOrder, editOrder, deleteOrder, generateAssessmentForOrder,
    showAddPoint, editPoint, deletePoint, copyPointDesc, togglePointDesc, togglePointEditorExpand,
    updatePointDescCount, updatePointBatchPreview, uploadFile, deleteFile, batchScheduleSubOrder, confirmBatchSchedule,
    renderFiles, refreshOrderFiles
  ],
  // meetings
  meetings: [
    loadMeetings, showCreateMeeting, editMeeting, deleteMeeting, uploadMeetingFile, refreshMeetingFileDisplay,
    resetMeetingFilter
  ],
  // schedules
  schedules: [
    viewMeeting, showScheduleModal, confirmQuickSchedule, openEditScheduleModal, confirmEditSchedule, deleteScheduleFromDetail,
    deleteScheduleFromMeeting, openEditScheduleModalFromMeeting, toggleProjectRow, createProjectFor, createVersionFor, batchGenerateAssessments,
    openUnscheduledModal, switchUnscheduledDept, gotoUnscheduledPage, saveBatchSchedules, toggleScheduleOrder, toggleOrderPoints,
    toggleBatchBody, toggleBatchPoints, toggleBatchDesc, loadScheduleFilter, applyFilter, resetFilter,
    gotoSchedulePage
  ],
  // files
  files: [
    loadFiles, switchFileTypeTab, applyFileFilter, resetFileFilter, gotoFilePage, deleteFileFromList,
    showTrashModal, loadTrashFiles, gotoTrashPage, restoreFile, permanentDeleteFile, clearAllTrash
  ],
  // specs
  specs: [
    loadSpecTree, gotoSpectPage, scanSpecDocs, openSpecMatch, confirmSpecMatch, deleteSpec,
    deleteSpecMeeting, loadSpecQuery, switchSpecTab, expandAllTree, collapseAllTree, viewOrderFromSpec
  ],
  // ledgers
  ledgers: [
    loadLedgers, switchLedgerTab, showCreateLedger, editLedger, deleteLedger, resetLedgerFilter,
    exportLedgerExcel
  ],
  // navigation
  navigation: [
    navigate, switchTab, switchDetailTab
  ],
  // import-export
  'import-export': [
    exportExcel, exportFiltered, doExport, importExcel, downloadTemplate
  ],
  // search
  search: [
    doGlobalSearch, closeSearchAndView, viewAllSearchResults
  ],
  // renderers
  renderers: [
    renderPagination, renderScheduledCard, renderScheduleHierarchy, renderScheduleResultsGrouped
  ],
};

/** 兼容旧调用名 */
const APP_ALIASES = {
  loadSpecs: loadSpecTree,
  switchMeetingTab: switchTab
};

const App = Object.freeze({
  ...Object.fromEntries(Object.values(MODULES).flat().map(fn => [fn.name, fn])),
  ...APP_ALIASES
});
window.App = App;
