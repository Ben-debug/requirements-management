/**
 * 我的工作平台 — 主入口
 *
 * 职责：
 * 1. 全局 state 定义
 * 2. 加载各个页面/功能模块
 * 3. 全局事件委托
 * 4. 注册所有 window 函数（供 HTML onclick 调用）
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
  meetingFilterOptions: null, tagFilterOptions: null,
  prefs: null
};

// ============================================================
// 页面模块均通过 <script> 标签加载到全局作用域，
// 此处负责将它们的函数注册到 window（供 HTML onclick 属性调用）
// ============================================================

// ---- dashboard.js ----
window.loadDashboard = loadDashboard;
window.setDashboardPeriod = setDashboardPeriod;
window.exportDashboard = exportDashboard;
window.openDrilldown = openDrilldown;
window.loadDrilldown = loadDrilldown;
window.gotoDrilldownPage = gotoDrilldownPage;
window.exportDrilldown = exportDrilldown;
window.openCustomRangeModal = openCustomRangeModal;
window.confirmCustomRange = confirmCustomRange;
window.toggleDashDeptPanel = toggleDashDeptPanel;
window.closeDashDeptPanel = closeDashDeptPanel;
window.toggleAllDashDepts = toggleAllDashDepts;
window.onDashDeptChange = onDashDeptChange;
window.renderDashDeptOptions = renderDashDeptOptions;

// ---- api.js ----
window.logout = logout;

// ---- config.js ----
window.switchConfigTab = switchConfigTab;
window.toggleConfigSection = toggleConfigSection;
window.filterConfigGroups = filterConfigGroups;
window.clearConfigSearch = clearConfigSearch;
window.checkUpgradePackage = checkUpgradePackage;
window.clearUpgradeCheck = clearUpgradeCheck;
window.applyUpgrade = applyUpgrade;
window.pollUpgradeStatus = pollUpgradeStatus;
window.loadConfig = loadConfig;
window.showAddConfig = showAddConfig;
window.addConfigItem = addConfigItem;
window.deleteConfigItem = deleteConfigItem;
window.loadPaths = loadPaths;
window.savePaths = savePaths;
window.onPathChange = onPathChange;
window.openFolderPicker = openFolderPicker;
window.browseDir = browseDir;
window.loadTemplateStatus = loadTemplateStatus;
window.uploadTemplate = uploadTemplate;
window.downloadAssessmentTemplate = downloadAssessmentTemplate;
window.deleteTemplate = deleteTemplate;
window.changePassword = changePassword;
window.loadDropdowns = loadDropdowns;
window.loadRelatedDeptCheckboxes = loadRelatedDeptCheckboxes;
window.onDeptChange = onDeptChange;
window.loadNavModules = loadNavModules;
window.saveNavModules = saveNavModules;

// ---- orders.js ----
window.loadOrders = loadOrders;
window.applyFilters = applyFilters;
window.onFilterChange = onFilterChange;
window.resetFilters = resetFilters;
window.gotoOrderPage = gotoOrderPage;
window.toggleOrderGroup = toggleOrderGroup;
window.showCreateOrder = showCreateOrder;
window.loadTagCheckboxes = loadTagCheckboxes;
window.viewOrder = viewOrder;
window.editOrder = editOrder;
window.deleteOrder = deleteOrder;
window.generateAssessmentForOrder = generateAssessmentForOrder;
window.showAddPoint = showAddPoint;
window.editPoint = editPoint;
window.deletePoint = deletePoint;
window.copyPointDesc = copyPointDesc;
window.togglePointDesc = togglePointDesc;
window.togglePointEditorExpand = togglePointEditorExpand;
window.updatePointDescCount = updatePointDescCount;
window.updatePointBatchPreview = updatePointBatchPreview;
window.uploadFile = uploadFile;
window.deleteFile = deleteFile;
window.batchScheduleSubOrder = batchScheduleSubOrder;
window.confirmBatchSchedule = confirmBatchSchedule;
window.renderFiles = renderFiles;
window.refreshOrderFiles = refreshOrderFiles;

// ---- meetings.js ----
window.loadMeetings = loadMeetings;
window.showCreateMeeting = showCreateMeeting;
window.editMeeting = editMeeting;
window.deleteMeeting = deleteMeeting;
window.uploadMeetingFile = uploadMeetingFile;
window.refreshMeetingFileDisplay = refreshMeetingFileDisplay;

// ---- schedules.js ----
window.viewMeeting = viewMeeting;
window.showScheduleModal = showScheduleModal;
window.confirmQuickSchedule = confirmQuickSchedule;
window.openEditScheduleModal = openEditScheduleModal;
window.confirmEditSchedule = confirmEditSchedule;
window.deleteScheduleFromDetail = deleteScheduleFromDetail;
window.deleteScheduleFromMeeting = deleteScheduleFromMeeting;
window.openEditScheduleModalFromMeeting = openEditScheduleModalFromMeeting;
window.toggleProjectRow = toggleProjectRow;
window.createProjectFor = createProjectFor;
window.createVersionFor = createVersionFor;
window.batchGenerateAssessments = batchGenerateAssessments;
window.openUnscheduledModal = openUnscheduledModal;
window.switchUnscheduledDept = switchUnscheduledDept;
window.gotoUnscheduledPage = gotoUnscheduledPage;
window.saveBatchSchedules = saveBatchSchedules;
window.toggleScheduleOrder = toggleScheduleOrder;
window.toggleOrderPoints = toggleOrderPoints;
window.toggleBatchBody = toggleBatchBody;
window.toggleBatchPoints = toggleBatchPoints;
window.toggleBatchDesc = toggleBatchDesc;
window.loadScheduleFilter = loadScheduleFilter;
window.applyFilter = applyFilter;
window.resetFilter = resetFilter;
window.gotoSchedulePage = gotoSchedulePage;

// ---- files.js ----
window.loadFiles = loadFiles;
window.switchFileTypeTab = switchFileTypeTab;
window.applyFileFilter = applyFileFilter;
window.resetFileFilter = resetFileFilter;
window.gotoFilePage = gotoFilePage;
window.deleteFileFromList = deleteFileFromList;
window.showTrashModal = showTrashModal;
window.loadTrashFiles = loadTrashFiles;
window.gotoTrashPage = gotoTrashPage;
window.restoreFile = restoreFile;
window.permanentDeleteFile = permanentDeleteFile;
window.clearAllTrash = clearAllTrash;

// ---- specs.js ----
window.loadSpecs = loadSpecTree;     // 别名：兼容 navigation.js 调用
window.gotoSpectPage = gotoSpectPage;
window.scanSpecDocs = scanSpecDocs;
window.openSpecMatch = openSpecMatch;
window.confirmSpecMatch = confirmSpecMatch;
window.deleteSpec = deleteSpec;

// ---- ledgers.js ----
window.loadLedgers = loadLedgers;
window.switchLedgerTab = switchLedgerTab;
window.showCreateLedger = showCreateLedger;
window.editLedger = editLedger;
window.deleteLedger = deleteLedger;
window.resetLedgerFilter = resetLedgerFilter;
window.exportLedgerExcel = exportLedgerExcel;

// ---- navigation.js ----
window.navigate = navigate;
window.switchTab = switchTab;
window.switchMeetingTab = switchTab;   // 别名：HTML 中用的 switchMeetingTab
window.switchDetailTab = switchDetailTab;

// ---- import-export.js ----
window.exportExcel = exportExcel;
window.exportFiltered = exportFiltered;
window.doExport = doExport;
window.importExcel = importExcel;
window.downloadTemplate = downloadTemplate;

// ---- search.js ----
window.doGlobalSearch = doGlobalSearch;
window.closeSearchAndView = closeSearchAndView;
window.viewAllSearchResults = viewAllSearchResults;

// ---- renderers.js ----
window.renderPagination = renderPagination;
window.renderScheduledCard = renderScheduledCard;
window.renderScheduleHierarchy = renderScheduleHierarchy;
window.renderScheduleResultsGrouped = renderScheduleResultsGrouped;
