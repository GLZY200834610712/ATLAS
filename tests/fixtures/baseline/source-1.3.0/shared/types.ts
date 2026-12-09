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

export interface QuestionItem {
  id: string;
  /** 题号，如 "7" / "12(2)" */
  number: string;
  /** 页码，null 表示未知 */
  page: number | null;
  /** 题型文字：单选题 / 解答题 / 阅读理解 … */
  type: string;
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
}

export interface AnalyzeOptions {
  generateMindmap: boolean;
  /** 仅重试失败/未处理的图片 */
  retryOnly?: boolean;
  /** 只生成题目与解析，不生成笔记小节（默认 true） */
  includeNotes?: boolean;
}

export interface ExportResult {
  path: string;
  filename: string;
  bytes: number;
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

export type ToastKind = 'success' | 'error' | 'info';

export interface ToastPayload {
  kind: ToastKind;
  title: string;
  detail?: string;
}
