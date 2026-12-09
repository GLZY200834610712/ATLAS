/**
 * ATLAS v1.4 · Track B 截图一致性校验（纯函数，不依赖 Electron / 网络）
 *
 * 每次生成截图后独立校验并记录 `checks`（PLAN §3.3）：
 *  1. 文件存在、可解码、尺寸合理；
 *  2. 非空白（本地墨迹比例 / 方差）；
 *  3. 含目标题号（视觉读回）；
 *  4. 含题干关键片段（中文模糊匹配，字符二元组 Dice/包含度）；
 *  5. 选项数量匹配（读回）；
 *  6. 公式/图形未被截断（本地贴边墨迹 + 读回截断标记）；
 *  7. 图表完整（读回描述）；
 *  8. 未匹配其他题（读回题号集合里只有本题号，或至少有本题号且无冲突相邻题号）；
 *  9. 方向正常（标准图坐标系）；
 * 10. 可追溯（sourceImageId + bbox + 标准图尺寸 + orientation 完整）。
 *
 * 硬规则（不通过 → 必须进入下一恢复阶段，不允许直接结束）：
 *  - 文件缺失 / 无法解码 / 尺寸过小；
 *  - 空白图；
 *  - bbox 非法（越界、尺寸异常、宽高比异常）；
 *  - 读回题号"出现别的题号却没有本题号"（关联到其他题）；
 *  - 题号和题干都对不上。
 *
 * 软规则（扣分，可进入 PENDING_REVIEW，禁止当成精准截图）：
 *  - 题干相似度偏低但题号命中；
 *  - 读回出现截断标记 / 本地贴边墨迹过高；
 *  - 选项数量不匹配；出现相邻题号；图表不完整。
 *
 * 阈值集中在下面的常量里，并在恢复报告 / 最终报告中记录。
 */

import type {
  BBox,
  Confidence,
  QuestionItem,
  ScreenshotValidation,
  SubjectKind,
} from '../../shared/types';
import type { GrayImage } from './pagevision-core';
import {
  borderInkDensity,
  buildInkMask,
  isNearlyBlank,
} from './pagevision-core';

/* ------------------------------------------------------------------ */
/* 阈值常量（报告中必须原样记录）                                        */
/* ------------------------------------------------------------------ */

/** 题干中文模糊匹配阈值（字符二元组 Dice / 包含度取最大值）。 */
export const STEM_SIMILARITY_THRESHOLD = 0.55;
/** 参与题干比较的最短片段长度（去空白/标点后），太短不比较。 */
export const MIN_STEM_COMPARE_CHARS = 6;
/** 截图最小像素尺寸：低于该值视为“裁剪失败/不可用”。 */
export const MIN_CROP_WIDTH = 16;
export const MIN_CROP_HEIGHT = 12;
/** 裁剪框最小归一化尺寸（宽或高），低于该值视为 bbox 非法。 */
export const MIN_BBOX_SIDE = 0.012;
/** 裁剪图宽高比（w/h）合理区间，超出视为裁剪异常（如只剩一条线）。 */
export const MIN_CROP_ASPECT = 0.06;
export const MAX_CROP_ASPECT = 18;
/** 贴边墨迹密度上限（相对整图平均墨迹密度的倍数），超过视为可能截断文字/公式。 */
export const BORDER_INK_LIMIT = 2.2;
/** 裁剪实际像素尺寸与 bbox×源图尺寸的最大允许相对误差。 */
export const SIZE_MISMATCH_TOLERANCE = 0.08;
/** 单张候选图的 base64 体积下限（旧引擎的经验值：小于 900 字节基本是纯白/纯黑）。 */
export const MIN_CANDIDATE_BYTES = 900;

/** 读回文本为空时题干相似度记为 0（而不是“不适用”）。 */
export const EMPTY_READBACK_STEM_SCORE = 0;

/* ------------------------------------------------------------------ */
/* 题号归一化与匹配                                                      */
/* ------------------------------------------------------------------ */

/** 全角数字/小数点/括号 → 半角，方便题号比较。 */
export function toHalfWidth(value: string): string {
  return value
    .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/[．。]/g, '.')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/：/g, ':')
    .replace(/－/g, '-');
}

/** 去掉空白、标点与常见装饰符，只保留用于比较的字符（中文/字母/数字保留）。 */
export function normalizeForMatch(value: string): string {
  return toHalfWidth(value)
    .toLowerCase()
    .replace(/[\s·:：,、，。;；!！?？"'“”‘’‘’()（）[\]【】{}<>《》/\\|_\-—–~`@#$%^&*+=]/g, '');
}

/** 抽出大纲号（第一段数字，支持 1 / 1.09 / 21）。 */
export function extractMainNumber(value: string): string | null {
  const text = toHalfWidth(value).replace(/\s+/g, '');
  // "(1)" 这种只有小题号的读回不能被当成大纲号 1，否则 1.09 (1) 会被误匹配。
  if (/^\(/.test(text)) return null;
  const match = text.match(/\d+(?:\.\d+)?/);
  return match ? match[0] : null;
}

/** 抽出小题号：`1.09 (1)` / `1.09（2）` → "1" / "2"。 */
export function extractSubNumber(value: string): string | null {
  const match = toHalfWidth(value).match(/\(\s*(\d+)\s*\)/);
  return match ? match[1] : null;
}

/** 去掉前导零的小题号比较（"01" 与 "1" 视为同一小题）。 */
function normalizeSubPart(value: string): string {
  return value.replace(/^0+(?=\d)/, '');
}

export interface NumberLabel {
  main: string | null;
  sub: string | null;
}

export function parseNumberLabel(raw: string): NumberLabel {
  return {
    main: extractMainNumber(raw),
    sub: extractSubNumber(raw) !== null ? normalizeSubPart(extractSubNumber(raw) as string) : null,
  };
}

export function parseNumberLabels(seen: string[]): NumberLabel[] {
  return seen
    .map((raw) => parseNumberLabel(toHalfWidth(String(raw)).slice(0, 60)))
    .filter((label) => label.main !== null || label.sub !== null);
}

export interface NumberMatchResult {
  /** 目标题号是否实际出现在读回结果里。 */
  matched: boolean;
  /** 读回里出现的大纲号（去重）。 */
  seenMainNumbers: string[];
  /** 读回里出现了“别的题号”（目标大纲号之外的大纲号）。 */
  otherMainNumbers: string[];
  /** 同一大题下出现了别的小题号（例如目标是 1.09(1) 却读到 1.09(2)）。 */
  otherSubParts: string[];
  /** 硬失败：出现别的题号，但目标题号完全没出现（截图关联到了其他题）。 */
  wrongAssociation: boolean;
}

/**
 * 判断视觉读回结果里是否出现目标题号。
 *
 * 关键：不能先把括号删掉再抽大纲号。旧实现把 "1.09 (1)" 归一化成 "1.091"，
 * 再和读回的 "1.09" 比较，导致所有带小题号的题永远校验失败、截图被全部阻止。
 * 这里分开抽取「大纲号」和「小题号」，并兼容模型把 "1.09 (1)" 拆成
 * ["1.09","(1)"] 两个元素、全角括号、前导零等情况。
 */
export function numbersMatch(target: string, seen: string[]): boolean {
  return analyzeNumbers(target, seen).matched;
}

export function analyzeNumbers(target: string, seen: string[]): NumberMatchResult {
  const targetLabel = parseNumberLabel(target);
  const targetMain = targetLabel.main;
  const targetSub = targetLabel.sub;
  const labels = parseNumberLabels(seen);
  const mainSet = new Set<string>();
  for (const label of labels) if (label.main) mainSet.add(label.main);
  const seenMainNumbers = [...mainSet];
  if (!targetMain) {
    return {
      matched: false,
      seenMainNumbers,
      otherMainNumbers: seenMainNumbers,
      otherSubParts: [],
      wrongAssociation: seenMainNumbers.length > 0,
    };
  }
  const otherMainNumbers = seenMainNumbers.filter((main) => main !== targetMain);
  const sameMainLabels = labels.filter((label) => label.main === targetMain);
  const subLabels = labels.filter((label) => label.sub !== null);
  let matched: boolean;
  if (!targetSub) {
    matched = sameMainLabels.length > 0;
  } else {
    const hasMain = sameMainLabels.length > 0;
    const hasSub = labels.some(
      (label) => label.sub === targetSub && (label.main === targetMain || label.main === null),
    );
    if (hasMain) {
      // 读回模型只读到「大纲号」时，截图仍是整道大题，通常包含目标小题；
      // 只有当读回明确给出了小题号、但不是目标小题时才判失败（避免误杀整题截图）。
      if (!labels.some((label) => label.sub)) matched = true;
      else matched = hasSub;
    } else {
      // 只读回小题号（如 "(4)"）且没有读到冲突大纲号时，也认为命中，避免密集页误杀。
      matched = hasSub && otherMainNumbers.length === 0;
    }
  }
  const otherSubParts = targetSub
    ? [
        ...new Set(
          labels
            .filter((label) => label.main === targetMain && label.sub && label.sub !== targetSub)
            .map((label) => label.sub as string),
        ),
      ]
    : [];
  return {
    matched,
    seenMainNumbers,
    otherMainNumbers,
    otherSubParts,
    wrongAssociation: !matched && otherMainNumbers.length > 0,
  };
}

/* ------------------------------------------------------------------ */
/* 中文模糊匹配（字符二元组 Dice / 包含度）                              */
/* ------------------------------------------------------------------ */

function bigrams(value: string): Set<string> {
  const set = new Set<string>();
  for (let index = 0; index + 1 < value.length; index += 1) set.add(value.slice(index, index + 2));
  return set;
}

/** 字符二元组 Dice 系数：0（完全不同）~1（完全相同）。 */
export function bigramSimilarity(left: string, right: string): number {
  const a = normalizeForMatch(left);
  const b = normalizeForMatch(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = bigrams(a);
  const setB = bigrams(b);
  if (!setA.size || !setB.size) return 0;
  let common = 0;
  for (const item of setA) if (setB.has(item)) common += 1;
  return (2 * common) / (setA.size + setB.size);
}

/** 包含度：expected 的字符二元组有多大比例出现在 actual 里（适合“截图只拍到题干一部分”）。 */
export function bigramContainment(expected: string, actual: string): number {
  const a = normalizeForMatch(expected);
  const b = normalizeForMatch(actual);
  if (!a || !b) return 0;
  const setB = bigrams(b);
  const setA = bigrams(a);
  if (!setA.size) return 0;
  let common = 0;
  for (const item of setA) if (setB.has(item)) common += 1;
  return common / setA.size;
}

/**
 * 从题目原文里拆出可比较的题干片段（按行 / 句号 / 问号切分，去掉选项行）。
 * 题干可能很长，读回只会转录其中一两行；因此用“最佳片段”而不是整段比较。
 */
export function stemFragments(original: string): string[] {
  const raw = String(original || '');
  const lines = raw.split(/[\n\r]+/);
  const fragments: string[] = [];
  for (const line of lines) {
    const withoutOptions = line.replace(/^\s*(?:[A-Ha-h][.、)．]|[A-H]\s+|[A-H]\s*[.．、)])\s+.*/, '').trim();
    if (!withoutOptions) continue;
    for (const piece of withoutOptions.split(/[。；;！？!?]/)) {
      const normalized = normalizeForMatch(piece);
      if (normalized.length >= MIN_STEM_COMPARE_CHARS) fragments.push(piece);
    }
  }
  if (!fragments.length) {
    const whole = normalizeForMatch(raw);
    if (whole.length >= MIN_STEM_COMPARE_CHARS) return [raw];
    return [];
  }
  // 读回通常只覆盖前几行，限制比较片段数量，避免把答案/步骤当成题干。
  return fragments.slice(0, 6);
}

export interface StemSimilarityResult {
  score: number;
  compared: boolean;
  fragment: string | null;
}

/**
 * 题干关键片段相似度：取「字符二元组包含度」与「Dice」的较大值，并取所有片段里的最佳值。
 * 中英文混排、全角/半角、空格/标点差异都被 normalizeForMatch 抹平。
 */
export function stemSimilarity(original: string, readbackText: string): StemSimilarityResult {
  const fragments = stemFragments(original);
  const text = String(readbackText || '');
  if (!fragments.length) return { score: 0, compared: false, fragment: null };
  if (!normalizeForMatch(text)) return { score: EMPTY_READBACK_STEM_SCORE, compared: true, fragment: null };
  let best = 0;
  let bestFragment: string | null = null;
  for (const fragment of fragments) {
    const score = Math.max(bigramContainment(fragment, text), bigramSimilarity(fragment, text));
    if (score > best) {
      best = score;
      bestFragment = fragment;
    }
  }
  return { score: Number(best.toFixed(4)), compared: true, fragment: bestFragment };
}

/* ------------------------------------------------------------------ */
/* 校验输入类型                                                          */
/* ------------------------------------------------------------------ */

/** 引擎裁出来的一张截图（内存中即可，不要求已经落盘）。 */
export interface CropArtifact {
  /** 相对数据根目录的截图路径；page fallback 时可能是整页原图。 */
  path: string | null;
  /** 截图在标准图坐标系里的 bbox（整页截图 = [0,0,1,1]）。 */
  bbox: BBox | null;
  /** 截图实际像素尺寸。 */
  width: number;
  height: number;
  /** 来源标准图像素尺寸（用于校验 bbox→像素换算是否一致）。 */
  sourceWidth?: number;
  sourceHeight?: number;
  /** 解码后的灰度图（本地空白/贴边墨迹检测必需）。 */
  gray?: GrayImage | null;
  /** 文件是否存在 / 能否解码；引擎通过 ImageOps 探测后写入。 */
  exists?: boolean;
  decodable?: boolean;
  /** base64 体积（字节）；过小提示纯白图。 */
  bytes?: number;
}

/** 视觉读回的证据（由 VisionAdapter 从截图读出，和题目文字无关）。 */
export interface CropReadback {
  /** 图中出现的印刷题号。 */
  numbers: string[];
  /** 图中出现的题干文字（原文摘录，不做翻译）。 */
  text?: string;
  /** 图中选项数量；未知为 null。 */
  optionCount?: number | null;
  /** 是否出现半个公式 / 半行字等截断迹象。 */
  truncated?: boolean | null;
  /** 是否能看到公式（用于公式题校验；未知为 null）。 */
  formulaVisible?: boolean | null;
  /** 是否能看到图形/表格（用于图形题校验；未知为 null）。 */
  figureVisible?: boolean | null;
  /** 模型主观判断的「是否包含完整题干」，仅作参考，不作硬门槛。 */
  complete?: boolean | null;
  /** 模型给出的置信度。 */
  confidence?: Confidence | null;
  /** 原始读回 JSON（调试用）。 */
  raw?: string;
}

export interface ValidateOptions {
  /** 科目类型：英语题号重复，题号不能作为硬门槛。 */
  kind?: SubjectKind;
  /** 为 true 时题号不可靠（英语），题干相似度成为主要证据。 */
  numberUnreliable?: boolean;
  /** 题目读取的选项数量（question.options.length）；0 表示无选项。 */
  expectedOptions?: number;
  /** 是否要求可追溯信息完整（默认 false，仅日志记录）。 */
  requireTraceable?: boolean;
  /** 可追溯信息是否完整（引擎探测后传入）。 */
  traceable?: boolean;
  /** 截图方向是否正常（标准图）；默认 true。 */
  orientationOk?: boolean;
  /** 覆盖题干相似度阈值（测试用，默认 STEM_SIMILARITY_THRESHOLD）。 */
  minStemSimilarity?: number;
}

/** 校验明细：checks 的 key 固定，便于恢复报告与测试断言。 */
export interface TraceChecks extends Record<string, boolean | number | string> {
  /** 1. 文件存在 / 可解码 / 尺寸合理。 */
  file: boolean;
  /** 2. 非空白。 */
  blank: boolean;
  /** 3. 含目标题号（题号不可靠的英语题记为 true 并由 stem 兜底）。 */
  number: boolean;
  /** 4. 含题干关键片段。 */
  stem: boolean;
  /** 4b. 题干相似度数值（0~1）。 */
  stemScore: number;
  /** 5. 选项数量匹配（null 场景记 true 但单独记录 known）。 */
  options: boolean;
  /** 5b. 读回选项数量是否可用。 */
  optionsKnown: boolean;
  /** 6. 未检测到截断迹象（读回截断 or 贴边墨迹过高）。 */
  truncated: boolean;
  /** 6b. 贴边墨迹最大密度（相对整图墨迹密度的倍数）。 */
  borderInk: number;
  /** 6c. 贴边墨迹是否可能截断公式/文字。 */
  borderTruncated: boolean;
  /** 7. 图表完整（无图形要求时为 true）。 */
  figure: boolean;
  /** 8. 未关联到其他题（出现别的题号却没有本题号 → false）。 */
  crossQuestion: boolean;
  /** 8b. 读回里其他大题号的数量（0 表示只有本题）。 */
  otherNumberCount: number;
  /** 9. 方向正常（标准图）。 */
  orientation: boolean;
  /** 10. 溯源信息完整。 */
  traceable: boolean;
  /** bbox 合法且尺寸/宽高比正常。 */
  bbox: boolean;
  /** 裁剪宽高比（w/h）。 */
  aspect: number;
  /** 误差是否在容差内。 */
  sizeMatch: boolean;
  /** 读回是否提供（没有读回时题号/题干记为 null 语义由 numberReliable 表达）。 */
  readback: boolean;
}

function round(value: number, digits = 3): number {
  return Number(value.toFixed(digits));
}

function bboxIsValid(bbox: BBox | null): boolean {
  if (!Array.isArray(bbox) || bbox.length < 4) return false;
  const [x, y, w, h] = bbox.map(Number);
  if (![x, y, w, h].every((value) => Number.isFinite(value))) return false;
  if (w < MIN_BBOX_SIDE || h < MIN_BBOX_SIDE) return false;
  if (w > 1.001 || h > 1.001) return false;
  if (x < -0.001 || y < -0.001) return false;
  if (x + w > 1.001 || y + h > 1.001) return false;
  return true;
}

export interface LocalCheckResult {
  checks: TraceChecks;
  failures: string[];
  warnings: string[];
}

/** 只做本地（不需要模型）的校验：文件/空白/bbox/贴边墨迹/尺寸/方向/溯源。 */
export function validateLocal(
  question: Pick<QuestionItem, 'number'>,
  crop: CropArtifact,
  opts: ValidateOptions = {},
): LocalCheckResult {
  const failures: string[] = [];
  const warnings: string[] = [];
  const width = Math.max(0, Math.floor(crop.width || 0));
  const height = Math.max(0, Math.floor(crop.height || 0));
  const gray = crop.gray ?? null;
  const exists = crop.exists !== false && crop.decodable !== false;
  const fileOk =
    Boolean(crop.path) &&
    exists &&
    width >= MIN_CROP_WIDTH &&
    height >= MIN_CROP_HEIGHT &&
    Boolean(gray);
  if (!fileOk) {
    if (!crop.path) failures.push('截图文件为空');
    else if (!exists) failures.push('截图文件不存在或无法解码');
    else if (width < MIN_CROP_WIDTH || height < MIN_CROP_HEIGHT) {
      failures.push(`截图尺寸过小（${width}×${height}）`);
    } else if (!gray) failures.push('截图无法解码为灰度图，本地校验失败');
  }

  let blank = false;
  if (gray) {
    const result = isNearlyBlank(gray);
    blank = result.blank;
    if (blank) failures.push(`截图几乎空白（墨迹 ${round(result.ink, 4)}，方差 ${round(result.std, 1)}）`);
  } else {
    blank = true;
    failures.push('缺少像素数据，无法排除空白图');
  }

  const bboxOk = bboxIsValid(crop.bbox);
  const aspect = height > 0 ? width / height : 0;
  const aspectOk = aspect >= MIN_CROP_ASPECT && aspect <= MAX_CROP_ASPECT;
  if (!bboxOk) failures.push('截图 bbox 非法（越界或尺寸过小）');
  if (bboxOk && !aspectOk) {
    failures.push(`裁剪宽高比异常（${round(aspect, 2)}）`);
  }

  let sizeMatch = true;
  if (crop.bbox && crop.sourceWidth && crop.sourceHeight && width > 0 && height > 0) {
    const expectedWidth = crop.bbox[2] * crop.sourceWidth;
    const expectedHeight = crop.bbox[3] * crop.sourceHeight;
    const toleranceWidth = Math.max(4, expectedWidth * SIZE_MISMATCH_TOLERANCE);
    const toleranceHeight = Math.max(4, expectedHeight * SIZE_MISMATCH_TOLERANCE);
    sizeMatch =
      Math.abs(width - expectedWidth) <= toleranceWidth &&
      Math.abs(height - expectedHeight) <= toleranceHeight;
    if (!sizeMatch) {
      warnings.push(
        `截图实际像素 ${width}×${height} 与 bbox×源图 ${Math.round(expectedWidth)}×${Math.round(
          expectedHeight,
        )} 不一致`,
      );
    }
  }

  let borderInk = 0;
  let borderTruncated = false;
  if (gray) {
    const mask = buildInkMask(gray);
    const border = borderInkDensity(mask, gray.width, gray.height, [0, 0, 1, 1]);
    borderInk = border.max;
    borderTruncated = border.max > BORDER_INK_LIMIT;
    if (borderTruncated) {
      warnings.push(`贴边墨迹密度 ${round(border.max, 2)} 超过阈值 ${BORDER_INK_LIMIT}（可能截断文字/公式）`);
    }
  }

  const orientationOk = opts.orientationOk !== false;
  if (!orientationOk) failures.push('截图方向不是标准图方向');

  const traceable = opts.traceable !== false;
  if (!traceable) {
    const message = '溯源信息不完整（sourceImageId / bbox / 标准图尺寸 / orientation）';
    if (opts.requireTraceable) failures.push(message);
    else warnings.push(message);
  }

  const checks: TraceChecks = {
    file: fileOk,
    blank: !blank,
    number: false,
    stem: false,
    stemScore: 0,
    options: true,
    optionsKnown: false,
    truncated: !borderTruncated,
    borderInk: round(borderInk, 2),
    borderTruncated,
    figure: true,
    crossQuestion: true,
    otherNumberCount: 0,
    orientation: orientationOk,
    traceable,
    bbox: bboxOk && aspectOk,
    aspect: round(aspect, 2),
    sizeMatch,
    readback: false,
  };
  void question;
  return { checks, failures, warnings };
}

function scoreFromChecks(checks: TraceChecks): number {
  if (!checks.file || !checks.blank || !checks.bbox || !checks.orientation) return 0;
  let score = 1;
  if (checks.readback) {
    if (!checks.number) score -= 0.32;
    score -= (1 - Number(checks.stemScore)) * 0.26;
    if (!checks.options) score -= 0.05;
    if (!checks.figure) score -= 0.05;
    if (!checks.crossQuestion) score -= 0.12;
    if (!checks.truncated) score -= 0.14;
  }
  if (checks.borderTruncated) score -= 0.08;
  if (!checks.bbox) score -= 0.2;
  if (!checks.sizeMatch) score -= 0.04;
  if (Number(checks.otherNumberCount) > 0 && checks.number) {
    score -= Math.min(0.06, Number(checks.otherNumberCount) * 0.02);
  }
  if (!checks.traceable) score -= 0.03;
  return round(Math.max(0, Math.min(1, score)), 3);
}

/**
 * 核心入口：校验一张截图是否与题目一致。
 *
 * @param question 题目（题号 / 原文 / 选项数量）
 * @param crop 截图（本地像素 + bbox + 路径）
 * @param readback 视觉读回证据；传 null 表示本次没有读回（不做题号/题干判定，
 *                 但 raw local 校验仍会执行）。
 * @param opts 科目 / 阈值 / 溯源信息等
 */
export function validateQuestionCrop(
  question: Pick<QuestionItem, 'number' | 'original' | 'options'>,
  crop: CropArtifact,
  readback: CropReadback | null,
  opts: ValidateOptions = {},
): ScreenshotValidation {
  const local = validateLocal(question, crop, opts);
  const checks = local.checks;
  const failures = [...local.failures];
  const warnings = [...local.warnings];
  const numberUnreliable = opts.numberUnreliable === true || opts.kind === 'english';
  const minSimilarity = typeof opts.minStemSimilarity === 'number'
    ? opts.minStemSimilarity
    : STEM_SIMILARITY_THRESHOLD;

  if (readback) {
    checks.readback = true;
    const numeric = analyzeNumbers(question.number, readback.numbers);
    checks.otherNumberCount = numeric.otherMainNumbers.length;
    // 英语题号在同一页会重复，读回出现其他 1/2/3 不能作为“关联到其他题”的硬证据。
    checks.crossQuestion = numberUnreliable ? true : !numeric.wrongAssociation;
    checks.number = numberUnreliable ? true : numeric.matched;
    if (numberUnreliable) {
      // 英语题号在同一页会重复，题号不能作为关联证据；题干相似度为主证据。
      if (numeric.matched) checks.number = true;
    } else if (!numeric.matched) {
      if (numeric.wrongAssociation) {
        failures.push(
          `读回题号 [${readback.numbers.join(' / ') || '空'}] 未包含目标 ${question.number}，关联到了其他题`,
        );
      } else {
        warnings.push(`读回未确认题号（读到 [${readback.numbers.join(' / ') || '空'}]）`);
      }
    } else if (numeric.otherMainNumbers.length > 0) {
      warnings.push(`截图含相邻题号 [${numeric.otherMainNumbers.join(', ')}]`);
    }

    const stem = stemSimilarity(question.original || '', readback.text || '');
    if (stem.compared) {
      checks.stemScore = stem.score;
      checks.stem = stem.score >= minSimilarity;
      if (!checks.stem) {
        warnings.push(`题干相似度 ${stem.score} < 阈值 ${minSimilarity}`);
      }
    } else {
      // 题目原文太短（例如只有一个公式），无法做题干比较：不作硬失败。
      checks.stem = true;
      checks.stemScore = 1;
    }

    const expectedOptions = typeof opts.expectedOptions === 'number'
      ? opts.expectedOptions
      : (question.options?.length ?? 0);
    if (typeof readback.optionCount === 'number' && readback.optionCount > 0 && expectedOptions > 0) {
      checks.optionsKnown = true;
      checks.options = readback.optionCount === expectedOptions;
      if (!checks.options) {
        warnings.push(`选项数量不匹配：读回 ${readback.optionCount}，题目 ${expectedOptions}`);
      }
    }

    if (readback.truncated === true) {
      checks.truncated = false;
      warnings.push('读回检测到疑似截断（半个公式 / 半行字）');
    }
    if (readback.figureVisible === false) {
      checks.figure = false;
      warnings.push('读回未看到题目图形/表格');
    }
  } else {
    // 没有读回：题号/题干无法确认，记录但不硬失败（由引擎决定 PENDING_REVIEW）。
    checks.number = false;
    checks.stem = false;
    checks.stemScore = 0;
    if (!numberUnreliable) warnings.push('没有视觉读回，无法确认题号与题干');
  }

  const bothMissing = checks.readback && !numberUnreliable && !checks.number && !checks.stem;
  if (bothMissing) failures.push('读回题号与题干都对不上，无法确认截图对应本题');

  // 硬规则：空白 / 文件 / bbox / 方向 / 关联到其他题 / 题号+题干全错。
  const passed =
    checks.file &&
    checks.blank &&
    checks.bbox &&
    checks.orientation &&
    checks.crossQuestion &&
    (opts.requireTraceable ? checks.traceable : true) &&
    !bothMissing &&
    (!checks.readback || numberUnreliable || checks.number || checks.stem);

  const note = passed
    ? `通过${checks.number ? '：题号命中' : '：题干匹配（题号不可靠）'}${
        checks.stemScore > 0 ? `，题干相似度 ${checks.stemScore}` : ''
      }${warnings.length ? `；提示：${warnings.slice(0, 2).join('；')}` : ''}`
    : `未通过：${failures[0] ?? warnings[0] ?? '截图与题目无法确认一致'}`;
  return {
    passed,
    score: scoreFromChecks(checks),
    checks: checks as unknown as Record<string, boolean | number | string>,
    note,
    checkedAt: Date.now(),
  };
}

/** 整页兜底 / 无读回场景的本地校验（不做题号/题干判定）。 */
export function validateWithoutReadback(
  question: Pick<QuestionItem, 'number'>,
  crop: CropArtifact,
  opts: ValidateOptions = {},
): ScreenshotValidation {
  const local = validateLocal(question, crop, opts);
  const checks = local.checks;
  checks.number = false;
  checks.stem = false;
  const passed = checks.file && checks.blank && checks.bbox && checks.orientation;
  const note = passed
    ? `本地校验通过（未做视觉读回）：${local.warnings[0] ?? '截图可解码、非空白、bbox 合法'}`
    : `本地校验未通过：${local.failures[0] ?? '未知原因'}`;
  return {
    passed,
    score: scoreFromChecks(checks),
    checks: checks as unknown as Record<string, boolean | number | string>,
    note,
    checkedAt: Date.now(),
  };
}

/**
 * 「精准截图」判定：MATCHED / RECOVERED 必须满足。
 * 1. validate.passed（无硬矛盾）；
 * 2. 题号命中（英语题号不可靠时由题干承担）；
 * 3. 题干相似度达标（或题目太短无法比较）；
 * 4. 读回没有截断迹象。
 */
export function isPreciseValidation(
  validation: ScreenshotValidation | null | undefined,
  opts: { numberUnreliable?: boolean } = {},
): boolean {
  if (!validation || !validation.passed) return false;
  const checks = validation.checks;
  const numberOk = checks.number === true || opts.numberUnreliable === true;
  const stemOk = checks.stem === true;
  const truncated = checks.truncated === false;
  return numberOk && stemOk && !truncated;
}

/**
 * v1.5.3：是否值得尝试“自动向外扩边”修复截断提示。
 *
 * 真实日志显示：大量 PENDING_REVIEW 属于「题号命中、题干相似度很高，
 * 只因为读回疑似截断 / 贴边墨迹略高于阈值」；直接要求人工确认会淹没用户。
 * 这类候选先尝试把 bbox 四周各扩 1.2% / 2.5%，再本地复检：
 * 扩边后没有贴边墨迹、非空白、bbox 合法 → 允许降级为 RECOVERED（不冒充 MATCHED）。
 */
export function shouldAttemptTruncationRepair(
  validation: ScreenshotValidation | null | undefined,
  opts: { numberUnreliable?: boolean } = {},
): boolean {
  if (!validation || !validation.passed) return false;
  const checks = validation.checks;
  const numberOk = checks.number === true || opts.numberUnreliable === true;
  const stemOk = checks.stem === true;
  const stemScore = Number(checks.stemScore) || 0;
  // 只有“本地几何确实贴边裁断”才自动扩边；仅凭读回一句话（贴边墨迹正常）
  // 不静默接受，避免把上下文错位当成精准截图。读回-only 的情况交给
  // 「批量确认低风险截图」让用户一次性处理。
  return (
    numberOk &&
    stemOk &&
    checks.borderTruncated === true &&
    checks.truncated === false &&
    stemScore >= 0.75
  );
}

/** v1.5.3：把归一化 bbox 向四周扩展 pad（同时夹紧到页面内）。 */
export function expandNormalizedBBox(bbox: BBox, pad: number): BBox {
  const safePad = Math.max(0, Math.min(0.1, Number(pad) || 0));
  const x = Math.max(0, Math.min(1, bbox[0] - safePad));
  const y = Math.max(0, Math.min(1, bbox[1] - safePad));
  const right = Math.max(0, Math.min(1, bbox[0] + bbox[2] + safePad));
  const bottom = Math.max(0, Math.min(1, bbox[1] + bbox[3] + safePad));
  return [x, y, Math.max(0.02, right - x), Math.max(0.02, bottom - y)];
}

/** 从恢复报告读回的原始证据是否足以进入 PENDING_REVIEW（有题号或题干证据）。 */
export function hasAssociationEvidence(
  validation: ScreenshotValidation | null | undefined,
  opts: { numberUnreliable?: boolean } = {},
): boolean {
  if (!validation) return false;
  const checks = validation.checks;
  return (
    checks.crossQuestion === true &&
    (checks.number === true || checks.stem === true || opts.numberUnreliable === true)
  );
}
