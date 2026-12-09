/**
 * ATLAS v1.4 · Track C · 题目层级（纯函数，主进程 / 渲染层 / 测试共用）
 *
 * 输入一页/一册题目列表（题号 + 文本 + bbox + 页码），输出父子树与阅读顺序：
 *   1. 阅读顺序：按页面/来源图分组，用 x 中心聚类 + coords.sameColumn 识别分栏，
 *      双栏页面按「左栏 y 排序 → 右栏 y 排序」；跨页按页码排序。
 *   2. 父子判定：综合「模型提示 parent_number / subpart」「编号前缀」
 *      「bbox 包含 / 上下相邻」「阅读顺序」四类证据打分，不机械按编号字符串。
 *   3. 父题 bbox：父题自己有 bbox 时保留；没有时用子题 bbox 并集扩展。
 *      另给出 spanBBox（自身 bbox ∪ 所有子题 bbox），供范围解析判断“整组覆盖”。
 */

import type { BBox, SelectionState } from './types';
import {
  clampRect,
  coverageOf,
  expandRect,
  horizontalOverlapRatio,
  intersectRect,
  rectArea,
  rectCenter,
  sameColumn,
  unionRects,
} from './coords';
import {
  formatQuestionNumber,
  normalizeSubpartLabel,
  parseQuestionNumber,
  subpartLabels,
} from './question-number';

export interface HierarchyQuestionInput {
  id: string;
  number: string;
  original?: string;
  bbox?: BBox | null;
  page?: number | null;
  sourceImageId?: string | null;
  /** 模型提示：父题大纲号，如 "1.13"；顶级题为自身大题号。 */
  parentNumber?: string | null;
  /** 模型提示：小题编号，如 "1" / "a"。 */
  subpart?: string | null;
  /** 已存在的父题 ID（hydration 用）。 */
  parentQuestionId?: string | null;
  selection?: SelectionState;
  independentMark?: boolean;
  selectedByMark?: boolean;
  markType?: string;
  /** v1.5：模型未能识别出题号（被遮挡/缺失），number 是兜底序号而非真实题号。 */
  numberMissing?: boolean;
}

export interface QuestionHierarchyNode {
  questionId: string;
  parentQuestionId: string | null;
  level: number;
  number: string;
  mainNumber: string | null;
  subpart: string | null;
  /** 自身 bbox；父题没有自己的 bbox 时为子题并集扩展后的区域。 */
  bbox: BBox | null;
  page: number | null;
  sourceImageId: string | null;
  childrenIds: string[];
  /** true = 根据子题编号合成的父节点（题目列表里没有对应真实题目）。 */
  synthetic: boolean;
  /** 自身 bbox ∪ 所有子题 bbox（用于“整组是否被标记包住”）。 */
  spanBBox: BBox | null;
  /** 阅读顺序中的序号（越小越靠前）。 */
  readingIndex: number;
  /** 所在栏（0 起；无法分栏时为 0 / null）。 */
  column: number | null;
  /** 题号层级提示（0 = 大题号，1 = 小题，2 = 嵌套小题）。 */
  levelHint?: number;
  /** 原始题干（父题合成节点从子题继承截断后的文本）。 */
  original?: string;
  selection?: SelectionState;
  independentMark?: boolean;
  /** 父子关系/合成原因，便于调试。 */
  reason?: string;
  /** v1.5：题号缺失且无法可靠判断归属，建议交给人工确认而不是强行挂接。 */
  hierarchyPending?: boolean;
  /** v1.5：存在多个同分候选、无法确定父题（调试/人工确认线索）。 */
  ambiguousParent?: boolean;
  /** v1.5：题号来自兜底序号（模型没识别出真实题号）。 */
  numberMissing?: boolean;
}

export interface QuestionHierarchy {
  nodes: QuestionHierarchyNode[];
  byId: Record<string, QuestionHierarchyNode>;
  roots: string[];
  /** 整册的阅读顺序（questionId）。 */
  order: string[];
}

export interface HierarchyOptions {
  /** 分栏模式：auto（默认，按 x 中心聚类）/ single（不分栏）/ 指定列数。 */
  columns?: 'auto' | 'single' | number;
  /** 外部指定每题栏号（优先级最高，测试/手工修正用）。 */
  columnOf?: Record<string, number>;
  /** 是否根据编号合成缺失的父节点（默认 true）。 */
  synthesizeParents?: boolean;
  /**
   * v1.5：父子评分模式。'legacy'（默认）保持 1.4 行为与全部旧断言；
   * 'joint' 才启用多线索联合评分（缩进/间距/遮挡保守策略）。
   */
  parentScoring?: 'legacy' | 'joint';
  /** v1.5：缺号/无 bbox 时的保守策略；默认 legacy 不改旧行为。 */
  orphanPolicy?: 'legacy' | 'conservative';
  /** v1.5：挂接最低分（默认沿用 6）。 */
  minParentScore?: number;
  /** v1.5：最佳与次佳候选的最小分差（默认沿用 2）。 */
  margin?: number;
  /** v1.5：单个父题最多挂多少子题（防止极端输入失控）。 */
  maxChildrenPerParent?: number;
}

export interface ReadingGroup {
  key: string;
  page: number | null;
  sourceImageId: string | null;
  questionIds: string[];
  /** 检测到的栏数。 */
  columns: number;
  /** 每题的栏号。 */
  columnOf: Record<string, number>;
  /** 双栏分界 x（单栏时为 null）。 */
  splitX: number | null;
}

export interface ReadingOrderResult {
  order: string[];
  groups: ReadingGroup[];
  columnOf: Record<string, number>;
}

/* ------------------------------------------------------------------ */
/* 内部分组 / 分栏                                                     */
/* ------------------------------------------------------------------ */

interface BBoxItem {
  id: string;
  bbox: BBox | null;
  page: number | null;
  sourceImageId: string | null;
}

/** 阅读顺序分组键：同一来源图 + 同一页码视为一页。 */
export function groupKeyOf(question: {
  page?: number | null;
  sourceImageId?: string | null;
}): string {
  const image = question.sourceImageId ?? '';
  const page = question.page == null ? '?' : String(question.page);
  return `${image}|${page}`;
}

function mean(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

/** 判断左右两组是否真的分栏：组内水平重叠明显、跨组几乎不重叠。 */
function looksLikeTwoColumns(
  left: BBoxItem[],
  right: BBoxItem[],
): boolean {
  const boxes = (items: BBoxItem[]) => items.map((item) => item.bbox!).filter(Boolean) as BBox[];
  const leftBoxes = boxes(left);
  const rightBoxes = boxes(right);
  if (!leftBoxes.length || !rightBoxes.length) return false;
  let withinSame = 0;
  let withinTotal = 0;
  const countWithin = (group: BBox[]) => {
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        withinTotal += 1;
        if (sameColumn(group[i], group[j], 0.35)) withinSame += 1;
      }
    }
  };
  countWithin(leftBoxes);
  countWithin(rightBoxes);
  let crossTotal = 0;
  let crossSame = 0;
  for (const a of leftBoxes) {
    for (const b of rightBoxes) {
      crossTotal += 1;
      if (sameColumn(a, b, 0.35)) crossSame += 1;
    }
  }
  const withinRatio = withinTotal ? withinSame / withinTotal : 1;
  const crossRatio = crossTotal ? crossSame / crossTotal : 0;
  // 组内应明显比跨组更重叠；两题一组时以“跨组不重叠”为准。
  return crossRatio <= 0.2 && withinRatio >= 0.35;
}

function assignColumns(items: BBoxItem[], splitX: number): Record<string, number> {
  const result: Record<string, number> = {};
  for (const item of items) {
    const center = item.bbox ? rectCenter(item.bbox).x : 0.5;
    result[item.id] = center < splitX ? 0 : 1;
  }
  return result;
}

/**
 * 检测一页内的分栏。spanningBBox 的极宽元素（整页标题）不参与分栏聚类。
 * 返回 { columns, splitX, columnOf }；columnOf 对超宽元素给 -1（跨栏）。
 */
export function detectColumns(
  items: BBoxItem[],
  options: HierarchyOptions = {},
): { columns: number; splitX: number | null; columnOf: Record<string, number> } {
  const columnOf: Record<string, number> = {};
  const withBBox = items.filter((item) => item.bbox);
  if (!withBBox.length) return { columns: 1, splitX: null, columnOf };

  const requested = options.columns ?? 'auto';
  if (requested === 'single') {
    for (const item of items) columnOf[item.id] = 0;
    return { columns: 1, splitX: null, columnOf };
  }

  if (typeof requested === 'number' && requested > 1) {
    // 外部强制列数：按 x 中心排序后均分。
    const sorted = [...withBBox].sort((a, b) => rectCenter(a.bbox!).x - rectCenter(b.bbox!).x);
    const count = Math.max(1, Math.min(6, Math.round(requested)));
    sorted.forEach((item, index) => {
      columnOf[item.id] = Math.min(count - 1, Math.floor((index * count) / sorted.length));
    });
    for (const item of items) if (columnOf[item.id] == null) columnOf[item.id] = 0;
    return { columns: count, splitX: null, columnOf };
  }

  if (withBBox.length < 2) {
    for (const item of items) columnOf[item.id] = 0;
    return { columns: 1, splitX: null, columnOf };
  }

  // 超宽元素（整页标题/跨栏题头）不参与聚类；它们本身作为跨栏元素处理。
  const detectables = withBBox.filter((item) => item.bbox![2] <= 0.72);
  const wideItems = withBBox.filter((item) => item.bbox![2] > 0.72);
  if (detectables.length < 2) {
    for (const item of items) columnOf[item.id] = 0;
    return { columns: 1, splitX: null, columnOf };
  }

  // 用 x 中心最大间隙找分栏点（要求分界两侧都有内容）。
  const sorted = [...detectables].sort(
    (a, b) => rectCenter(a.bbox!).x - rectCenter(b.bbox!).x,
  );
  let maxGap = 0;
  let splitX: number | null = null;
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = rectCenter(sorted[index - 1].bbox!).x;
    const current = rectCenter(sorted[index].bbox!).x;
    const gap = current - previous;
    if (gap > maxGap) {
      maxGap = gap;
      splitX = (previous + current) / 2;
    }
  }

  if (splitX != null && maxGap >= 0.16) {
    const left = detectables.filter((item) => rectCenter(item.bbox!).x < splitX!);
    const right = detectables.filter((item) => rectCenter(item.bbox!).x >= splitX!);
    if (left.length && right.length && looksLikeTwoColumns(left, right)) {
      Object.assign(columnOf, assignColumns(detectables, splitX));
      for (const item of wideItems) columnOf[item.id] = -1;
      for (const item of items) if (columnOf[item.id] == null) columnOf[item.id] = 0;
      return { columns: 2, splitX, columnOf };
    }
  }

  for (const item of items) columnOf[item.id] = 0;
  return { columns: 1, splitX: null, columnOf };
}

/** 一页内的阅读顺序：左栏整栏从上到下，再到右栏；跨栏元素按 y 插入。 */
function orderWithinPage(
  items: BBoxItem[],
  columnOf: Record<string, number>,
  splitX: number | null,
): string[] {
  if (splitX == null) {
    return [...items]
      .sort((a, b) => {
        const ay = a.bbox ? a.bbox[1] : 0;
        const by = b.bbox ? b.bbox[1] : 0;
        if (Math.abs(ay - by) > 0.012) return ay - by;
        return (a.bbox?.[0] ?? 0) - (b.bbox?.[0] ?? 0);
      })
      .map((item) => item.id);
  }
  const spanning = items
    .filter((item) => columnOf[item.id] === -1)
    .sort((a, b) => (a.bbox?.[1] ?? 0) - (b.bbox?.[1] ?? 0));
  const columnar = items
    .filter((item) => columnOf[item.id] !== -1)
    .map((item) => ({ item, y: item.bbox?.[1] ?? 0 }));

  const result: string[] = [];
  let consumed = new Set<string>();
  let cursorY = -Infinity;
  const flushColumns = (beforeY: number) => {
    const pending = columnar
      .filter(({ item }) => !consumed.has(item.id) && (item.bbox?.[1] ?? 0) < beforeY)
      .sort((a, b) => {
        const columnDiff = (columnOf[a.item.id] ?? 0) - (columnOf[b.item.id] ?? 0);
        if (columnDiff !== 0) return columnDiff;
        if (Math.abs(a.y - b.y) > 0.012) return a.y - b.y;
        return (a.item.bbox?.[0] ?? 0) - (b.item.bbox?.[0] ?? 0);
      });
    for (const { item } of pending) {
      result.push(item.id);
      consumed.add(item.id);
    }
  };
  for (const item of spanning) {
    const y = item.bbox?.[1] ?? 0;
    flushColumns(Math.max(y, cursorY));
    result.push(item.id);
    consumed.add(item.id);
    cursorY = y;
  }
  flushColumns(Infinity);
  // 理论上不会有遗漏；保底按 y 补上。
  for (const { item } of columnar) {
    if (!consumed.has(item.id)) {
      result.push(item.id);
      consumed.add(item.id);
    }
  }
  return result;
}

/**
 * 分析整册阅读顺序：先按页面分组 → 组内分栏 → 列序；页间按页码排序。
 * 这是 hierarchy 和测试共用的基础函数。
 */
export function analyzeReadingOrder(
  questions: HierarchyQuestionInput[],
  options: HierarchyOptions = {},
): ReadingOrderResult {
  const items: BBoxItem[] = questions.map((question) => ({
    id: question.id,
    bbox: question.bbox ? clampRect(question.bbox) : null,
    page: question.page ?? null,
    sourceImageId: question.sourceImageId ?? null,
  }));

  const groupMap = new Map<string, BBoxItem[]>();
  const groupOrder: string[] = [];
  for (const item of items) {
    const key = groupKeyOf(item);
    if (!groupMap.has(key)) {
      groupMap.set(key, []);
      groupOrder.push(key);
    }
    groupMap.get(key)!.push(item);
  }

  const order: string[] = [];
  const columnOf: Record<string, number> = {};
  const groups: ReadingGroup[] = [];
  const pageOf = new Map(groupOrder.map((key) => [key, groupMap.get(key)![0]]));

  const sortedKeys = [...groupOrder].sort((left, right) => {
    const a = pageOf.get(left)!;
    const b = pageOf.get(right)!;
    const pageA = a.page == null ? Number.POSITIVE_INFINITY : a.page;
    const pageB = b.page == null ? Number.POSITIVE_INFINITY : b.page;
    if (pageA !== pageB) return pageA - pageB;
    return groupOrder.indexOf(left) - groupOrder.indexOf(right);
  });

  for (const key of sortedKeys) {
    const groupItems = groupMap.get(key)!;
    const explicitColumns = options.columnOf
      ? Object.fromEntries(
          groupItems
            .filter((item) => options.columnOf![item.id] != null)
            .map((item) => [item.id, options.columnOf![item.id]]),
        )
      : {};
    let splitX: number | null = null;
    let columns = 1;
    let localColumnOf: Record<string, number>;
    if (Object.keys(explicitColumns).length === groupItems.length) {
      // 外部指定全部栏号
      const values = groupItems.map((item) => explicitColumns[item.id]);
      columns = Math.max(1, ...values) + 1;
      localColumnOf = { ...explicitColumns };
    } else {
      const detected = detectColumns(groupItems, options);
      columns = detected.columns;
      splitX = detected.splitX;
      localColumnOf = { ...detected.columnOf, ...explicitColumns };
    }
    const localOrder = orderWithinPage(groupItems, localColumnOf, splitX);
    for (const id of localOrder) order.push(id);
    for (const item of groupItems) columnOf[item.id] = localColumnOf[item.id] ?? 0;
    groups.push({
      key,
      page: groupItems[0].page,
      sourceImageId: groupItems[0].sourceImageId,
      questionIds: localOrder,
      columns,
      columnOf: localColumnOf,
      splitX,
    });
  }

  return { order, groups, columnOf };
}

/** 计算题目列表的阅读顺序（questionId 数组）。 */
export function readingOrder(
  questions: HierarchyQuestionInput[],
  options: HierarchyOptions = {},
): string[] {
  return analyzeReadingOrder(questions, options).order;
}

/* ------------------------------------------------------------------ */
/* 层级构建                                                            */
/* ------------------------------------------------------------------ */

const PARENT_BBOX_PAD = 0.01;
const SYNTHETIC_ORIGINAL_LIMIT = 1200;

function samePageGroup(a: QuestionHierarchyNode, b: QuestionHierarchyNode): boolean {
  if (a.sourceImageId && b.sourceImageId) {
    if (a.sourceImageId !== b.sourceImageId) return false;
    if (a.page != null && b.page != null) return a.page === b.page;
    return true;
  }
  if (a.page != null && b.page != null) return a.page === b.page;
  return true;
}

interface ParentScore {
  node: QuestionHierarchyNode;
  score: number;
  reasons: string[];
}

function scoreParent(
  child: QuestionHierarchyNode,
  childInput: HierarchyQuestionInput,
  candidate: QuestionHierarchyNode,
  readingIndexById: Map<string, number>,
  mainNodes: QuestionHierarchyNode[],
  options: HierarchyOptions = {},
): ParentScore {
  const reasons: string[] = [];
  let score = 0;
  const childParsed = parseQuestionNumber(childInput.number);
  const hintParsed = childInput.parentNumber
    ? parseQuestionNumber(childInput.parentNumber)
    : null;
  const hintMain = hintParsed?.main ?? null;

  if (childInput.parentQuestionId === candidate.questionId) {
    score += 10;
    reasons.push('explicit-parent-id');
  }
  if (child.mainNumber && candidate.mainNumber && child.mainNumber === candidate.mainNumber) {
    score += 8;
    reasons.push('same-main-number');
  }
  if (hintMain && candidate.mainNumber && hintMain === candidate.mainNumber) {
    score += 6;
    reasons.push('model-parent-number');
  }
  // 模型说“父题号 = 自己的大题号”时是顶级题，不应到这里；这里只做兜底排查。
  if (childParsed.main && candidate.mainNumber && childParsed.main === candidate.mainNumber) {
    score += 2;
    reasons.push('parsed-main-match');
  }
  // 同页/同来源图优先，避免跨页误挂。
  if (samePageGroup(child, candidate)) {
    score += 2;
    reasons.push('same-page');
  } else {
    score -= 3;
  }
  const childBox = child.bbox;
  const parentBox = candidate.spanBBox ?? candidate.bbox;
  if (childBox && parentBox) {
    const contained = coverageOf(childBox, parentBox);
    if (contained >= 0.95) {
      score += 3;
      reasons.push('bbox-contained');
    } else if (contained >= 0.5) {
      score += 1;
      reasons.push('bbox-mostly-contained');
    }
    if (sameColumn(parentBox, childBox, 0.3)) {
      score += 2;
      reasons.push('same-column');
    }
    const overlap = horizontalOverlapRatio(parentBox, childBox);
    if (overlap >= 0.5) {
      score += 1;
      reasons.push('horizontal-overlap');
    }
    if (parentBox[1] <= childBox[1] + 0.02) {
      score += 1;
      reasons.push('parent-above');
    }
  }
  const candidateIndex = readingIndexById.get(candidate.questionId) ?? Number.MAX_SAFE_INTEGER;
  const childIndex = readingIndexById.get(child.questionId) ?? Number.MAX_SAFE_INTEGER;
  if (candidateIndex < childIndex) {
    const preceding = mainNodes
      .filter((node) => (readingIndexById.get(node.questionId) ?? Infinity) < childIndex)
      .sort(
        (a, b) =>
          (readingIndexById.get(b.questionId) ?? 0) - (readingIndexById.get(a.questionId) ?? 0),
      )[0];
    if (preceding && preceding.questionId === candidate.questionId) {
      score += 3;
      reasons.push('nearest-preceding-main');
    } else {
      score += 1;
      reasons.push('preceding-main');
    }
  }
  /* ---------------- v1.5：多线索联合评分（仅 joint 模式生效） ---------------- */
  if (options.parentScoring === 'joint') {
    const childBox = child.bbox;
    const parentBox = candidate.spanBBox ?? candidate.bbox;
    // 缩进/左缘对齐：同一大题的小题通常与父题题干左缘接近。
    if (childBox && parentBox) {
      const leftDelta = Math.abs(childBox[0] - parentBox[0]);
      if (leftDelta <= 0.03) {
        score += 2;
        reasons.push('left-edge-aligned');
      } else if (leftDelta <= 0.08) {
        score += 1;
        reasons.push('left-edge-near');
      } else {
        score -= 1;
        reasons.push('left-edge-far');
      }
      // 垂直相邻：子题通常紧跟在父题题干之后，间距过大或被父题压在下方需要更强证据。
      const parentBottom = parentBox[1] + parentBox[3];
      const gap = childBox[1] - parentBottom;
      if (gap >= -0.02 && gap <= 0.25) {
        score += 2;
        reasons.push('vertical-adjacent');
      } else if (gap > 0.25 && gap <= 0.5) {
        score += 1;
        reasons.push('vertical-near');
      } else if (gap > 0.5) {
        score -= 2;
        reasons.push('vertical-far');
      }
    } else {
      // 缺少几何证据时，联合评分要求更强编号证据，避免“凭语义强行归属”。
      score -= 1;
      reasons.push('no-geometry');
    }
    // 题号缺失（被遮挡）时，只允许布局 + 编号提示共同支撑，不允许单线索强挂。
    if (childInput.numberMissing) {
      const layoutReasons = reasons.filter((reason) =>
        ['left-edge-aligned', 'left-edge-near', 'vertical-adjacent', 'vertical-near', 'bbox-contained', 'same-column', 'parent-above'].includes(reason),
      );
      if (layoutReasons.length < 2) {
        score -= 4;
        reasons.push('missing-number-weak-layout');
      }
    }
  }
  return { node: candidate, score, reasons };
}

/** 计算子题并集 bbox（只并同页同来源图的直接子题）。 */
function unionOfChildren(
  node: QuestionHierarchyNode,
  byId: Record<string, QuestionHierarchyNode>,
): BBox | null {
  const boxes: BBox[] = [];
  for (const childId of node.childrenIds) {
    const child = byId[childId];
    if (!child) continue;
    if (child.page != null && node.page != null && child.page !== node.page) continue;
    if (
      child.sourceImageId &&
      node.sourceImageId &&
      child.sourceImageId !== node.sourceImageId
    ) {
      continue;
    }
    const box = child.spanBBox ?? child.bbox;
    if (box) boxes.push(box);
  }
  return unionRects(boxes);
}

/** 从题干/子题里收集小题标签（父题没有真实子题节点时用于 ScopeGroup.subparts）。 */
export function collectSubpartLabels(node: {
  original?: string;
  subpart?: string | null;
  number?: string;
}): string[] {
  const labels = subpartLabels(node.original ?? '');
  if (labels.length) return labels;
  const parsed = parseQuestionNumber(node.number ?? '');
  if (parsed.subpart) return [parsed.subpart];
  return [];
}

/**
 * 构建题目层级树。
 *
 * 父题判定优先级（总分 ≥ 6 且没有并列歧义才挂）：
 *   explicit parentQuestionId(10) > 编号前缀(8) > 模型 parent_number(6)
 *   > bbox 包含/同栏/父在上/最近的前一个主号(1~3)。
 * 模型只给了小题号、没有父题对象时，按大题号合成父节点（synthetic=true）。
 */
export function buildHierarchy(
  questions: HierarchyQuestionInput[],
  options: HierarchyOptions = {},
): QuestionHierarchy {
  const inputs = questions.filter(
    (question): question is HierarchyQuestionInput =>
      Boolean(question) && typeof question.id === 'string' && question.id.length > 0,
  );
  const reading = analyzeReadingOrder(inputs, options);
  const readingIndexById = new Map(reading.order.map((id, index) => [id, index]));

  const byId: Record<string, QuestionHierarchyNode> = {};
  const nodeOfInput = new Map<string, QuestionHierarchyNode>();
  for (const input of inputs) {
    if (byId[input.id]) continue;
    const parsed = parseQuestionNumber(input.number);
    const modelSubpart =
      input.subpart != null && String(input.subpart).trim() !== ''
        ? (normalizeSubpartLabel(input.subpart) ?? String(input.subpart).trim())
        : null;
    const hintParsed = input.parentNumber ? parseQuestionNumber(input.parentNumber) : null;
    const hintMain = hintParsed?.main ?? null;
    let levelHint = parsed.levelHint;
    if (parsed.subpart == null && modelSubpart) {
      levelHint = parseQuestionNumber(`(${modelSubpart})`).levelHint || 1;
    }
    if (parsed.subpart == null && modelSubpart == null && hintMain && hintMain !== parsed.main) {
      levelHint = 1;
    }
    const node: QuestionHierarchyNode = {
      questionId: input.id,
      parentQuestionId: null,
      level: 0,
      number: input.number ?? '',
      mainNumber: parsed.main ?? hintMain ?? null,
      subpart: parsed.subpart ?? modelSubpart ?? null,
      bbox: input.bbox ? clampRect(input.bbox) : null,
      page: input.page ?? null,
      sourceImageId: input.sourceImageId ?? null,
      childrenIds: [],
      synthetic: false,
      spanBBox: null,
      readingIndex: readingIndexById.get(input.id) ?? inputs.length,
      column: reading.columnOf[input.id] ?? null,
      levelHint,
      ...(input.numberMissing ? { numberMissing: true } : {}),
      ...(input.original ? { original: input.original } : {}),
      ...(input.selection ? { selection: input.selection } : {}),
      ...(input.independentMark != null ? { independentMark: input.independentMark } : {}),
    };
    byId[node.questionId] = node;
    nodeOfInput.set(input.id, node);
  }
  const nodes = Object.values(byId);

  const explicitParentOf = new Map<string, string>();
  for (const input of inputs) {
    if (input.parentQuestionId && byId[input.parentQuestionId]) {
      explicitParentOf.set(input.id, input.parentQuestionId);
    }
  }

  const isChildCandidate = (input: HierarchyQuestionInput): boolean => {
    const node = byId[input.id];
    const parsed = parseQuestionNumber(input.number);
    if (node.subpart != null) return true;
    if (explicitParentOf.has(input.id)) return true;
    const hintParsed = input.parentNumber ? parseQuestionNumber(input.parentNumber) : null;
    const hintMain = hintParsed?.main ?? null;
    // 顶级题的 parent_number = 自身大题号（types.ts 约定），不算子题。
    return Boolean(hintMain && hintMain !== parsed.main);
  };

  const children = inputs
    .filter(isChildCandidate)
    .map((input) => byId[input.id])
    .sort((a, b) => a.readingIndex - b.readingIndex);
  const mainNodes = nodes.filter((node) => node.subpart == null && node.mainNumber != null);

  const attach = (child: QuestionHierarchyNode, parent: QuestionHierarchyNode, reason: string) => {
    if (!child || !parent || child.questionId === parent.questionId) return;
    // v1.5：显式 parentQuestionId 可能构成环（A→B、B→A），挂接前必须检查，
    // 否则会出现 roots 为空、层级全 0 的坏数据。
    let cursor: QuestionHierarchyNode | null = parent;
    let guard = 0;
    while (cursor && guard < 512) {
      if (cursor.questionId === child.questionId) return;
      cursor = cursor.parentQuestionId ? byId[cursor.parentQuestionId] ?? null : null;
      guard += 1;
    }
    const maxChildren = Math.max(1, Math.round(options.maxChildrenPerParent ?? 64));
    if (parent.childrenIds.length >= maxChildren) return;
    child.parentQuestionId = parent.questionId;
    if (!parent.childrenIds.includes(child.questionId)) parent.childrenIds.push(child.questionId);
    child.reason = reason;
    child.ambiguousParent = false;
  };

  const minParentScore = typeof options.minParentScore === 'number' ? options.minParentScore : 6;
  const margin = typeof options.margin === 'number' ? Math.max(0, options.margin) : 2;

  // 第一轮：一级小题（(1)/①/a)）挂到主号节点。
  const levelOne = children.filter((child) => (child.levelHint ?? 1) <= 1);
  for (const child of levelOne) {
    const explicit = explicitParentOf.get(child.questionId);
    if (explicit && explicit !== child.questionId) {
      const parent = byId[explicit];
      attach(child, parent, 'explicit-parent-id');
      continue;
    }
    const input = inputs.find((entry) => entry.id === child.questionId)!;
    const candidates = mainNodes.filter(
      (candidate) => candidate.questionId !== child.questionId,
    );
    const scored = candidates
      .map((candidate) => scoreParent(child, input, candidate, readingIndexById, mainNodes, options))
      .sort((a, b) => b.score - a.score);
    if (!scored.length) continue;
    const best = scored[0];
    const second = scored[1];
    const ambiguous = second != null && best.score - second.score < margin;
    if (best.score >= minParentScore && !ambiguous) {
      attach(child, best.node, best.reasons.join('+'));
    } else if (ambiguous && second != null && best.score >= minParentScore) {
      child.ambiguousParent = true;
      child.reason = `ambiguous-parent:${best.node.questionId}/${second.node.questionId}`;
    }
  }

  // 第二轮：嵌套小题（(i)/i.，levelHint=2）挂到同大题号的一级小题上。
  const levelTwo = children.filter(
    (child) => (child.levelHint ?? 1) >= 2 && child.parentQuestionId == null,
  );
  for (const child of levelTwo) {
    const input = inputs.find((entry) => entry.id === child.questionId)!;
    const candidates = nodes.filter(
      (candidate) =>
        candidate.questionId !== child.questionId &&
        candidate.subpart != null &&
        candidate.parentQuestionId != null &&
        candidate.questionId !== child.parentQuestionId &&
        (child.mainNumber == null ||
          candidate.mainNumber == null ||
          child.mainNumber === candidate.mainNumber),
    );
    if (!candidates.length) continue;
    const scored = candidates
      .map((candidate) => scoreParent(child, input, candidate, readingIndexById, mainNodes, options))
      .sort((a, b) => b.score - a.score);
    if (scored[0] && scored[0].score >= minParentScore) {
      const ambiguous = scored[1] != null && scored[0].score - scored[1].score < margin;
      if (!ambiguous) attach(child, scored[0].node, scored[0].reasons.join('+'));
      else child.ambiguousParent = true;
    }
  }

  // 第三轮：还没挂上、但有明确大题号的子题 → 合成父节点。
  const synthesize = options.synthesizeParents !== false;
  for (const child of children) {
    if (child.parentQuestionId) continue;
    // v1.5：多个同号父题无法唯一判断时，不再用合成父题“兜底强行归属”，
    // 保持未归属并交给人工确认（避免错误合并/错误拆分）。
    if (child.ambiguousParent) continue;
    const input = inputs.find((entry) => entry.id === child.questionId)!;
    const hintParsed = input.parentNumber ? parseQuestionNumber(input.parentNumber) : null;
    const mainNumber = child.mainNumber ?? hintParsed?.main ?? null;
    if (!mainNumber) continue;
    // 同页/同图已有真实父题但得分不够：编号一致时仍然挂真实父题。
    const realSameMain = mainNodes.filter(
      (candidate) =>
        candidate.mainNumber === mainNumber && samePageGroup(candidate, child),
    );
    if (realSameMain.length === 1) {
      attach(child, realSameMain[0], 'number-prefix-same-page');
      continue;
    }
    const globalSameMain = mainNodes.filter((candidate) => candidate.mainNumber === mainNumber);
    if (realSameMain.length === 0 && globalSameMain.length === 1) {
      attach(child, globalSameMain[0], 'number-prefix-cross-page');
      continue;
    }
    if (!synthesize) continue;
    const groupKey = groupKeyOf(child);
    const syntheticId = `synthetic:${mainNumber}:${groupKey}`;
    let synthetic = byId[syntheticId];
    if (!synthetic) {
      synthetic = {
        questionId: syntheticId,
        parentQuestionId: null,
        level: 0,
        number: mainNumber,
        mainNumber,
        subpart: null,
        bbox: null,
        page: child.page,
        sourceImageId: child.sourceImageId,
        childrenIds: [],
        synthetic: true,
        spanBBox: null,
        readingIndex: Math.max(0, child.readingIndex - 0.5),
        column: child.column,
        original: '',
        reason: 'synthetic-parent',
      };
      byId[syntheticId] = synthetic;
      nodes.push(synthetic);
    }
    attach(child, synthetic, 'synthetic-parent');
  }

  // v1.5：级联环保护（显式 parentQuestionId 成环时，断开成根节点，避免整棵树消失）。
  for (const node of [...nodes]) {
    if (!node.parentQuestionId) continue;
    const seen = new Set<string>();
    let cursor: QuestionHierarchyNode | null = node;
    let guard = 0;
    while (cursor && cursor.parentQuestionId && guard < 512) {
      if (seen.has(cursor.questionId)) {
        const formerParent = byId[cursor.parentQuestionId];
        if (formerParent) {
          formerParent.childrenIds = formerParent.childrenIds.filter(
            (id) => id !== cursor!.questionId,
          );
        }
        cursor.parentQuestionId = null;
        cursor.reason = 'cycle-broken';
        break;
      }
      seen.add(cursor.questionId);
      const nextId: string = cursor.parentQuestionId;
      cursor = nextId ? byId[nextId] ?? null : null;
      guard += 1;
    }
  }

  // v1.5：题号被遮挡且无法挂接的题目，标记 hierarchyPending，交给范围确认/人工处理，
  // 不强行归入上一题（对应升级要求“不能简单因题号缺失就并入上一题”）。
  if (options.parentScoring === 'joint') {
    for (const node of nodes) {
      if (!node.synthetic && !node.parentQuestionId && node.numberMissing) {
        node.hierarchyPending = true;
        node.reason = node.reason ?? 'number-missing-unresolved';
      }
    }
  }

  // 合成父题的题干：拼接子题题号，供调试/UI 展示（不参与解题）。
  for (const node of nodes) {
    if (!node.synthetic) continue;
    const parts = node.childrenIds
      .map((childId) => byId[childId])
      .filter(Boolean)
      .map((child) => formatQuestionNumber(node.mainNumber, child.subpart, { space: true }));
    node.original = parts.join('、').slice(0, SYNTHETIC_ORIGINAL_LIMIT);
  }

  // 重算层级（支持多级），并给子题补全 mainNumber。
  const recomputeLevel = (node: QuestionHierarchyNode, level: number) => {
    node.level = level;
    const parent = node.parentQuestionId ? byId[node.parentQuestionId] : null;
    if (parent?.mainNumber) node.mainNumber = parent.mainNumber;
    for (const childId of node.childrenIds) {
      const child = byId[childId];
      if (child) recomputeLevel(child, level + 1);
    }
  };
  // 先按阅读顺序排序 childrenIds，再算 bbox 与层级。
  for (const node of nodes) {
    node.childrenIds.sort(
      (a, b) =>
        (byId[a]?.readingIndex ?? 0) - (byId[b]?.readingIndex ?? 0),
    );
  }
  const roots = nodes
    .filter((node) => node.parentQuestionId == null)
    .sort((a, b) => a.readingIndex - b.readingIndex);
  for (const root of roots) recomputeLevel(root, 0);

  // bbox/spanBBox 自底向上计算：父题自有 bbox 保留；没有则子题并集扩展。
  const computeBoxes = (node: QuestionHierarchyNode): void => {
    for (const childId of node.childrenIds) {
      const child = byId[childId];
      if (child) computeBoxes(child);
    }
    const childUnion = unionOfChildren(node, byId);
    if (node.bbox) {
      node.spanBBox = childUnion
        ? unionRects([node.bbox, childUnion])
        : node.bbox;
    } else if (childUnion) {
      node.bbox = expandRect(childUnion, PARENT_BBOX_PAD);
      node.spanBBox = node.bbox;
    } else {
      node.spanBBox = node.bbox;
    }
  };
  for (const root of roots) computeBoxes(root);
  // 兜底：不在 roots 里的节点（理论上不会有）也补 spanBBox。
  for (const node of nodes) {
    if (node.spanBBox == null) node.spanBBox = node.bbox;
  }

  // 阅读顺序：根按 readingIndex，随后深度优先展开子题。
  const order: string[] = [];
  const visited = new Set<string>();
  const walk = (node: QuestionHierarchyNode) => {
    if (visited.has(node.questionId)) return;
    visited.add(node.questionId);
    order.push(node.questionId);
    for (const childId of node.childrenIds) {
      const child = byId[childId];
      if (child) walk(child);
    }
  };
  for (const root of roots) walk(root);
  for (const node of [...nodes].sort((a, b) => a.readingIndex - b.readingIndex)) {
    if (!visited.has(node.questionId)) walk(node);
  }

  const sortedNodes = order
    .map((id) => byId[id])
    .filter((node): node is QuestionHierarchyNode => Boolean(node));

  return {
    nodes: sortedNodes,
    byId,
    roots: roots.map((node) => node.questionId),
    order,
  };
}

/* ------------------------------------------------------------------ */
/* 便捷查询                                                            */
/* ------------------------------------------------------------------ */

export function getHierarchyNode(
  hierarchy: QuestionHierarchy | null | undefined,
  questionId: string,
): QuestionHierarchyNode | null {
  if (!hierarchy || !questionId) return null;
  return hierarchy.byId[questionId] ?? null;
}

/** 某节点的全部后代（按阅读顺序）。 */
export function descendantsOf(
  hierarchy: QuestionHierarchy,
  questionId: string,
): QuestionHierarchyNode[] {
  const node = hierarchy.byId[questionId];
  if (!node) return [];
  const result: QuestionHierarchyNode[] = [];
  const walk = (current: QuestionHierarchyNode) => {
    for (const childId of current.childrenIds) {
      const child = hierarchy.byId[childId];
      if (!child) continue;
      result.push(child);
      walk(child);
    }
  };
  walk(node);
  return result;
}

/** 节点自身 + 后代的 spanBBox（没有时用 bbox 并集）。 */
export function groupBBoxOf(
  hierarchy: QuestionHierarchy,
  questionId: string,
): BBox | null {
  const node = hierarchy.byId[questionId];
  if (!node) return null;
  const boxes = [node.bbox, ...descendantsOf(hierarchy, questionId).map((child) => child.bbox)];
  return unionRects(boxes.filter(Boolean) as BBox[]);
}

/** 是否是叶子题（没有子题）。 */
export function isLeafNode(hierarchy: QuestionHierarchy, questionId: string): boolean {
  const node = hierarchy.byId[questionId];
  return Boolean(node && node.childrenIds.length === 0);
}

/** 一页内的题目数（含子题）。 */
export function countInPage(hierarchy: QuestionHierarchy, page: number | null): number {
  return hierarchy.nodes.filter((node) => node.page === page).length;
}

/** 便捷：节点几何是否有效（便于范围解析跳过坏数据）。 */
export function hasUsableBBox(node: QuestionHierarchyNode | null | undefined): boolean {
  return Boolean(node && node.bbox && rectArea(node.bbox) > 0 && intersectRect(node.bbox, node.bbox));
}
