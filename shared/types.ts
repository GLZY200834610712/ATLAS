/** ATLAS 共享类型：主进程与渲染进程都从这里取类型定义。 */

export type SubjectId =
  | 'math'
  | 'physics'
  | 'chemistry'
  | 'biology'
  | 'english'
  | 'chinese'
  | 'other';

export type SubjectKind = 'notes' | 'stem' | 'english';
export type ThemeMode = 'light' | 'dark' | 'auto';
export type LlmProtocol = 'openai' | 'gemini';

export interface SubjectMeta {
  id: SubjectId;
  name: string;
  short: string;
  kind: SubjectKind;
  color: string;
  gradient: [string, string];
}

export interface NotebookStats {
  images: number;
  analyzed: number;
  pages: number;
  questions: number;
  /** 英语听力中页面没有手写答案、已标记为缺答案的题数 */
  missingAnswers?: number;
  highlights: number;
  sections: number;
  tokens: number;
}

export type ImageStatus = 'pending' | 'processing' | 'done' | 'error';

/* ------------------------------------------------------------------ */
/* v1.4：图片方向（Auto Orientation Correction）                        */
/* ------------------------------------------------------------------ */

/** 归一化矩形 [x, y, w, h]，0~1。 */
export type BBox = [number, number, number, number];

/** 顺时针旋转角度（原图 → 标准图）。 */
export type RotationAngle = 0 | 90 | 180 | 270;

/** 方向校正来源。legacy = 1.3.0 之前导入、当时没有单独原图的旧数据。 */
export type OrientationMethod = 'exif' | 'local' | 'vision' | 'analysis' | 'user' | 'legacy' | 'none';

export type OrientationConfidence = 'high' | 'medium' | 'low';

export interface OrientationCandidateScore {
  rotation: RotationAngle;
  score: number;
  rank: number;
}

export interface OrientationLogEntry {
  at: number;
  action: string;
  rotation?: RotationAngle;
  detail?: string;
}

/**
 * 一张图片的方向记录。
 * - original：导入后、自动检测前的像素（EXIF 方向已烘焙）。
 * - standard：所有下游（OCR / 定位 / 截图 / 导出）使用的唯一标准图。
 */
export interface OrientationRecord {
  /** 原始 EXIF Orientation（1~8），没有则为 null。 */
  exifOrientation: number | null;
  /** 导入时按 EXIF 烘焙进原图的顺时针旋转。 */
  exifRotation: RotationAngle;
  /** 原图 → 标准图的累积顺时针旋转。 */
  appliedRotation: RotationAngle;
  /** 自动检测给出的旋转（不含 EXIF / 用户手动）。 */
  detectedRotation: RotationAngle;
  method: OrientationMethod;
  confidence: OrientationConfidence;
  candidateScores: OrientationCandidateScore[];
  /** auto = 高置信度已自动校正；preview = 已校正但建议确认；confirm = 保留原图待确认；none = 无需/未处理 */
  decision: 'auto' | 'preview' | 'confirm' | 'none';
  /** 本地检测无法区分 0/180，需要主识别模型判定。 */
  ambiguous180: boolean;
  originalSize: { width: number; height: number };
  standardSize: { width: number; height: number };
  checkedAt: number | null;
  userOverride: boolean;
  /** v1.5.2：用户明确确认“方向正确”的时间；存在时不再进入待确认列表。 */
  confirmedAt?: number | null;
  log: OrientationLogEntry[];
}

/* ------------------------------------------------------------------ */
/* v1.4：题目截图溯源（Question-to-Image Traceability）                  */
/* ------------------------------------------------------------------ */

/** 截图状态：只有通过独立校验的截图才算 MATCHED，恢复成功记 RECOVERED。 */
export type ScreenshotStatus = 'MATCHED' | 'RECOVERED' | 'PAGE_FALLBACK' | 'PENDING_REVIEW' | 'NOT_FOUND';

/** 六阶段恢复引擎的一次尝试记录。 */
export interface ScreenshotAttempt {
  stage: 1 | 2 | 3 | 4 | 5 | 6;
  method: string;
  bbox?: BBox;
  ok: boolean;
  reason?: string;
  at: number;
}

/** 截图一致性校验结果（空白/题号/题干/选项/公式/图表/串题/方向/可追溯）。 */
export interface ScreenshotValidation {
  passed: boolean;
  score: number;
  checks: Record<string, boolean | number | string>;
  note?: string;
  checkedAt: number;
}

export interface ScreenshotTrace {
  status: ScreenshotStatus;
  path: string | null;
  bbox: BBox | null;
  validated: boolean;
  recovered: boolean;
  pageFallback: boolean;
  attempts: ScreenshotAttempt[];
  validation?: ScreenshotValidation;
  note?: string;
  checkedAt: number;
  /**
   * v1.5：人工确认 / 人工截图记录。
   * 一旦存在，自动恢复流程不得覆盖（见 crop-audit / question-trace 的保护判断）。
   */
  manual?: ManualScreenshotRecord;
}

/** 一道题的完整溯源信息（question_id 贯穿原图 → 标准图 → 截图 → 文档）。 */
export interface QuestionTrace {
  questionId: string;
  sourceImageId: string | null;
  /** 来源页面 ID：<imageId>:<page>，用于跨页题与双页书。 */
  sourcePageId: string | null;
  sourcePage: number | null;
  originalWidth: number;
  originalHeight: number;
  standardWidth: number;
  standardHeight: number;
  /** 标准图相对原图的方向旋转。 */
  orientation: RotationAngle;
  coordSpace: 'standard';
  bbox: BBox | null;
  recognitionConfidence: Confidence;
  screenshot: ScreenshotTrace;
}

/** 视觉标记与题目层级的选择状态。 */
export type SelectionState =
  | 'SELECTED'
  | 'NOT_SELECTED'
  | 'INHERITED_SELECTED'
  | 'INHERITED_NOT_SELECTED'
  | 'UNCERTAIN';

export interface ScopeSubpartState {
  label: string;
  state: SelectionState;
  questionId?: string | null;
  bbox?: BBox | null;
  reason?: string;
}

/** 题组：父题（可含多个小题）的一次范围解析结果。 */
export interface ScopeGroup {
  id: string;
  parentQuestionId: string | null;
  parentNumber: string;
  page: number | null;
  sourceImageId: string | null;
  bbox: BBox | null;
  subparts: ScopeSubpartState[];
  resolution: 'auto' | 'confirmed' | 'pending';
  evidence?: string;
}

export interface ScopeEntry {
  questionId: string;
  number: string;
  state: SelectionState;
  reason: string;
}

/** 用户对"标记范围不确定"题组的确认结果（UI → 主进程）。 */
export interface ScopeConfirmSelection {
  /** 待确认的父题 questionId。 */
  questionId: string;
  /** 用户勾选要执行的小题标签，如 ["1","2"]；空数组表示整组都不执行。 */
  subparts: string[];
}

export interface ScopeConfirmInput {
  selections: ScopeConfirmSelection[];
}

/** 执行前待处理题目清单：解题/入库/导出只认这份 manifest。 */
export interface ScopeManifest {
  createdAt: number;
  questionFilter: 'marked_only' | 'all';
  groups: ScopeGroup[];
  entries: ScopeEntry[];
  unresolvedCount: number;
  /** 识别来源：本地几何解析 or 用户确认。 */
  source: 'auto' | 'user-confirmed';
  /** v1.5：无法归属到任何题目的视觉标记数量（不会自动扩大范围，记录以便提示）。 */
  unmatchedMarkCount?: number;
}

/** 用户在原图上框出的关注区域，坐标均为 0~1 的归一化值。 */
export interface ImageRegion {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  createdAt: number;
}

/** 用户在图片上手动画的横线标注，补足模型漏掉的画书内容。 */
export interface UserMarking {
  id: string;
  /** 横线起点 x（0~1） */
  x1: number;
  /** 横线终点 x（0~1） */
  x2: number;
  /** 横线所在的 y（0~1） */
  y: number;
  /** 用户补充的文字（可选） */
  note: string;
  createdAt: number;
}

export interface SourceImage {
  id: string;
  fileName: string;
  /** 相对数据根目录，例如 notebooks/<id>/images/<id>.jpg */
  relPath: string;
  thumbRelPath: string | null;
  width: number;
  height: number;
  page: number | null;
  status: ImageStatus;
  error: string | null;
  /** 非空时只识别这些框选区域，不再处理整页 */
  regions: ImageRegion[];
  /** 用户手动补画的横线，会被补录为画书摘录 */
  markings: UserMarking[];
  addedAt: number;
  analyzedAt: number | null;
  /**
   * v1.5.3：最近一次人工修改框选/标注的时间。
   * 用于「批量重新识别」队列：所有已人工修正但还没重新识别的图片一次性提交。
   */
  regionsUpdatedAt?: number | null;
  /** 是否已经做过方向判断（竖图/横图转正） */
  orientationChecked?: boolean;
  /** 原图（未做自动方向校正）相对数据根目录的路径；旧数据为空。 */
  originalRelPath?: string | null;
  /** 原图像素尺寸（EXIF 已烘焙）。 */
  originalWidth?: number;
  originalHeight?: number;
  /** 方向校正记录：原图 → 标准图，以及检测置信度与处理历史。 */
  orientation?: OrientationRecord;
  cropAudit?: {
    status: 'verified' | 'partial' | 'failed';
    note: string;
    previewRel?: string;
    reportRel?: string;
    checkedAt: number;
  };
}

export type NoteItemType = 'text' | 'bullet' | 'formula' | 'callout';

export interface NoteItem {
  id: string;
  type: NoteItemType;
  content: string;
  latex?: string;
  plain?: string;
}

export interface NoteSection {
  id: string;
  heading: string;
  level: number;
  items: NoteItem[];
  sourceImageId: string | null;
  page: number | null;
}

export interface QuestionStep {
  id: string;
  title: string;
  explanation: string;
}

export interface KnowledgePoint {
  id: string;
  name: string;
  explanation: string;
  formula?: string;
}

export interface FormulaItem {
  id: string;
  name: string;
  latex: string;
  plain: string;
  usage?: string;
}

export type Confidence = 'high' | 'medium' | 'low';

/* ------------------------------------------------------------------ */
/* v1.7：统一数学题型分类（题型分类报告 / 自主练习试卷共用）            */
/* ------------------------------------------------------------------ */

/**
 * 四种统一题型分类：
 * - choice   选择题：要求从给出的选项中选择答案
 * - fill     填空题：要求填写数值、表达式或数学结论
 * - calc     计算题：以数学计算、运算或推导为主要要求
 * - solution 解答题：要求完整过程、逻辑论证或综合推理
 *
 * 旧数据没有该字段，由 `shared/question-type.ts` 依据 `type` / `options` / `original`
 * 等既有字段确定性推断，不重新 OCR、不改写旧数据。
 */
export type QuestionCategory = 'choice' | 'fill' | 'calc' | 'solution';

/** 题型分类来源：user = 用户人工确认；model = 识别模型输出；rule = 本地规则推断。 */
export type QuestionCategorySource = 'user' | 'model' | 'rule';

export interface QuestionItem {
  id: string;
  /** 题号，如 "7" / "12(2)" */
  number: string;
  /** 页码，null 表示未知 */
  page: number | null;
  /** 题型文字：单选题 / 解答题 / 阅读理解 … */
  type: string;
  /**
   * v1.7：统一题型分类。缺省时由共享分类器按现有字段推断；
   * 该字段只做增量补充，不改变原有 `type` 展示文字。
   */
  questionType?: QuestionCategory;
  /** v1.7：分类来源；user 的人工确认优先级最高，不会被自动推断覆盖。 */
  questionTypeSource?: QuestionCategorySource;
  /** v1.7：分类置信度（high / medium / low）。 */
  questionTypeConfidence?: Confidence;
  /** v1.7：最近一次写入/人工确认时间（epoch ms）。 */
  questionTypeUpdatedAt?: number;
  /** 原题，包含选项描述 */
  original: string;
  options: string[];
  answer: string;
  steps: QuestionStep[];
  knowledgePoints: KnowledgePoint[];
  formulas: FormulaItem[];
  /** 英语题的答案出处 / 通用补充解析 */
  source: string;
  analysis: string;
  /** 题干局部图片，相对数据根目录 */
  image: string | null;
  sourceImageId: string | null;
  bbox: BBox | null;
  confidence: Confidence;
  /** v1.4：题目溯源（原图/标准图尺寸、方向、坐标系、截图恢复历史）。 */
  trace?: QuestionTrace;
  /** v1.4：截图状态（与 trace.screenshot.status 同步，便于列表/导出快速判断）。 */
  screenshotStatus?: ScreenshotStatus;
  /** v1.4：六阶段截图恢复尝试记录。 */
  cropAttempts?: ScreenshotAttempt[];
  /** v1.4：截图一致性校验明细。 */
  cropValidation?: ScreenshotValidation;
  /** v1.4：题目层级（父题/小题）。 */
  parentQuestionId?: string | null;
  questionLevel?: number;
  /** 小题编号，如 "1"；没有小题时为 null。 */
  subpart?: string | null;
  /** 父题大纲号，如 "1.13"；顶级题为自身大题号。 */
  parentNumber?: string | null;
  /** v1.5：模型未能识别真实题号（被遮挡/缺失），number 只是兜底序号。 */
  numberMissing?: boolean;
  /** v1.4：视觉标记解析出的选择状态。 */
  selection?: SelectionState;
  /** 选中/未选原因：parent-mark / sub-mark / user-confirm / region / rule / uncertain。 */
  selectionReason?: string;
  /** 该题自身的视觉标记 bbox（标准图坐标，0~1）。 */
  markBBox?: BBox | null;
  /** 是否有独立（非继承）的视觉标记。 */
  independentMark?: boolean;
  /** 标记范围无法确定，等待用户确认；不得自动解题/导出为已确认。 */
  scopePending?: boolean;
  /** 是否由页面上的圈画 / 荧光笔 / 横线主动选中 */
  selectedByMark?: boolean;
  /** 标记方式 */
  markType?: 'circle' | 'highlighter' | 'underline' | 'none' | string;
  /** 为什么被选中（模型给出的视觉证据） */
  selectionEvidence?: string;
  /** 截图是否经过视觉校验 */
  cropStatus?: 'verified' | 'corrected' | 'repaired' | 'failed' | 'unverified';
  /** 截图校验失败时的提示 */
  cropWarning?: string;
  /** v1.5：截图来自人工确认/人工框选（优先级高于自动结果）。 */
  screenshotManual?: boolean;
  /** v1.5：人工确认时间（epoch ms）。 */
  screenshotConfirmedAt?: number;
  /** v1.5：人工截图的来源图片 ID（为空时回退 trace.sourceImageId）。 */
  screenshotSourceImageId?: string | null;
  /** 英语听力/图片中没有手写答案时为 true，禁止编造答案 */
  answerMissing?: boolean;
  /** 英语题所属的单元/任务，用于区分重复的 1、2、3 */
  section?: string;
  /** 阅读题：答案依据在原文中的截图 */
  sourceImage?: string | null;
  sourceQuote?: string;
  sourceBbox?: [number, number, number, number] | null;
  subjectKind: SubjectKind;
  createdAt: number;
}

/** 识别码检索结果：题目 + 所属笔记 + 可用于展示的原图路径。 */
export interface QuestionLookupResult {
  code: string;
  notebookId: string;
  notebookName: string;
  question: QuestionItem;
  sourceImages: SourceImage[];
  createdAt: number;
  updatedAt: number;
}

export interface HighlightItem {
  id: string;
  text: string;
  note: string;
  page: number | null;
  book: string | null;
  image: string | null;
  sourceImageId: string | null;
  bbox: [number, number, number, number] | null;
  /** 是否由用户手动划线补录 */
  manual?: boolean;
  /** 对应图片上的手动划线 id */
  markingId?: string;
  createdAt: number;
}

export interface MindMapNode {
  id: string;
  title: string;
  detail?: string;
  children: MindMapNode[];
}

export interface NotebookUsage {
  promptTokens: number;
  completionTokens: number;
  calls: number;
}

export type NotebookStatus = 'empty' | 'processing' | 'ready' | 'partial' | 'error';

export interface NotebookMeta {
  id: string;
  name: string;
  subject: SubjectId;
  /** 用户自定义的学科名；为空时使用 subject 的默认名称 */
  customSubject: string;
  kind: SubjectKind;
  bookName: string;
  startPage: number | null;
  pageStep: number;
  questionHint: string;
  /** 用户在识别前写的备注，会作为额外上下文发给模型 */
  analysisNote: string;
  /** 是否读取手写答案/手写结论；关闭后只按印刷题目独立求解 */
  recognizeHandwriting: boolean;
  /** 是否生成「笔记」小节；false 时只生成题目与解析（旧数据默认 true） */
  includeNotes: boolean;
  accent: string;
  createdAt: number;
  updatedAt: number;
  status: NotebookStatus;
  stats: NotebookStats;
  usage: NotebookUsage;
  lastError: string | null;
}

export interface Notebook extends NotebookMeta {
  sourceImages: SourceImage[];
  sections: NoteSection[];
  questions: QuestionItem[];
  highlights: HighlightItem[];
  mindmap: MindMapNode | null;
  mindmapAt: number | null;
  /** v1.4：视觉标记范围解析后的执行清单；题目入库/导出以它为准。 */
  scope?: ScopeManifest | null;
}

export interface NotebookSummary {
  id: string;
  name: string;
  subject: SubjectId;
  customSubject: string;
  kind: SubjectKind;
  bookName: string;
  createdAt: number;
  updatedAt: number;
  status: NotebookStatus;
  stats: NotebookStats;
  accent: string;
  coverRelPath: string | null;
}

export interface CreateNotebookInput {
  name: string;
  subject: SubjectId;
  customSubject?: string;
  kind: SubjectKind;
  bookName?: string;
  startPage?: number | null;
  pageStep?: number;
  questionHint?: string;
  analysisNote?: string;
  recognizeHandwriting?: boolean;
  includeNotes?: boolean;
  accent?: string;
}

export interface ApiSettings {
  provider: string;
  protocol: LlmProtocol;
  baseUrl: string;
  model: string;
  visionModel: string;
  temperature: number;
  maxTokens: number;
  jsonMode: boolean;
  concurrency: number;
  timeoutSec: number;
  /**
   * v1.5（可选，旧 settings.json 缺省时由 normalizeApi 补默认值，全部向后兼容）：
   * - rpm：每分钟最大请求数（0/缺省 = 使用服务商保守默认，仅作为保护上限）
   * - tpm：每分钟最大 token 数（同上）
   * - maxRetries：429/5xx 的最大重试次数
   * - cache：是否复用相同请求的识别缓存（默认 true）
   */
  rpm?: number;
  tpm?: number;
  maxRetries?: number;
  cache?: boolean;
}

export interface AppearanceSettings {
  theme: ThemeMode;
  reduceMotion: boolean;
}

export interface StorageSettings {
  root: string;
  exportWordDir: string;
  exportMindmapDir: string;
}

export interface PublicSettings {
  version: number;
  api: ApiSettings;
  appearance: AppearanceSettings;
  storage: StorageSettings;
  hasApiKey: boolean;
  /** 设置文件里是否存在密钥（不代表一定能解密） */
  hasStoredKey: boolean;
  /** 密钥存在但解密失败时的错误信息 */
  apiKeyError: string | null;
  apiKeyPreview: string;
  onboardingDone: boolean;
}

export interface SettingsPatch {
  api?: Partial<ApiSettings>;
  appearance?: Partial<AppearanceSettings>;
  apiKey?: string | null;
  onboardingDone?: boolean;
}

export interface AppInfo {
  version: string;
  electron: string;
  chrome: string;
  platform: string;
  dataRoot: string;
  appPath: string;
  packaged: boolean;
}

export interface TestConnectionResult {
  ok: boolean;
  latencyMs?: number;
  model?: string;
  reply?: string;
  error?: string;
}

export type JobStage =
  | 'start'
  | 'image-start'
  | 'image-done'
  | 'image-error'
  | 'mindmap-start'
  | 'mindmap-done'
  | 'done'
  | 'error'
  | 'cancelled';

export interface JobEvent {
  jobId: string;
  notebookId: string;
  stage: JobStage;
  total: number;
  done: number;
  imageId?: string;
  message?: string;
  error?: string;
  notebook?: Notebook;
}

export interface JobStartResult {
  jobId: string;
  notebookId: string;
  total: number;
  /** v1.5：任务创建瞬间的真实状态快照（可选；旧调用方忽略即可）。 */
  task?: TaskStatus;
}

export interface AnalyzeOptions {
  generateMindmap: boolean;
  /** 仅重试失败/未处理的图片 */
  retryOnly?: boolean;
  /** 只生成题目与解析，不生成笔记小节（默认 true） */
  includeNotes?: boolean;
  /**
   * v1.5：渲染层预先生成的任务 ID。
   * 用于「点击开始后立刻显示加载动画」：UI 先用自己的 ID 建本地任务，
   * 主进程复用同一个 ID 广播真实状态，避免等待第一个事件造成空窗。
   * 缺省时主进程继续用 randomUUID 生成（完全向后兼容）。
   */
  clientTaskId?: string;
  /**
   * v1.5.3：只识别这些图片（批量重新识别已人工修正的图片）。
   * 缺省保持旧行为：识别全部未完成图片。
   */
  imageIds?: string[];
}

export interface ExportResult {
  path: string;
  filename: string;
  bytes: number;
  /** v1.7：本次生成的文档模式；旧调用方忽略即可。 */
  mode?: 'progressive' | 'classified' | 'exam';
  /** v1.7：文档实际包含的题型（按统一分类顺序）。 */
  categories?: QuestionCategory[];
  /** v1.7：文档实际包含的题目数。 */
  questions?: number;
  /** v1.7：因题型无法确定、未被收入分类报告/试卷的题目数（不会静默丢弃）。 */
  skippedUncategorized?: number;
  /** v1.4：文档生成后的数学公式内部校验摘要。 */
  math?: {
    formulas: number;
    rendered: number;
    degraded: number;
    issues: number;
    reportPath?: string;
  };
  /** v1.4：原题截图状态统计与恢复报告位置。 */
  screenshots?: {
    total: number;
    matched: number;
    recovered: number;
    pageFallback: number;
    pendingReview: number;
    notFound: number;
    reportPath?: string;
  };
}

/**
 * v1.7：Word 报告生成参数。
 * 不传或 `mode` 缺省 = 原有递进报告，调用方与旧行为完全兼容。
 */
export interface WordExportOptions {
  /** progressive = 原有页码/题号递进报告（默认）；classified = 题型分类报告。 */
  mode?: 'progressive' | 'classified';
  /** classified 模式使用：只生成这些题型（单选/多选/全选由界面控制）。 */
  categories?: QuestionCategory[];
  /** 人工确认的题型覆盖：key = questionId；写入后会持久化到 notebook.json。 */
  categoryOverrides?: Record<string, QuestionCategory>;
}

/** v1.7：自主练习试卷生成参数。 */
export interface PaperExportOptions {
  /** 必填：试卷包含哪些题型。 */
  categories: QuestionCategory[];
  /** 人工确认的题型覆盖：key = questionId。 */
  categoryOverrides?: Record<string, QuestionCategory>;
}

/** v1.5.3：本机人工修正学习库统计（设置页展示）。 */
export interface LearningCalibrationView {
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  samples: number;
  scope: 'notebook' | 'subject';
}

export interface LearningCalibrationCandidateView {
  notebookId: string;
  notebookName?: string;
  subject?: string;
  pairs: number;
  required: number;
  active: boolean;
  activated?: LearningCalibrationView;
  automatic?: LearningCalibrationView;
}

export interface LearningStatsView {
  total: number;
  byAction: Record<string, number>;
  lastAt: number | null;
  notebooks: number;
  file: string;
  bytes: number;
  /** v1.5.4：哪些笔记已积累可学习的人工截图修正、是否已激活。 */
  calibrations: LearningCalibrationCandidateView[];
}

export type ToastKind = 'success' | 'error' | 'info';

export interface ToastPayload {
  kind: ToastKind;
  title: string;
  detail?: string;
}

/* ------------------------------------------------------------------ */
/* v1.5：统一任务状态（Task Center / ATLAS Loading System）             */
/* ------------------------------------------------------------------ */

/** 任务类型：决定 UI 文案与「查看进度」跳转目标。 */
export type TaskType =
  | 'analyze'
  | 'regenerate'
  | 'analyze-image'
  | 'analyze-images'
  | 'mindmap'
  | 'export'
  | 'marking-ocr';

/** 任务状态：starting = UI 已本地登记、等主进程确认；waiting = 限流退避等待。 */
export type TaskState = 'starting' | 'running' | 'waiting' | 'done' | 'error' | 'cancelled';

/**
 * 真实执行阶段（只由主进程在对应代码位置上报，UI 不猜测）。
 * 不用字符串字面量数组之外的值，便于穷举文案。
 */
export type TaskStage =
  | 'queued'
  | 'preparing'
  | 'reading'
  | 'orienting'
  | 'recognizing'
  | 'analyzing-marks'
  | 'structuring'
  | 'tracing'
  | 'solving'
  | 'formulas'
  | 'validating'
  | 'mindmap'
  | 'exporting'
  | 'rate-limit'
  | 'done'
  | 'error'
  | 'cancelled';

/** 单个阶段的真实耗时（毫秒），由主进程测量，不伪造。 */
export interface TaskStageTiming {
  stage: TaskStage;
  startedAt: number;
  durationMs?: number;
}

/**
 * 一份完整任务状态快照。
 * 所有百分比只能来自 done/total（total > 0）或显式的真实统计；
 * 无法计算的场景 percent 必须缺省，UI 不得伪造百分比。
 */
export interface TaskStatus {
  jobId: string;
  notebookId: string;
  taskType: TaskType;
  state: TaskState;
  /** 当前真实阶段。 */
  stage: TaskStage;
  message?: string;
  total: number;
  done: number;
  /** 只有 total > 0 时才出现（0~1）。 */
  percent?: number;
  /** 已完成的题目数（真实统计，来自 notebook）。 */
  questions?: number;
  /** 已完成的画书数（真实统计，来自 notebook）。 */
  highlights?: number;
  currentImageId?: string;
  currentImageName?: string;
  /**
   * v1.5.1：当前任务中“正在处理”的图片 ID 集合（考虑并发，可能同时有多张）。
   * 渲染层用它给对应缩略图显示加载图标；为空数组表示当前没有在飞图片。
   */
  activeImageIds?: string[];
  /** 当前处理到第几张（1 起），仅当真实可统计时给出。 */
  currentIndex?: number;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  error?: string;
  /** 限流退避：预计恢复时间（epoch ms）。 */
  waitUntil?: number;
  /** 本次任务遇到的 429 / 限流次数。 */
  rateLimitHits?: number;
  /** 当前调度并发数（真实配置）。 */
  concurrency?: number;
  /** 各阶段真实耗时。 */
  timings?: TaskStageTiming[];
  /** 是否是本窗口发起的任务（用于多任务排序，不参与业务判断）。 */
  local?: boolean;
}

/** `jobs:list` 的返回：主进程当前内存中的任务快照。 */
export interface TaskListResult {
  tasks: TaskStatus[];
  at: number;
}

/* ------------------------------------------------------------------ */
/* v1.5：人工截图（人工框选 / 人工确认）                                */
/* ------------------------------------------------------------------ */

/** 人工框选的单个区域，坐标一律是「来源图片像素坐标系」的归一化值 0~1。 */
export interface ManualCropRegion {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 人工截图记录：写入 QuestionTrace.screenshot.manual，用来保证人工结果优先级。 */
export interface ManualScreenshotRecord {
  confirmedAt: number;
  /** editor = 人工截图编辑器重新框选；confirm = 对自动结果点击「确认」；skip = 用户选择暂时跳过。 */
  source: 'editor' | 'confirm' | 'skip';
  /** 框选区域（skip / confirm 时可能是单个整图区域或已有 bbox）。 */
  regions: BBox[];
  imageId: string;
  sourcePageId: string | null;
  /** true = 从 originalRelPath 原图裁剪；false/缺省 = 从标准图裁剪。 */
  useOriginal: boolean;
  layout: 'combined' | 'separate';
  /** 生成的人工截图相对路径（按用户框选顺序）。 */
  images: string[];
}

/** 人工截图编辑器提交给主进程的输入。 */
export interface ManualScreenshotInput {
  questionId: string;
  imageId: string;
  /** 人工框选区域（标准图坐标，0~1）；separate 布局时每个区域各成一张图。 */
  regions: ManualCropRegion[];
  /** combined = 多区域按阅读顺序合成一张（默认）；separate = 每区域各一张。 */
  layout?: 'combined' | 'separate';
  /** 从原图（originalRelPath）裁剪，默认 false = 标准图。 */
  useOriginal?: boolean;
  /** 是否记为「人工确认」（默认 true）。 */
  confirm?: boolean;
}

export interface ManualScreenshotResult {
  notebook: Notebook;
  questionId: string;
  /** 生成的人工截图相对路径。 */
  images: string[];
  screenshotStatus: ScreenshotStatus;
  /** 主进程是否真的写入了人工记录。 */
  applied: boolean;
}

/** 一道题「需要人工确认截图」的判定结果（渲染层从 notebook 推导，主进程同规则可复用）。 */
export interface ScreenshotConsultItem {
  questionId: string;
  number: string;
  page: number | null;
  sourceImageId: string | null;
  status: ScreenshotStatus;
  /** 不确定原因的可读文案。 */
  reason: string;
  /** 当前截图（可能是整页兜底图）。 */
  previewRel: string | null;
  /** 系统认为可能匹配的原图区域。 */
  bbox: BBox | null;
}
