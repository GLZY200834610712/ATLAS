/**
 * ATLAS v1.5 · 统一容量上限（前端 / 主进程 / 测试共用）
 *
 * 设计原则：
 * - 先集中常量，再分别改前后端，避免“只改前端上限、后端仍然截断”；
 * - 上限是「稳定性保护」，不是业务能力上限：超出时返回 truncated 计数并提示用户，
 *   禁止静默丢数据；
 * - 旧数据没有这些字段时全部按默认值处理，无需迁移。
 */

export const LIMITS = {
  /** 单张图片允许的用户框选区域数量（识别范围）。 */
  regionsPerImage: 24,
  /** 单张图片允许的用户手动划线数量（补录画书）。 */
  markingsPerImage: 48,
  /** 单页模型返回的视觉标记（marks）数量上限。 */
  marksPerPage: 500,
  /** 单页模型返回的题目数量上限。 */
  questionsPerPage: 50,
  /** 单页模型返回的画书（highlights）数量上限。 */
  highlightsPerPage: 80,
  /** 单页模型返回的笔记小节数量上限。 */
  sectionsPerPage: 24,
  /** 单个题组允许的小题数量（ScopeGroup.subparts）。 */
  subpartsPerGroup: 32,
  /** 人工截图编辑器单次允许的框选区域数量。 */
  manualCropRegions: 32,
  /** 单张图片最多允许的框选区域识别调用数（每区域 1 次视觉调用）。 */
  regionVlmCalls: 24,
  /** 划线补录文字时，一次视觉请求最多携带的裁剪图数量（分批发送）。 */
  markingOcrBatch: 6,
  /** 列表首屏渲染条数（超出后分页/展开，避免一次渲染过多 DOM）。 */
  listInitialRows: 40,
} as const;

export interface LimitResult<T> {
  items: T[];
  truncated: number;
  total: number;
}

/**
 * 带统计的截断：保留前 max 条，返回被截断数量。
 * 调用方应当在 truncated > 0 时向上层报告（日志 / 任务状态 / UI 提示），不得静默。
 */
export function limitWithReport<T>(items: unknown, max: number): LimitResult<T> {
  const input = Array.isArray(items) ? (items as T[]) : [];
  const limit = Math.max(1, Math.round(Number(max) || 1));
  if (input.length <= limit) {
    return { items: input, truncated: 0, total: input.length };
  }
  return {
    items: input.slice(0, limit),
    truncated: input.length - limit,
    total: input.length,
  };
}

/** 进度条/任务面板使用的上限文案（真实数字，避免写死）。 */
export function limitLabel(max: number): string {
  return max >= 1000 ? `${Math.round(max / 100) / 10}k` : String(max);
}
