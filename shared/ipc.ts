import type {
  AnalyzeOptions,
  AppInfo,
  CreateNotebookInput,
  ExportResult,
  ImageRegion,
  JobEvent,
  JobStartResult,
  LearningCalibrationView,
  ManualScreenshotInput,
  ManualScreenshotResult,
  Notebook,
  NotebookSummary,
  PaperExportOptions,
  QuestionLookupResult,
  QuestionCategory,
  PublicSettings,
  ScopeConfirmInput,
  SettingsPatch,
  SourceImage,
  TaskListResult,
  TaskStatus,
  TestConnectionResult,
  UserMarking,
  WordExportOptions,
} from './types';

export const IPC = {
  appInfo: 'app:info',
  appMinimize: 'app:minimize',
  appToggleMaximize: 'app:toggle-maximize',
  appClose: 'app:close',
  appOpenPath: 'app:open-path',
  appShowItem: 'app:show-item',
  appPickImages: 'app:pick-images',
  appOpenDataRoot: 'app:open-data-root',
  appGetPathForFile: 'app:get-path-for-file',
  appShown: 'app:window-shown',
  appIsShown: 'app:window-shown-state',
  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  settingsTest: 'settings:test',
  notebooksList: 'notebooks:list',
  notebooksGet: 'notebooks:get',
  notebooksCreate: 'notebooks:create',
  notebooksUpdate: 'notebooks:update',
  notebooksRemove: 'notebooks:remove',
  notebooksImportDemo: 'notebooks:import-demo',
  imagesAdd: 'images:add',
  imagesRemove: 'images:remove',
  imagesSetPage: 'images:set-page',
  imagesSetRegions: 'images:set-regions',
  imagesSaveAnnotations: 'images:save-annotations',
  imagesReadMarkings: 'images:read-markings',
  imagesRotate: 'images:rotate',
  imagesAutoOrient: 'images:auto-orient',
  /** v1.5.2：用户确认图片方向正确 */
  imagesConfirmOrientation: 'images:confirm-orientation',
  /** v1.5.3：本机学习库统计 / 导出 */
  learningStats: 'learning:stats',
  learningExport: 'learning:export',
  /** v1.5.4：用现有样本立即学习并激活截图框校准 */
  learningActivate: 'learning:activate',
  /** v1.5.4：停用手动激活的截图框校准 */
  learningDeactivate: 'learning:deactivate',
  questionsRecrop: 'questions:recrop',
  questionsSolve: 'questions:solve',
  questionsSolvePage: 'questions:solve-page',
  questionsLookup: 'questions:lookup',
  /** v1.7：人工确认单道题的统一题型分类（选择题/填空题/计算题/解答题）。 */
  questionsSetType: 'questions:set-type',
  questionsResolveScope: 'questions:resolve-scope',
  validationRebuildDebug: 'validation:rebuild-debug',
  jobAnalyze: 'job:analyze',
  jobRegenerate: 'job:regenerate',
  /** v1.4.1：只重新识别一张图片（框选后单页重识别） */
  jobsAnalyzeImage: 'jobs:analyze-image',
  /** v1.5.3：批量重新识别多张已人工修正框选的图片（一次性任务） */
  jobsAnalyzeImages: 'jobs:analyze-images',
  jobCancel: 'job:cancel',
  jobEvent: 'job:event',
  /** v1.5：任务状态快照查询（页面重挂载/刷新后恢复） */
  jobsList: 'jobs:list',
  /** v1.5：任务状态广播（与旧 job:event 并行发送，旧调用方不受影响） */
  taskEvent: 'task:event',
  /** v1.5：用户关闭已完成任务卡片 */
  jobsDismiss: 'jobs:dismiss',
  /** v1.5：人工截图（框选绑定题目 / 确认 / 跳过） */
  questionsManualCrop: 'questions:manual-crop',
  questionsConfirmScreenshot: 'questions:confirm-screenshot',
  /** v1.5.3：一次性确认所有低风险待确认截图 */
  questionsConfirmLowRisk: 'questions:confirm-low-risk',
  questionsSkipScreenshot: 'questions:skip-screenshot',
  mindmapGenerate: 'mindmap:generate',
  /** v1.7：原有 Word 报告（递进 / 题型分类）。 */
  exportWord: 'export:word',
  /** v1.7：数学自主练习试卷（独立文档模式，不显示答案与解析）。 */
  exportPaper: 'export:paper',
  exportMindmapPng: 'export:mindmap-png',
  exportMindmapSvg: 'export:mindmap-svg',
  toast: 'ui:toast',
} as const;

export interface AtlasApi {
  app: {
    info(): Promise<AppInfo>;
    minimize(): Promise<void>;
    toggleMaximize(): Promise<boolean>;
    close(): Promise<void>;
    openPath(target: string): Promise<string>;
    showItemInFolder(target: string): Promise<void>;
    pickImages(): Promise<string[]>;
    openDataRoot(): Promise<string>;
    getPathForFile(file: File): string;
    /** 主窗口真正显示后触发，用于启动开屏动画，避免动画在隐藏窗口里提前播放 */
    onShown(handler: () => void): () => void;
    /** 开屏挂载晚于窗口显示时，主动查询窗口是否已经可见 */
    isWindowShown(): Promise<boolean>;
  };
  settings: {
    get(): Promise<PublicSettings>;
    update(patch: SettingsPatch): Promise<PublicSettings>;
    test(draft: Partial<PublicSettings['api']> & { apiKey?: string | null }): Promise<TestConnectionResult>;
  };
  notebooks: {
    list(): Promise<NotebookSummary[]>;
    get(id: string): Promise<Notebook>;
    create(input: CreateNotebookInput): Promise<Notebook>;
    update(notebook: Notebook): Promise<Notebook>;
    remove(id: string): Promise<void>;
    importDemo(): Promise<Notebook | null>;
  };
  images: {
    add(
      notebookId: string,
      filePaths: string[],
    ): Promise<{ notebook: Notebook; images: SourceImage[]; errors: string[] }>;
    remove(notebookId: string, imageId: string): Promise<Notebook>;
    setPage(notebookId: string, imageId: string, page: number | null): Promise<Notebook>;
    setRegions(notebookId: string, imageId: string, regions: ImageRegion[]): Promise<Notebook>;
    saveAnnotations(
      notebookId: string,
      imageId: string,
      regions: ImageRegion[],
      markings: UserMarking[],
    ): Promise<Notebook>;
    readMarkingTexts(notebookId: string, imageId: string): Promise<Notebook>;
    /** v1.4：手动旋转标准图（顺时针 delta 度），同步转换所有坐标并重裁截图。 */
    rotate(notebookId: string, imageId: string, delta: 90 | 180 | 270): Promise<Notebook>;
    /** v1.4：对单张图片重新做方向检测与校正。 */
    autoOrient(notebookId: string, imageId: string): Promise<Notebook>;
    /** v1.5.2：确认当前方向正确（移出“方向待确认”列表）。 */
    confirmOrientation(notebookId: string, imageId: string): Promise<Notebook>;
  };
  /** v1.5.3：本地人工修正学习库（只存在 05-配置，不上传）。 */
  learning: {
    stats(): Promise<import('./types').LearningStatsView>;
    export(): Promise<{ path: string; samples: number }>;
    activate(notebookId: string): Promise<{
      calibration: LearningCalibrationView | null;
      notebookName?: string;
    }>;
    deactivate(notebookId: string): Promise<boolean>;
  };
  questions: {
    /** 按识别码查找题目（跨全部笔记）。 */
    lookup(code: string): Promise<QuestionLookupResult | null>;
    /**
     * v1.7：人工确认一道题的统一题型分类（传 null 清除人工确认）。
     * 写入 questionType / questionTypeSource=user 并持久化。
     */
    setType(
      notebookId: string,
      questionId: string,
      category: QuestionCategory | null,
    ): Promise<Notebook>;
    /** v1.6.3：只重新解题（答案/步骤/知识点/公式），不改变截图与来源图。 */
    solve(notebookId: string, questionIds: string[]): Promise<Notebook>;
    /** v1.6.3：重新框选后，解该来源页上的全部题目。 */
    solvePage(notebookId: string, imageId: string): Promise<Notebook>;
    /** v1.4：对单道题重新执行截图恢复（多级恢复引擎）。 */
    recrop(notebookId: string, questionId: string): Promise<Notebook>;
    /** v1.4：用户确认"标记范围不确定"题组要执行的子题。 */
    resolveScope(notebookId: string, input: ScopeConfirmInput): Promise<Notebook>;
    /** v1.5：人工框选截图并绑定到指定题目（人工结果优先于自动结果）。 */
    manualCrop(
      notebookId: string,
      input: ManualScreenshotInput,
    ): Promise<ManualScreenshotResult>;
    /** v1.5：确认当前自动截图（记为人工确认，防止被后续低置信度结果覆盖）。 */
    confirmScreenshot(notebookId: string, questionId: string): Promise<Notebook>;
    /** v1.5.3：批量确认低风险截图，返回更新后的笔记本与确认数量。 */
    confirmLowRiskScreenshots(
      notebookId: string,
    ): Promise<{ notebook: Notebook; confirmed: number }>;
    /** v1.5：暂时跳过这道题的截图（保留状态，不阻塞其他题目）。 */
    skipScreenshot(notebookId: string, questionId: string): Promise<Notebook>;
  };
  validation: {
    /** v1.4：重建开发调试报告（题目边界/截图状态/恢复前后对比），返回相对路径。 */
    rebuildDebug(
      notebookId: string,
      imageId?: string | null,
    ): Promise<{ reportRel?: string; previewRel?: string; directoryRel?: string }>;
  };
  jobs: {
    analyze(notebookId: string, options: AnalyzeOptions): Promise<JobStartResult>;
    /** v1.4.1：只重新识别一张图片（会先清理该页待确认/框内旧结果，其他页保留）。 */
    analyzeImage(notebookId: string, imageId: string, clientTaskId?: string): Promise<JobStartResult>;
    /** v1.5.3：批量重新识别这些图片（会先清理每张图的旧结果，再合并成一个任务）。 */
    analyzeImages(notebookId: string, imageIds: string[], clientTaskId?: string): Promise<JobStartResult>;
    regenerate(notebookId: string, options: AnalyzeOptions): Promise<JobStartResult>;
    cancel(jobId: string): Promise<boolean>;
    onEvent(handler: (event: JobEvent) => void): () => void;
    /** v1.5：读取主进程内存中所有任务快照（重挂载/刷新后恢复任务状态）。 */
    list(): Promise<TaskListResult>;
    /** v1.5：订阅统一任务状态广播；removedJobId 表示该任务已被移除。 */
    onTaskEvent(handler: (task: TaskStatus | null, removedJobId?: string) => void): () => void;
    /** v1.5：关闭已完成任务卡片。 */
    dismiss(jobId: string): Promise<boolean>;
  };
  mindmap: {
    generate(notebookId: string, clientTaskId?: string): Promise<Notebook>;
  };
  exporter: {
    /**
     * v1.7：Word 报告。
     * - 不传 options 或 mode=progressive：原有递进报告，行为与 v1.6.3 完全一致；
     * - mode=classified + categories：题型分类报告。
     */
    word(
      notebookId: string,
      clientTaskId?: string,
      options?: WordExportOptions,
    ): Promise<ExportResult>;
    /** v1.7：数学自主练习试卷（独立排版，不渲染答案/解析/步骤）。 */
    paper(
      notebookId: string,
      clientTaskId: string | undefined,
      options: PaperExportOptions,
    ): Promise<ExportResult>;
    mindmapPng(notebookId: string, dataUrl: string): Promise<ExportResult>;
    mindmapSvg(notebookId: string, svg: string): Promise<ExportResult>;
  };
}
