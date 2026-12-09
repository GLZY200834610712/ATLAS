/**
 * ATLAS v1.4 · Track C · 视觉标记范围解析（纯函数，不 import electron）
 *
 * 输入：题目（含层级）+ 视觉标记 marks + 用户框选 regions + 自动选题标志。
 * 输出：每题 SelectionState、题组 ScopeGroup、执行清单 ScopeManifest。
 *
 * 核心原则（PLAN 4.2）：
 *   - 只有标记真正覆盖到小题的题号/题干/选项才算选中；「相交即选中」禁止；
 *   - markCoverage ≥ 0.9（标记几乎全在该题区域内）或 nodeCoverage ≥ 0.95（该题几乎全被标记包住）才算覆盖；
 *   - 题号标签标记（coverage='label'）只选中该节点本身，不传播给子题；
 *   - 父级标记覆盖整组（父题 span + 全部子题 ≥95% 被包住且面积接近）→ 子题 INHERITED_SELECTED；
 *   - 父级只覆盖部分子题 → 覆盖到的子题选中、未覆盖子题 NOT_SELECTED、被切到一半的子题 UNCERTAIN（组 pending）；
 *   - UNCERTAIN 不自动扩大成全部子题；UNCERTAIN 不会被 applyScopeToQuestions 放进可执行列表；
 *   - 未选题误执行必须为 0：applyScopeToQuestions / validateAgainstManifest 都是白名单过滤。
 *
 * 与 1.3.0 的关系：
 *   - analyzer.splitSelectedParents 的 `marked_labels` 会作为额外证据传入（input.markedLabels），
 *     manifest 里被选中的小题就是 allowed 的唯一来源；
 *   - 旧模型输出（没有 marks 数组、只有 selected/mark_type/mark_bbox/marked_labels）仍能解析。
 */

import type {
  BBox,
  QuestionItem,
  ScopeEntry,
  ScopeGroup,
  ScopeManifest,
  ScopeSubpartState,
  SelectionState,
} from '../../shared/types';
import {
  clampRect,
  coverageOf,
  intersectRect,
  rectArea,
  rectCenter,
  rectContainsPoint,
} from '../../shared/coords';
import {
  buildHierarchy,
  descendantsOf,
  type HierarchyQuestionInput,
  type QuestionHierarchy,
  type QuestionHierarchyNode,
} from '../../shared/hierarchy';
import { LIMITS } from '../../shared/limits';
import {
  formatQuestionNumber,
  normalizeSubpartLabel,
  parseQuestionNumber,
  questionNumbersMatch,
  subpartLabelsDetailed,
} from '../../shared/question-number';

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

export type MarkCoverage = 'full' | 'partial' | 'label';

/** 从模型 JSON 归一化后的一个视觉标记。bbox 为 null 时按“题号标签”处理。 */
export interface ScopeMark {
  id: string;
  markType?: string;
  bbox: BBox | null;
  targetNumber?: string | null;
  targetSubpart?: string | null;
  coverage?: MarkCoverage | string;
  page?: number | null;
  sourceImageId?: string | null;
}

export interface ScopeQuestionInput extends HierarchyQuestionInput {
  selectedByMark?: boolean;
  markType?: string;
  markBBox?: BBox | null;
}

export interface ScopeRegionInput {
  id?: string;
  bbox?: BBox | null;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface ScopeOptions {
  /** markCoverage 选中阈值，默认 0.9。 */
  selectCoverage?: number;
  /** nodeCoverage 完整包围阈值，默认 0.95。 */
  containsCoverage?: number;
  /** 部分相交下限，默认 0.2。 */
  partialCoverage?: number;
  /** 标记面积 < 该比例 × 题目 bbox 面积时视为“题号标签”标记，默认 0.18。 */
  labelAreaRatio?: number;
  /** coverage=partial 的标记，若包住题目但面积超过题目 bbox 面积的这个倍数，视为范围模糊。 */
  partialOverflowRatio?: number;
  /** 分栏提示，透传给 hierarchy。 */
  columns?: 'auto' | 'single' | number;
  /** 用户确认后的显式允许列表：只解这些题，其余一律 NOT_SELECTED。 */
  allowedQuestionIds?: string[];
}

export interface ScopeResolutionInput {
  questions: ScopeQuestionInput[];
  hierarchy?: QuestionHierarchy | null;
  marks?: ScopeMark[];
  regions?: Array<ScopeRegionInput | BBox>;
  /** 旧模型输出：分析结果里的 marked_labels（没有 marks 数组时的兜底证据）。 */
  markedLabels?: string[];
  questionFilter?: 'marked_only' | 'all';
  createdAt?: number;
  source?: 'auto' | 'user-confirmed';
  options?: ScopeOptions;
}

export interface ScopeStateInfo {
  questionId: string;
  state: SelectionState;
  reason: string;
  markBBox: BBox | null;
  independentMark: boolean;
  inheritedFrom: string | null;
}

export interface ScopeResolution {
  entries: ScopeEntry[];
  groups: ScopeGroup[];
  unresolvedCount: number;
  manifest: ScopeManifest;
  /** 每题完整状态（applyScopeToQuestions 用，比 manifest.entries 多了 bbox/独立标记信息）。 */
  states: Record<string, ScopeStateInfo>;
  order: string[];
}

export interface ApplyScopeResult {
  kept: QuestionItem[];
  dropped: QuestionItem[];
  pendingGroups: ScopeGroup[];
}

export interface ValidateManifestResult {
  questions: QuestionItem[];
  dropped: QuestionItem[];
  missing: string[];
  allowed: string[];
}

/* ------------------------------------------------------------------ */
/* 默认值 / 小工具                                                      */
/* ------------------------------------------------------------------ */

const DEFAULT_OPTIONS: Required<
  Pick<
    ScopeOptions,
    'selectCoverage' | 'containsCoverage' | 'partialCoverage' | 'labelAreaRatio' | 'partialOverflowRatio'
  >
> = {
  selectCoverage: 0.9,
  containsCoverage: 0.95,
  partialCoverage: 0.2,
  labelAreaRatio: 0.18,
  partialOverflowRatio: 1.2,
};

function resolveOptions(options?: ScopeOptions): ScopeOptions & typeof DEFAULT_OPTIONS {
  return {
    ...DEFAULT_OPTIONS,
    ...(options ?? {}),
  } as ScopeOptions & typeof DEFAULT_OPTIONS;
}

/** 归一化 bbox：兼容数组 / {x,y,w,h} / 百分数，非法返回 null。 */
export function normalizeScopeBBox(value: unknown): BBox | null {
  if (Array.isArray(value) && value.length >= 4) {
    const numbers = value.slice(0, 4).map((entry) => Number(entry));
    if (numbers.some((entry) => !Number.isFinite(entry))) return null;
    if (numbers.some((entry) => entry > 1.5)) {
      for (let index = 0; index < numbers.length; index += 1) numbers[index] /= 100;
    }
    return clampRect(numbers as BBox);
  }
  if (value && typeof value === 'object') {
    const rect = value as { x?: unknown; y?: unknown; w?: unknown; h?: unknown; bbox?: unknown };
    if (Array.isArray(rect.bbox)) return normalizeScopeBBox(rect.bbox);
    const numbers = [rect.x, rect.y, rect.w, rect.h].map((entry) => Number(entry));
    if (numbers.every((entry) => Number.isFinite(entry))) return clampRect(numbers as BBox);
  }
  return null;
}

function normalizeMarkCoverage(value: unknown): MarkCoverage | null {
  if (value === 'full' || value === 'partial' || value === 'label') return value;
  return null;
}

function normalizeMark(mark: ScopeMark): ScopeMark | null {
  if (!mark || typeof mark !== 'object') return null;
  const bbox = normalizeScopeBBox(mark.bbox);
  const targetNumber =
    typeof mark.targetNumber === 'string' && mark.targetNumber.trim()
      ? mark.targetNumber.trim()
      : typeof (mark as { target_number?: unknown }).target_number === 'string'
        ? String((mark as { target_number?: unknown }).target_number).trim()
        : null;
  const targetSubpart =
    typeof mark.targetSubpart === 'string' && mark.targetSubpart.trim()
      ? mark.targetSubpart.trim()
      : typeof (mark as { target_subpart?: unknown }).target_subpart === 'string'
        ? String((mark as { target_subpart?: unknown }).target_subpart).trim()
        : null;
  const coverage =
    normalizeMarkCoverage(mark.coverage) ??
    normalizeMarkCoverage((mark as { coverage?: unknown }).coverage) ??
    null;
  if (!bbox && !targetNumber && !targetSubpart) return null;
  return {
    id: mark.id || `mark-${Math.random().toString(36).slice(2, 10)}`,
    markType: typeof mark.markType === 'string' ? mark.markType : undefined,
    bbox,
    targetNumber,
    targetSubpart,
    coverage: coverage ?? undefined,
    page: mark.page ?? null,
    sourceImageId: mark.sourceImageId ?? null,
  };
}

/** 把 normalize 输出里 snake_case 字段的 marks 也接住。 */
export function normalizeScopeMarks(raw: unknown): ScopeMark[] {
  if (!Array.isArray(raw)) return [];
  const result: ScopeMark[] = [];
  for (const entry of raw.slice(0, LIMITS.marksPerPage)) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Partial<ScopeMark> & {
      mark_type?: unknown;
      target_number?: unknown;
      target_subpart?: unknown;
      coverage?: unknown;
    };
    const mark = normalizeMark({
      id: String(row.id ?? `mark-${result.length + 1}`),
      markType: typeof row.markType === 'string' ? row.markType : typeof row.mark_type === 'string' ? row.mark_type : undefined,
      bbox: (row.bbox as BBox | null) ?? null,
      targetNumber:
        typeof row.targetNumber === 'string'
          ? row.targetNumber
          : typeof row.target_number === 'string'
            ? row.target_number
            : null,
      targetSubpart:
        typeof row.targetSubpart === 'string'
          ? row.targetSubpart
          : typeof row.target_subpart === 'string'
            ? row.target_subpart
            : null,
      coverage: typeof row.coverage === 'string' ? row.coverage : undefined,
      page: typeof row.page === 'number' ? row.page : null,
      sourceImageId: typeof row.sourceImageId === 'string' ? row.sourceImageId : null,
    });
    if (mark) result.push(mark);
  }
  return result;
}

function stateIsSelected(state: SelectionState | null | undefined): boolean {
  return state === 'SELECTED' || state === 'INHERITED_SELECTED';
}

function stateIsRejected(state: SelectionState | null | undefined): boolean {
  return state === 'NOT_SELECTED' || state === 'INHERITED_NOT_SELECTED';
}

/** 是否可执行（只有明确选中的题允许进入解题/入库）。 */
export function isExecutableState(state: SelectionState | null | undefined): boolean {
  return stateIsSelected(state);
}

/* ------------------------------------------------------------------ */
/* 几何                                                                */
/* ------------------------------------------------------------------ */

interface MarkGeometry {
  /** 标记面积有多少比例落在题目区域内。 */
  markCoverage: number;
  /** 题目面积有多少比例被标记覆盖。 */
  nodeCoverage: number;
  /** 标记是否包住题目的 ≥ containsCoverage。 */
  contains: boolean;
  markArea: number;
  nodeArea: number;
  intersects: boolean;
}

function geometryOf(markBox: BBox, nodeBox: BBox, containsCoverage: number): MarkGeometry {
  const markArea = rectArea(markBox);
  const nodeArea = rectArea(nodeBox);
  const intersection = intersectRect(markBox, nodeBox);
  const interArea = intersection ? rectArea(intersection) : 0;
  return {
    markCoverage: markArea > 0 ? Math.min(1, interArea / markArea) : 0,
    nodeCoverage: nodeArea > 0 ? Math.min(1, interArea / nodeArea) : 0,
    contains: nodeArea > 0 && interArea / nodeArea >= containsCoverage,
    markArea,
    nodeArea,
    intersects: interArea > 0,
  };
}

function distanceBetweenBoxes(a: BBox, b: BBox): number {
  const ax = a[0] + a[2] / 2;
  const ay = a[1] + a[3] / 2;
  const bx = b[0] + b[2] / 2;
  const by = b[1] + b[3] / 2;
  return Math.hypot(ax - bx, ay - by);
}

/* ------------------------------------------------------------------ */
/* 内部状态                                                            */
/* ------------------------------------------------------------------ */

type EvidenceMode =
  | 'explicit' // 模型给了 target_number 且几何一致
  | 'model' // 模型给了 target_number 但没有 bbox
  | 'label' // 题号标签标记（不传播）
  | 'specific' // 标记几乎全在某题区域内
  | 'wrapper' // 某题几乎全被标记包住
  | 'group' // 整组被标记包住
  | 'inherit' // 从父级整组选中继承
  | 'model-label' // 旧模型 marked_labels 证据
  | 'user' // 用户确认 allowed 列表
  | 'region' // 框选区域
  | 'rule'; // 无任何标记时的整页规则

interface SelectionEvidence {
  mode: EvidenceMode;
  reason: string;
  markBBox: BBox | null;
  independent: boolean;
  inheritedFrom: string | null;
}

interface AmbiguityEvidence {
  reason: string;
  markBBox: BBox | null;
  strength: number;
}

const MODE_PRIORITY: Record<EvidenceMode, number> = {
  user: 100,
  explicit: 60,
  group: 55,
  label: 50,
  model: 50,
  specific: 45,
  wrapper: 45,
  'model-label': 40,
  region: 40,
  inherit: 20,
  rule: 10,
};

function setSelection(
  selections: Map<string, SelectionEvidence>,
  ambiguities: Map<string, AmbiguityEvidence>,
  nodeId: string,
  evidence: SelectionEvidence,
): void {
  const existing = selections.get(nodeId);
  if (existing && MODE_PRIORITY[existing.mode] >= MODE_PRIORITY[evidence.mode]) return;
  selections.set(nodeId, evidence);
  ambiguities.delete(nodeId);
}

function setAmbiguity(
  selections: Map<string, SelectionEvidence>,
  ambiguities: Map<string, AmbiguityEvidence>,
  nodeId: string,
  evidence: AmbiguityEvidence,
): void {
  if (selections.has(nodeId)) return;
  const existing = ambiguities.get(nodeId);
  if (existing && existing.strength >= evidence.strength) return;
  ambiguities.set(nodeId, evidence);
}

function childNodesOf(
  hierarchy: QuestionHierarchy,
  node: QuestionHierarchyNode,
): QuestionHierarchyNode[] {
  return node.childrenIds
    .map((id) => hierarchy.byId[id])
    .filter((child): child is QuestionHierarchyNode => Boolean(child));
}

/** 标记是否明显压在某个子题区域内（用于区分“只圈了父题题号”和“圈了子题”）。 */
function overlapsAnyChildHeavily(
  ctx: ResolveContext,
  node: QuestionHierarchyNode,
  markBox: BBox,
): boolean {
  return childNodesOf(ctx.hierarchy, node).some((child) => {
    const geom = geometryFor(ctx, markBox, child);
    if (!geom) return false;
    return geom.nodeCoverage >= 0.15 || geom.markCoverage >= 0.15;
  });
}

function hasWrappedAncestor(
  node: QuestionHierarchyNode,
  hierarchy: QuestionHierarchy,
  wrappedIds: Set<string>,
): boolean {
  let current = node.parentQuestionId ? hierarchy.byId[node.parentQuestionId] : null;
  while (current) {
    if (wrappedIds.has(current.questionId)) return true;
    current = current.parentQuestionId ? hierarchy.byId[current.parentQuestionId] : null;
  }
  return false;
}

function setRejection(ctx: ResolveContext, nodeId: string, reason: string): void {
  ctx.rejections.set(nodeId, reason);
}

/* ------------------------------------------------------------------ */
/* 标记 → 候选节点                                                      */
/* ------------------------------------------------------------------ */

/** 取标记指向的小题号：优先 target_subpart，其次 target_number 里解析出的小题号。 */
function subpartOfMark(mark: ScopeMark): string | null {
  if (mark.targetSubpart) {
    return normalizeSubpartLabel(mark.targetSubpart) ?? String(mark.targetSubpart).trim();
  }
  if (mark.targetNumber) {
    return parseQuestionNumber(mark.targetNumber).subpart;
  }
  return null;
}

/**
 * 合并识别的大题（题目列表里只有一道 question，original 里含 (1)(2)(3)(4)）的小题标签。
 * 只统计“像小题编号”的括号数字：排除函数调用 f(0)、sin(2)、行列式 |(1)| 之类误匹配。
 */
function mergedSubpartLabelsOf(node: QuestionHierarchyNode): string[] {
  if (node.subpart != null) return [];
  const text = node.original ?? '';
  if (!text) return [];
  const labels: string[] = [];
  for (const hit of subpartLabelsDetailed(text)) {
    const before = hit.index > 0 ? text[hit.index - 1] : '';
    if (before && /[A-Za-z]/.test(before)) continue; // f(0) / sin(2) / P(1) 不是小题号
    if (!labels.includes(hit.subpart)) labels.push(hit.subpart);
  }
  return labels;
}

/** 找到模型 target_number/target_subpart 指向的节点（可能多个，交给几何挑）。 */
function findExplicitTargets(
  mark: ScopeMark,
  nodes: QuestionHierarchyNode[],
): QuestionHierarchyNode[] {
  const targetText = mark.targetNumber ?? '';
  const targetParsed = targetText ? parseQuestionNumber(targetText) : null;
  const wantMain = targetParsed?.main ?? null;
  const wantSub = subpartOfMark(mark);
  if (!wantMain && !wantSub && !targetText) return [];

  const scoped = nodes.filter((node) => {
    if (mark.sourceImageId && node.sourceImageId && mark.sourceImageId !== node.sourceImageId) {
      return false;
    }
    if (mark.page != null && node.page != null && mark.page !== node.page) return false;
    return true;
  });

  const candidates = scoped.filter((node) => {
    if (wantSub) {
      if ((node.subpart ?? null) !== wantSub) return false;
      if (wantMain && node.mainNumber !== wantMain) return false;
      return true;
    }
    if (wantMain) {
      if (node.subpart == null && node.mainNumber === wantMain) return true;
      const nodeParsed = parseQuestionNumber(node.number);
      return nodeParsed.main === wantMain && nodeParsed.subpart == null;
    }
    return questionNumbersMatch(targetText, node.number);
  });
  if (candidates.length) return candidates;
  // 合并识别的大题：小题 (2) 没有独立子题对象，但父题 original 里有 (2) 标签。
  // 返回父题节点，让调用方把 target_subpart 记到 ScopeGroup.subparts 上。
  if (wantSub && wantMain) {
    return scoped.filter(
      (node) =>
        node.subpart == null &&
        node.mainNumber === wantMain &&
        mergedSubpartLabelsOf(node).includes(wantSub),
    );
  }
  return candidates;
}

function pickPrimaryTarget(
  candidates: QuestionHierarchyNode[],
  mark: ScopeMark,
): QuestionHierarchyNode | null {
  if (!candidates.length) return null;
  const markBox = normalizeScopeBBox(mark.bbox);
  const sorted = [...candidates].sort((left, right) => {
    // 真实题目优先于合成父节点
    if (left.synthetic !== right.synthetic) return left.synthetic ? 1 : -1;
    // 同页优先
    if (mark.page != null) {
      const leftSame = left.page === mark.page ? 0 : 1;
      const rightSame = right.page === mark.page ? 0 : 1;
      if (leftSame !== rightSame) return leftSame - rightSame;
    }
    if (markBox) {
      const leftBox = left.spanBBox ?? left.bbox;
      const rightBox = right.spanBBox ?? right.bbox;
      if (leftBox && rightBox) {
        return distanceBetweenBoxes(markBox, leftBox) - distanceBetweenBoxes(markBox, rightBox);
      }
    }
    return 0;
  });
  return sorted[0] ?? null;
}

/* ------------------------------------------------------------------ */
/* 范围解析核心                                                        */
/* ------------------------------------------------------------------ */

interface ResolveContext {
  hierarchy: QuestionHierarchy;
  options: ReturnType<typeof resolveOptions>;
  nodes: QuestionHierarchyNode[];
  byId: Record<string, QuestionHierarchyNode>;
  selections: Map<string, SelectionEvidence>;
  ambiguities: Map<string, AmbiguityEvidence>;
  inheritedGroups: Array<{ parentId: string; markBBox: BBox | null }>;
  /** 合并父题（没有真实子题节点）时，按 target_subpart / marked_labels 得到的小题状态。 */
  subpartSelections: Map<string, Map<string, SelectionState>>;
  /** 被任何一个标记几何接触到的节点（用于区分“含糊”与“完全没碰到”）。 */
  touchedIds: Set<string>;
  /** 明确排除的节点（框选区域外 / 用户确认列表外）→ NOT_SELECTED。 */
  rejections: Map<string, string>;
  allowedNodeIds: Set<string> | null;
}

function geometryFor(ctx: ResolveContext, markBox: BBox, node: QuestionHierarchyNode): MarkGeometry | null {
  if (!node.bbox) return null;
  return geometryOf(markBox, node.bbox, ctx.options.containsCoverage);
}

function isGroupWrapped(
  ctx: ResolveContext,
  parent: QuestionHierarchyNode,
  markBox: BBox,
): boolean {
  const groupBox = parent.spanBBox ?? parent.bbox;
  if (!groupBox) return false;
  if (coverageOf(groupBox, markBox) < ctx.options.containsCoverage) return false;
  const descendants = descendantsOf(ctx.hierarchy, parent.questionId);
  if (!descendants.length) return false;
  const everyChildContained = descendants.every(
    (child) => !child.bbox || coverageOf(child.bbox, markBox) >= ctx.options.containsCoverage,
  );
  if (!everyChildContained) return false;
  const markArea = rectArea(markBox);
  const groupArea = rectArea(groupBox);
  if (groupArea <= 0) return false;
  // “mark 面积接近组 bbox”：排除极小标签标记和覆盖整页的标记。
  return markArea >= groupArea * 0.8 && markArea <= groupArea * 2.4;
}

function recordSubpartSelection(
  ctx: ResolveContext,
  parent: QuestionHierarchyNode,
  subpart: string | null,
  state: SelectionState,
): void {
  if (!subpart) return;
  let map = ctx.subpartSelections.get(parent.questionId);
  if (!map) {
    map = new Map();
    ctx.subpartSelections.set(parent.questionId, map);
  }
  const normalized = normalizeSubpartLabel(subpart) ?? subpart;
  map.set(normalized, state);
}

function selectGroupInherited(ctx: ResolveContext, parent: QuestionHierarchyNode, markBox: BBox, reason: string): void {
  setSelection(ctx.selections, ctx.ambiguities, parent.questionId, {
    mode: 'group',
    reason,
    markBBox: markBox,
    independent: true,
    inheritedFrom: null,
  });
  ctx.inheritedGroups.push({ parentId: parent.questionId, markBBox: markBox });
}

function applyDescendantGeometry(
  ctx: ResolveContext,
  parent: QuestionHierarchyNode,
  markBox: BBox,
  mode: EvidenceMode,
  reason: string,
): void {
  for (const child of descendantsOf(ctx.hierarchy, parent.questionId)) {
    const geom = geometryFor(ctx, markBox, child);
    if (!geom) continue;
    if (geom.contains) {
      setSelection(ctx.selections, ctx.ambiguities, child.questionId, {
        mode,
        reason: 'parent-mark-partial',
        markBBox: markBox,
        independent: false,
        inheritedFrom: parent.questionId,
      });
    } else if (geom.markCoverage >= ctx.options.selectCoverage) {
      setSelection(ctx.selections, ctx.ambiguities, child.questionId, {
        mode,
        reason,
        markBBox: markBox,
        independent: false,
        inheritedFrom: parent.questionId,
      });
    }
  }
}

function markPartialCoverage(
  ctx: ResolveContext,
  mark: ScopeMark,
  markBox: BBox,
  reason = 'partial-coverage',
): void {
  for (const node of ctx.nodes) {
    if (ctx.selections.has(node.questionId)) continue;
    const geom = geometryFor(ctx, markBox, node);
    if (!geom) continue;
    const touched =
      geom.markCoverage >= ctx.options.partialCoverage ||
      geom.nodeCoverage >= ctx.options.partialCoverage;
    if (geom.intersects) ctx.touchedIds.add(node.questionId);
    if (!touched) continue;
    // 注意：不能因为 markCoverage ≥ 0.9 就跳过。
    // 一个标记可能完全落在“父题 bbox”里，却只覆盖父题 20% 面积（只圈了一个小题），
    // 这时父题的状态应该是 UNCERTAIN，而不是被选中。
    setAmbiguity(ctx.selections, ctx.ambiguities, node.questionId, {
      reason,
      markBBox: markBox,
      strength: 2,
    });
  }
  // 模型自己说 coverage=partial：即使几何上只擦到一点，也进入待确认而不是直接忽略。
  if (mark.coverage === 'partial') {
    for (const node of ctx.nodes) {
      if (ctx.selections.has(node.questionId)) continue;
      const geom = geometryFor(ctx, markBox, node);
      if (!geom || !geom.intersects) continue;
      setAmbiguity(ctx.selections, ctx.ambiguities, node.questionId, {
        reason: 'model-partial',
        markBBox: markBox,
        strength: 1,
      });
    }
  }
}

/** 无显式 target 时，纯几何解析一个标记。 */
function applyGeometricMark(ctx: ResolveContext, mark: ScopeMark, markBox: BBox): void {
  // 1) 被标记整组包住的节点（自上而下取最外层）。
  const wrapped = ctx.nodes.filter((node) => {
    const geom = geometryFor(ctx, markBox, node);
    return Boolean(geom?.contains);
  });
  if (wrapped.length) {
    const wrappedIds = new Set(wrapped.map((node) => node.questionId));
    const topWrapped = wrapped.filter(
      (node) => !hasWrappedAncestor(node, ctx.hierarchy, wrappedIds),
    );
    for (const node of topWrapped) {
      if (isGroupWrapped(ctx, node, markBox)) {
        selectGroupInherited(ctx, node, markBox, 'group-mark');
        continue;
      }
      setSelection(ctx.selections, ctx.ambiguities, node.questionId, {
        mode: 'wrapper',
        reason: 'mark-wraps-question',
        markBBox: markBox,
        independent: true,
        inheritedFrom: null,
      });
      // 父节点被包住、但组没有被完整包住时，被包住的子题逐个选中（不扩到没包住的）。
      if (node.childrenIds.length) {
        for (const child of childNodesOf(ctx.hierarchy, node)) {
          const geom = geometryFor(ctx, markBox, child);
          if (geom?.contains) {
            setSelection(ctx.selections, ctx.ambiguities, child.questionId, {
              mode: 'wrapper',
              reason: 'parent-mark-partial',
              markBBox: markBox,
              independent: false,
              inheritedFrom: node.questionId,
            });
          }
        }
      }
    }
    markPartialCoverage(ctx, mark, markBox);
    return;
  }

  // 2) 标记几乎全部落在某题区域内：选中最具体的那个节点（子题优先于父容器）。
  const specific = ctx.nodes.filter((node) => {
    const geom = geometryFor(ctx, markBox, node);
    return Boolean(geom && geom.markCoverage >= ctx.options.selectCoverage);
  });
  const filtered = specific.filter((node) => {
    if (!node.childrenIds.length) return true;
    // 父容器：如果标记实际落在它的某个子题区域内，不应该用父容器冒充选中父题。
    return !childNodesOf(ctx.hierarchy, node).some((child) => {
      const geom = geometryFor(ctx, markBox, child);
      if (!geom) return false;
      return geom.markCoverage >= 0.5 || geom.nodeCoverage >= 0.5;
    });
  });
  if (filtered.length) {
    const best = [...filtered].sort((left, right) => {
      if (left.level !== right.level) return right.level - left.level;
      const areaLeft = left.bbox ? rectArea(left.bbox) : Number.POSITIVE_INFINITY;
      const areaRight = right.bbox ? rectArea(right.bbox) : Number.POSITIVE_INFINITY;
      return areaLeft - areaRight;
    })[0];
    setSelection(ctx.selections, ctx.ambiguities, best.questionId, {
      mode: 'specific',
      reason: 'mark-inside',
      markBBox: markBox,
      independent: true,
      inheritedFrom: null,
    });
    markPartialCoverage(ctx, mark, markBox);
    return;
  }

  markPartialCoverage(ctx, mark, markBox);
}

/** 有显式 target 时的解析。 */
function applyExplicitMark(ctx: ResolveContext, mark: ScopeMark, markBox: BBox): void {
  const explicitTargets = findExplicitTargets(mark, ctx.nodes);
  const target = pickPrimaryTarget(explicitTargets, mark);
  if (!target) {
    applyGeometricMark(ctx, mark, markBox);
    return;
  }
  const labelMode = mark.coverage === 'label';
  const targetGeom = geometryFor(ctx, markBox, target);
  const hasChildren = target.childrenIds.length > 0;
  const targetedSubpart = subpartOfMark(mark);
  const mergedLabels = hasChildren ? [] : mergedSubpartLabelsOf(target);
  const isMergedParent = !hasChildren && mergedLabels.length >= 2;

  if (labelMode) {
    // 题号/标签标记：只选中该节点本身，不传播给子题。
    setSelection(ctx.selections, ctx.ambiguities, target.questionId, {
      mode: 'label',
      reason: hasChildren ? 'parent-label-mark' : 'sub-label-mark',
      markBBox: markBox,
      independent: true,
      inheritedFrom: null,
    });
    if (targetedSubpart) {
      recordSubpartSelection(ctx, target, targetedSubpart, 'SELECTED');
    }
    return;
  }

  // 模型把“只圈了大题号”写成了 coverage=full 的兜底：标记面积远小于父题 bbox、
  // 且完全没压到任何子题时，仍按题号标签处理，只选父题本身、不传播。
  const tinyLabelMark = Boolean(
    targetGeom &&
      (hasChildren || isMergedParent) &&
      targetGeom.markCoverage >= ctx.options.selectCoverage &&
      targetGeom.markArea <= ctx.options.labelAreaRatio * targetGeom.nodeArea &&
      !targetedSubpart &&
      (hasChildren ? !overlapsAnyChildHeavily(ctx, target, markBox) : true),
  );
  if (tinyLabelMark) {
    setSelection(ctx.selections, ctx.ambiguities, target.questionId, {
      mode: 'label',
      reason: 'parent-label-fallback',
      markBBox: markBox,
      independent: true,
      inheritedFrom: null,
    });
    return;
  }

  if (hasChildren && isGroupWrapped(ctx, target, markBox)) {
    selectGroupInherited(ctx, target, markBox, 'parent-mark-group');
    return;
  }

  // 合并识别的大题：题目列表里只有这一道 question，original 里含 (1)(2)(3)(4)，
  // 没有独立子题节点。父题选中状态 + target_subpart/marked_labels 决定每个小题的 allowed。
  if (isMergedParent) {
    if (targetedSubpart) {
      if (mark.coverage === 'partial') {
        // 模型自己说只覆盖一部分：该小题只能 UNCERTAIN，父题待确认。
        recordSubpartSelection(ctx, target, targetedSubpart, 'UNCERTAIN');
        setAmbiguity(ctx.selections, ctx.ambiguities, target.questionId, {
          reason: 'subpart-partial',
          markBBox: markBox,
          strength: 3,
        });
      } else {
        recordSubpartSelection(ctx, target, targetedSubpart, 'SELECTED');
        setSelection(ctx.selections, ctx.ambiguities, target.questionId, {
          mode: 'explicit',
          reason: 'parent-subpart-target',
          markBBox: markBox,
          independent: false,
          inheritedFrom: null,
        });
      }
      markPartialCoverage(ctx, mark, markBox);
      return;
    }
    const coversWhole = Boolean(
      targetGeom && (targetGeom.contains || targetGeom.nodeCoverage >= ctx.options.containsCoverage),
    );
    const overflows = Boolean(
      targetGeom &&
        targetGeom.markArea > targetGeom.nodeArea * ctx.options.partialOverflowRatio,
    );
    if (coversWhole && !(mark.coverage === 'partial' && overflows)) {
      // 标记包住整道合并大题 → 整题选中，子题在 ScopeGroup 里 INHERITED_SELECTED。
      setSelection(ctx.selections, ctx.ambiguities, target.questionId, {
        mode: 'explicit',
        reason: 'parent-mark',
        markBBox: markBox,
        independent: true,
        inheritedFrom: null,
      });
      return;
    }
    // 标记落在合并大题内部、但包不住整题，也没有小题号信息 → 不猜，交用户确认。
    setAmbiguity(ctx.selections, ctx.ambiguities, target.questionId, {
      reason: 'merged-parent-partial',
      markBBox: markBox,
      strength: 3,
    });
    markPartialCoverage(ctx, mark, markBox);
    return;
  }

  // 模型自己说范围不确定（coverage=partial）：
  //   - 只覆盖题目一部分 → UNCERTAIN，不因为 markCoverage 高就选中；
  //   - 包住题目但明显大于题目 bbox（压到相邻题）→ UNCERTAIN。
  if (mark.coverage === 'partial') {
    const coversWhole = Boolean(targetGeom && targetGeom.contains);
    const overflows = Boolean(
      targetGeom &&
        targetGeom.markArea > targetGeom.nodeArea * ctx.options.partialOverflowRatio,
    );
    if (!coversWhole || overflows) {
      if (hasChildren) {
        // 父级只覆盖部分子题：被覆盖子题是“明确被标记覆盖”，记为 SELECTED；
        // 只有整组 ≥95% 被包住时才用 INHERITED_SELECTED（见 selectGroupInherited）。
        applyDescendantGeometry(ctx, target, markBox, 'wrapper', 'parent-mark-partial');
      }
      setAmbiguity(ctx.selections, ctx.ambiguities, target.questionId, {
        reason: 'model-partial',
        markBBox: markBox,
        strength: 3,
      });
      markPartialCoverage(ctx, mark, markBox);
      return;
    }
  }

  // 父容器：标记落在父题区域内、但没有覆盖整组 → 父题本身不选中
  // （避免把“只圈了 (1)”误扩成整道大题），覆盖到的子题按各自几何选中。
  if (
    hasChildren &&
    targetGeom &&
    targetGeom.markCoverage >= ctx.options.selectCoverage &&
    !targetGeom.contains
  ) {
    // 父题范围只被部分覆盖：覆盖到的子题可执行（SELECTED），但不能算“整组继承”。
    applyDescendantGeometry(ctx, target, markBox, 'wrapper', 'parent-mark-partial');
    setAmbiguity(ctx.selections, ctx.ambiguities, target.questionId, {
      reason: 'parent-partial',
      markBBox: markBox,
      strength: 3,
    });
    markPartialCoverage(ctx, mark, markBox);
    return;
  }

  if (
    targetGeom &&
    targetGeom.markCoverage < ctx.options.selectCoverage &&
    !targetGeom.contains
  ) {
    // 模型 target 与几何不一致：优先相信几何上“明确被覆盖”的节点，target 置为 UNCERTAIN。
    const covered = ctx.nodes
      .filter((node) => {
        if (node.questionId === target.questionId) return false;
        const geom = geometryFor(ctx, markBox, node);
        return Boolean(
          geom &&
            (geom.contains || geom.markCoverage >= ctx.options.selectCoverage),
        );
      })
      .sort((left, right) => right.level - left.level);
    if (covered.length) {
      // 只取“最具体”的节点：标记落在父题 bbox 内时，父容器也会满足 markCoverage≥0.9，
      // 但真正被圈的是子题，不能把祖先题也一起执行。
      const coveredIds = new Set(covered.map((node) => node.questionId));
      const mostSpecific = covered.filter(
        (node) =>
          !descendantsOf(ctx.hierarchy, node.questionId).some((child) =>
            coveredIds.has(child.questionId),
          ),
      );
      for (const node of mostSpecific) {
        const geom = geometryFor(ctx, markBox, node)!;
        setSelection(ctx.selections, ctx.ambiguities, node.questionId, {
          mode: geom.contains ? 'wrapper' : 'specific',
          reason: 'mark-inside',
          markBBox: markBox,
          independent: true,
          inheritedFrom: null,
        });
      }
      setAmbiguity(ctx.selections, ctx.ambiguities, target.questionId, {
        reason: 'target-number-mismatch',
        markBBox: markBox,
        strength: 2,
      });
      markPartialCoverage(ctx, mark, markBox);
      return;
    }
    if (
      targetGeom.markCoverage >= ctx.options.partialCoverage ||
      targetGeom.nodeCoverage >= ctx.options.partialCoverage
    ) {
      setAmbiguity(ctx.selections, ctx.ambiguities, target.questionId, {
        reason: 'uncertain-coverage',
        markBBox: markBox,
        strength: 2,
      });
    } else {
      setAmbiguity(ctx.selections, ctx.ambiguities, target.questionId, {
        reason: 'mark-not-on-target',
        markBBox: markBox,
        strength: 1,
      });
    }
    markPartialCoverage(ctx, mark, markBox);
    return;
  }

  // 目标存在但没有 bbox：信任模型给出的题号（仅该节点，不传播）。
  if (!target.bbox) {
    setSelection(ctx.selections, ctx.ambiguities, target.questionId, {
      mode: 'model',
      reason: 'model-target-no-bbox',
      markBBox: null,
      independent: true,
      inheritedFrom: null,
    });
    if (targetedSubpart) {
      recordSubpartSelection(ctx, target, targetedSubpart, 'SELECTED');
    }
    return;
  }

  // 标记在目标题目区域内（题号/题干/选项被覆盖）→ 选中目标。
  setSelection(ctx.selections, ctx.ambiguities, target.questionId, {
    mode: 'explicit',
    reason: hasChildren ? 'parent-mark' : 'sub-mark',
    markBBox: markBox,
    independent: true,
    inheritedFrom: null,
  });

  if (hasChildren) {
    // 父题被选中不自动扩大：子题只按各自几何覆盖判断。
    applyDescendantGeometry(ctx, target, markBox, 'explicit', 'parent-mark-partial');
    for (const child of childNodesOf(ctx.hierarchy, target)) {
      const geom = geometryFor(ctx, markBox, child);
      if (!geom) continue;
      if (geom.contains || geom.markCoverage >= ctx.options.selectCoverage) continue;
      if (
        geom.markCoverage >= ctx.options.partialCoverage ||
        geom.nodeCoverage >= ctx.options.partialCoverage
      ) {
        setAmbiguity(ctx.selections, ctx.ambiguities, child.questionId, {
          reason: 'parent-mark-partial',
          markBBox: markBox,
          strength: 2,
        });
      }
    }
    // 模型 target_subpart 给出的明确小题
    if (targetedSubpart) {
      recordSubpartSelection(ctx, target, targetedSubpart, 'SELECTED');
    }
  }
  markPartialCoverage(ctx, mark, markBox);
}

function applyMark(ctx: ResolveContext, rawMark: ScopeMark): void {
  const mark = normalizeMark(rawMark);
  if (!mark) return;

  // 旧模型/用户确认：没有 bbox 的显式题号证据。
  if (!mark.bbox) {
    const target = pickPrimaryTarget(findExplicitTargets(mark, ctx.nodes), mark);
    if (!target) return;
    const hasChildren = target.childrenIds.length > 0;
    const targetedSubpart = subpartOfMark(mark);
    if (mark.coverage === 'label' || !targetedSubpart) {
      setSelection(ctx.selections, ctx.ambiguities, target.questionId, {
        mode: 'label',
        reason: hasChildren ? 'parent-label-mark' : 'model-label',
        markBBox: null,
        independent: true,
        inheritedFrom: null,
      });
    }
    if (targetedSubpart) {
      recordSubpartSelection(ctx, target, targetedSubpart, 'SELECTED');
    }
    return;
  }

  if (mark.coverage === 'label') {
    // 标签标记即使有 bbox 也只选中该节点本身。
    const explicitTargets = findExplicitTargets(mark, ctx.nodes);
    let target = pickPrimaryTarget(explicitTargets, mark);
    if (!target) {
      // 没有 target 时按几何找“标记所在的最小题目”，仍不传播。
      const containing = ctx.nodes
        .filter((node) => {
          if (!node.bbox) return false;
          const center = rectCenter(mark.bbox!);
          return rectContainsPoint(node.bbox, center.x, center.y, 0.005);
        })
        .sort((left, right) => {
          const areaLeft = left.bbox ? rectArea(left.bbox) : Number.POSITIVE_INFINITY;
          const areaRight = right.bbox ? rectArea(right.bbox) : Number.POSITIVE_INFINITY;
          return areaLeft - areaRight;
        });
      target = containing[0] ?? null;
    }
    if (!target) {
      markPartialCoverage(ctx, mark, mark.bbox);
      return;
    }
    applyExplicitMark(ctx, { ...mark, coverage: 'label' } as ScopeMark, mark.bbox);
    return;
  }

  const explicitTargets = findExplicitTargets(mark, ctx.nodes);
  if (explicitTargets.length) {
    applyExplicitMark(ctx, mark, mark.bbox);
  } else {
    applyGeometricMark(ctx, mark, mark.bbox);
  }
}

/* ------------------------------------------------------------------ */
/* 旧模型输出 / 用户确认证据合成                                        */
/* ------------------------------------------------------------------ */

function synthesizeLegacyMarks(questions: ScopeQuestionInput[], markedLabels: string[]): ScopeMark[] {
  const marks: ScopeMark[] = [];
  for (const question of questions) {
    if (question.markBBox) {
      marks.push({
        id: `q-mark:${question.id}`,
        markType: question.markType,
        bbox: question.markBBox,
        targetNumber: question.number,
        coverage: 'full',
      });
      continue;
    }
    if (question.selectedByMark) {
      marks.push({
        id: `q-selected:${question.id}`,
        markType: question.markType,
        bbox: null,
        targetNumber: question.number,
        coverage: 'label',
      });
    }
  }
  for (const [index, label] of markedLabels.entries()) {
    const text = String(label ?? '').trim();
    if (!text) continue;
    marks.push({
      id: `marked-label:${index}`,
      bbox: null,
      targetNumber: text,
      coverage: 'label',
    });
  }
  return marks;
}

/* ------------------------------------------------------------------ */
/* 状态推导 + 题组                                                     */
/* ------------------------------------------------------------------ */

function buildSubpartStatesForMergedParent(
  ctx: ResolveContext,
  parent: QuestionHierarchyNode,
  parentState: SelectionState,
): ScopeSubpartState[] {
  const labels = mergedSubpartLabelsOf(parent);
  if (!labels.length) return [];
  const explicit = ctx.subpartSelections.get(parent.questionId);
  const hasExplicit = Boolean(explicit && explicit.size);
  return labels.slice(0, LIMITS.subpartsPerGroup).map((label) => {
    const normalized = normalizeSubpartLabel(label) ?? label;
    const explicitState = explicit?.get(normalized) ?? explicit?.get(label);
    let state: SelectionState;
    let reason: string;
    if (explicitState) {
      state = explicitState;
      reason = 'subpart-target';
    } else if (hasExplicit) {
      // 模型只标了部分小题：其余小题明确不输出，不能被父题“整组选中”带进来。
      state = 'NOT_SELECTED';
      reason = 'parent-subpart-not-covered';
    } else if (parentState === 'SELECTED' || parentState === 'INHERITED_SELECTED') {
      // 父题整组被标记覆盖 → 小题继承；只圈了父题号（标签标记）→ 小题未选中。
      const parentEvidence = ctx.selections.get(parent.questionId);
      const groupLevel =
        parentEvidence?.mode === 'group' ||
        parentEvidence?.mode === 'wrapper' ||
        parentEvidence?.mode === 'explicit';
      state = groupLevel ? 'INHERITED_SELECTED' : 'NOT_SELECTED';
      reason = groupLevel ? 'parent-mark' : 'parent-label-no-inherit';
    } else if (parentState === 'UNCERTAIN') {
      state = 'UNCERTAIN';
      reason = 'parent-uncertain';
    } else {
      state = 'NOT_SELECTED';
      reason = 'parent-not-selected';
    }
    return {
      label: formatQuestionNumber(parent.mainNumber, normalized, { space: true }) || label,
      state,
      questionId: null,
      bbox: null,
      reason,
    };
  });
}

interface DerivedState {
  state: SelectionState;
  reason: string;
  markBBox: BBox | null;
  independentMark: boolean;
  inheritedFrom: string | null;
}

function deriveStates(ctx: ResolveContext): Map<string, DerivedState> {
  // 1) 应用“整组继承”。
  for (const inherit of ctx.inheritedGroups) {
    for (const child of descendantsOf(ctx.hierarchy, inherit.parentId)) {
      if (ctx.selections.has(child.questionId)) continue;
      setSelection(ctx.selections, ctx.ambiguities, child.questionId, {
        mode: 'inherit',
        reason: 'parent-mark',
        markBBox: inherit.markBBox,
        independent: false,
        inheritedFrom: inherit.parentId,
      });
    }
  }

  const derived = new Map<string, DerivedState>();
  const baseFor = (nodeId: string): DerivedState | null => {
    const evidence = ctx.selections.get(nodeId);
    if (evidence) {
      const inherited =
        evidence.mode === 'inherit'
          ? 'INHERITED_SELECTED'
          : 'SELECTED';
      return {
        state: inherited,
        reason: evidence.reason,
        markBBox: evidence.markBBox,
        independentMark: evidence.independent,
        inheritedFrom: evidence.inheritedFrom,
      };
    }
    const ambiguity = ctx.ambiguities.get(nodeId);
    if (ambiguity) {
      return {
        state: 'UNCERTAIN',
        reason: `uncertain-${ambiguity.reason}`,
        markBBox: ambiguity.markBBox,
        independentMark: false,
        inheritedFrom: null,
      };
    }
    const rejection = ctx.rejections.get(nodeId);
    if (rejection) {
      return {
        state: 'NOT_SELECTED',
        reason: rejection,
        markBBox: null,
        independentMark: false,
        inheritedFrom: null,
      };
    }
    return null;
  };

  // 2) 先给有直接证据的节点，再自底向上推导无证据节点。
  for (const node of ctx.hierarchy.nodes) {
    const base = baseFor(node.questionId);
    if (base) derived.set(node.questionId, base);
  }
  const deepestFirst = [...ctx.hierarchy.nodes].sort((left, right) => right.level - left.level);
  for (const node of deepestFirst) {
    if (derived.has(node.questionId)) continue;
    const children = childNodesOf(ctx.hierarchy, node);
    if (children.length) {
      const childStates = children.map(
        (child) => derived.get(child.questionId)?.state ?? 'UNCERTAIN',
      );
      const anySelected = childStates.some((state) => stateIsSelected(state));
      const anyUncertain = childStates.some((state) => state === 'UNCERTAIN');
      const allRejected = childStates.every((state) => stateIsRejected(state));
      if (anySelected) {
        derived.set(node.questionId, {
          // 父题自身没有被直接标记：执行以子题为准，父题不重复执行。
          state: 'NOT_SELECTED',
          reason: anyUncertain ? 'children-partial' : 'children-marked',
          markBBox: null,
          independentMark: false,
          inheritedFrom: null,
        });
      } else if (anyUncertain) {
        derived.set(node.questionId, {
          state: 'UNCERTAIN',
          reason: 'children-uncertain',
          markBBox: null,
          independentMark: false,
          inheritedFrom: null,
        });
      } else {
        derived.set(node.questionId, {
          state: allRejected ? 'INHERITED_NOT_SELECTED' : 'NOT_SELECTED',
          reason: 'children-not-selected',
          markBBox: null,
          independentMark: false,
          inheritedFrom: null,
        });
      }
      continue;
    }
    // 叶子题：看父级状态。
    const parent = node.parentQuestionId ? ctx.hierarchy.byId[node.parentQuestionId] : null;
    const parentState = parent ? derived.get(parent.questionId)?.state : null;
    if (stateIsSelected(parentState)) {
      // 父题/题号标签被选中但子题没被覆盖 → 子题 NOT_SELECTED（不传播）。
      derived.set(node.questionId, {
        state: 'NOT_SELECTED',
        reason: 'parent-mark-not-covering',
        markBBox: null,
        independentMark: false,
        inheritedFrom: null,
      });
    } else if (parentState === 'UNCERTAIN') {
      const siblingSelected = parent
        ? childNodesOf(ctx.hierarchy, parent).some((sibling) =>
            stateIsSelected(derived.get(sibling.questionId)?.state),
          )
        : false;
      // 标记根本没碰到该题时，不把它卷进“父题范围待确认”里。
      const untouched = !ctx.touchedIds.has(node.questionId);
      derived.set(node.questionId, {
        state: siblingSelected || untouched ? 'NOT_SELECTED' : 'UNCERTAIN',
        reason: siblingSelected
          ? 'parent-mark-excluded'
          : untouched
            ? 'no-mark'
            : 'parent-uncertain',
        markBBox: null,
        independentMark: false,
        inheritedFrom: null,
      });
    } else {
      derived.set(node.questionId, {
        state: 'NOT_SELECTED',
        reason: 'no-mark',
        markBBox: null,
        independentMark: false,
        inheritedFrom: null,
      });
    }
  }

  return derived;
}

function buildGroups(
  ctx: ResolveContext,
  derived: Map<string, DerivedState>,
  source: 'auto' | 'user-confirmed',
): ScopeGroup[] {
  const groups: ScopeGroup[] = [];
  for (const node of ctx.hierarchy.nodes) {
    const state = derived.get(node.questionId)?.state ?? 'UNCERTAIN';
    const children = childNodesOf(ctx.hierarchy, node);
    const childSubparts: ScopeSubpartState[] = children.map((child) => {
      const childState = derived.get(child.questionId);
      return {
        label:
          formatQuestionNumber(node.mainNumber, child.subpart, { space: true }) ||
          child.number,
        state: childState?.state ?? 'UNCERTAIN',
        questionId: child.synthetic ? null : child.questionId,
        bbox: child.bbox,
        reason: childState?.reason ?? 'unknown',
      };
    });
    // 1.3.0 最常见的形态：题目列表里只有一道“合并识别的大题”（original 含 (1)(2)(3)(4)），
    // 没有独立子题对象。这里也要生成 ScopeGroup，Track F 才能拿到 allowed 小题列表。
    const mergedSubparts = childSubparts.length
      ? childSubparts
      : buildSubpartStatesForMergedParent(ctx, node, state);
    if (children.length || mergedSubparts.length >= 2) {
      const anyUncertain =
        mergedSubparts.some((subpart) => subpart.state === 'UNCERTAIN') ||
        state === 'UNCERTAIN';
      const resolution: ScopeGroup['resolution'] =
        source === 'user-confirmed'
          ? 'confirmed'
          : anyUncertain
            ? 'pending'
            : 'auto';
      groups.push({
        id: `group:${node.questionId}`,
        parentQuestionId: node.synthetic ? null : node.questionId,
        parentNumber: node.mainNumber ?? node.number,
        page: node.page,
        sourceImageId: node.sourceImageId,
        bbox: node.spanBBox ?? node.bbox,
        subparts: mergedSubparts,
        resolution,
        evidence:
          derived.get(node.questionId)?.reason ??
          node.reason ??
          (node.synthetic ? 'synthetic-parent' : undefined),
      });
      continue;
    }
    // 单题但不是“干净未选中”的模糊题 → 也生成一个单题组，UI 可弹窗确认。
    if (state === 'UNCERTAIN' && !node.synthetic) {
      groups.push({
        id: `group:${node.questionId}`,
        parentQuestionId: node.questionId,
        parentNumber: node.mainNumber ?? node.number,
        page: node.page,
        sourceImageId: node.sourceImageId,
        bbox: node.bbox,
        subparts: [
          {
            label: node.number || formatQuestionNumber(node.mainNumber, node.subpart),
            state,
            questionId: node.questionId,
            bbox: node.bbox,
            reason: derived.get(node.questionId)?.reason ?? 'uncertain',
          },
        ],
        resolution: source === 'user-confirmed' ? 'confirmed' : 'pending',
      });
    }
  }
  return groups;
}

/* ------------------------------------------------------------------ */
/* 用户框选区域                                                        */
/* ------------------------------------------------------------------ */

function normalizeRegions(regions: ScopeResolutionInput['regions']): BBox[] {
  if (!Array.isArray(regions)) return [];
  const result: BBox[] = [];
  for (const region of regions.slice(0, LIMITS.regionsPerImage)) {
    const box = normalizeScopeBBox(region);
    if (box) result.push(box);
  }
  return result;
}

function isInsideRegions(nodeBox: BBox | null, regionBoxes: BBox[]): boolean {
  if (!nodeBox || !regionBoxes.length) return false;
  const center = rectCenter(nodeBox);
  if (regionBoxes.some((region) => rectContainsPoint(region, center.x, center.y))) return true;
  const maxCoverage = Math.max(...regionBoxes.map((region) => coverageOf(nodeBox, region)));
  return maxCoverage >= 0.5;
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

export function resolveScope(input: ScopeResolutionInput): ScopeResolution {
  const questions = (input.questions ?? []).filter(
    (question): question is ScopeQuestionInput => Boolean(question && question.id),
  );
  const options = resolveOptions(input.options);
  const hierarchy =
    input.hierarchy ??
    buildHierarchy(questions, {
      ...(options.columns != null ? { columns: options.columns } : {}),
    });
  const normalizedSource: 'auto' | 'user-confirmed' =
    input.source === 'user-confirmed' || Array.isArray(options.allowedQuestionIds)
      ? 'user-confirmed'
      : 'auto';
  const explicitMarks = (input.marks ?? [])
    .map((mark) => normalizeMark(mark))
    .filter((mark): mark is ScopeMark => Boolean(mark));
  const markedLabels = (input.markedLabels ?? []).map((label) => String(label ?? '').trim()).filter(Boolean);
  const questionFilter: 'marked_only' | 'all' =
    input.questionFilter === 'marked_only'
      ? 'marked_only'
      : input.questionFilter === 'all'
        ? 'all'
        : explicitMarks.length
          ? 'marked_only'
          : 'all';
  const regionBoxes = normalizeRegions(input.regions);

  const ctx: ResolveContext = {
    hierarchy,
    options,
    nodes: hierarchy.nodes.filter((node) => !node.synthetic || node.childrenIds.length > 0),
    byId: hierarchy.byId,
    selections: new Map(),
    ambiguities: new Map(),
    inheritedGroups: [],
    subpartSelections: new Map(),
    touchedIds: new Set(),
    rejections: new Map(),
    allowedNodeIds: Array.isArray(options.allowedQuestionIds)
      ? new Set(options.allowedQuestionIds)
      : null,
  };

  const entryOrder: string[] = [];

  /* ---------- 情况 0：用户确认的显式 allowed 列表（不做任何猜测） ---------- */
  if (ctx.allowedNodeIds) {
    for (const node of ctx.nodes) {
      if (node.synthetic) continue;
      const allowed = ctx.allowedNodeIds.has(node.questionId);
      if (allowed) {
        setSelection(ctx.selections, ctx.ambiguities, node.questionId, {
          mode: 'user',
          reason: 'user-confirm',
          markBBox: null,
          independent: true,
          inheritedFrom: null,
        });
      } else {
        setRejection(ctx, node.questionId, 'user-confirm-not-selected');
      }
      entryOrder.push(node.questionId);
    }
  } else if (regionBoxes.length) {
    /* ---------- 情况 1：用户框选区域本身是显式范围 ---------- */
    const inside = new Set<string>();
    for (const node of ctx.nodes) {
      const box = node.bbox ?? node.spanBBox;
      if (isInsideRegions(box, regionBoxes)) inside.add(node.questionId);
    }
    const hasModelEvidence =
      explicitMarks.length > 0 ||
      markedLabels.length > 0 ||
      questions.some((question) => question.selectedByMark || question.markBBox);
    const regionSelectsAll = questionFilter === 'all' || !hasModelEvidence;
    if (regionSelectsAll) {
      for (const node of ctx.nodes) {
        const isInside = inside.has(node.questionId);
        if (isInside) {
          setSelection(ctx.selections, ctx.ambiguities, node.questionId, {
            mode: 'region',
            reason: 'region',
            markBBox: null,
            independent: true,
            inheritedFrom: null,
          });
        } else {
          setRejection(ctx, node.questionId, 'region-outside');
        }
        if (!node.synthetic) entryOrder.push(node.questionId);
      }
    } else {
      // 框选区域 + 标记同时存在：只考虑区域内题目。
      const insideNodes = ctx.nodes.filter((node) => inside.has(node.questionId));
      const outsideNodes = ctx.nodes.filter((node) => !inside.has(node.questionId));
      for (const node of outsideNodes) {
        setRejection(ctx, node.questionId, 'region-outside');
        if (!node.synthetic) entryOrder.push(node.questionId);
      }
      ctx.nodes = insideNodes;
      runMarkResolution(ctx, explicitMarks, markedLabels, questions);
      for (const node of ctx.nodes) {
        if (!node.synthetic) entryOrder.push(node.questionId);
      }
    }
  } else if (
    questionFilter === 'all' &&
    !explicitMarks.length &&
    !markedLabels.length &&
    !questions.some((question) => question.selectedByMark || question.markBBox)
  ) {
    /* ---------- 情况 2：没有标记，整页题目全选 ---------- */
    for (const node of ctx.nodes) {
      if (!node.parentQuestionId) {
        setSelection(ctx.selections, ctx.ambiguities, node.questionId, {
          mode: 'rule',
          reason: 'no-mark-select-all',
          markBBox: null,
          independent: false,
          inheritedFrom: null,
        });
        // 顶层题整页全选时，子题继承选中（与“父级整体覆盖”一致）。
        if (node.childrenIds.length) {
          ctx.inheritedGroups.push({ parentId: node.questionId, markBBox: null });
        }
      }
      if (!node.synthetic) entryOrder.push(node.questionId);
    }
  } else {
    /* ---------- 情况 3：按标记解析 ---------- */
    const hasModelEvidence =
      explicitMarks.length > 0 ||
      markedLabels.length > 0 ||
      questions.some((question) => question.selectedByMark || question.markBBox);
    if (questionFilter === 'marked_only' && !hasModelEvidence) {
      // 模型声明 marked_only 却没有任何标记证据：保持 1.3.0 的“回退整页”行为。
      for (const node of ctx.nodes) {
        if (node.synthetic) continue;
        setSelection(ctx.selections, ctx.ambiguities, node.questionId, {
          mode: 'rule',
          reason: 'rule-fallback-no-marks',
          markBBox: null,
          independent: false,
          inheritedFrom: null,
        });
        entryOrder.push(node.questionId);
      }
    } else {
      runMarkResolution(ctx, explicitMarks, markedLabels, questions);
      for (const node of ctx.nodes) {
        if (!node.synthetic) entryOrder.push(node.questionId);
      }
    }
  }

  const derived = deriveStates(ctx);
  const groups = buildGroups(ctx, derived, normalizedSource);
  const states: Record<string, ScopeStateInfo> = {};
  const entries: ScopeEntry[] = [];
  const questionById = new Map(questions.map((question) => [question.id, question]));
  const orderedIds = entryOrder.length
    ? entryOrder
    : [...ctx.hierarchy.nodes]
        .filter((node) => !node.synthetic)
        .map((node) => node.questionId);
  for (const questionId of orderedIds) {
    const question = questionById.get(questionId);
    if (!question) continue;
    const node = ctx.hierarchy.byId[questionId];
    const state = derived.get(questionId);
    const finalState: SelectionState = state?.state ?? 'UNCERTAIN';
    const reason = state?.reason ?? 'unknown';
    const info: ScopeStateInfo = {
      questionId,
      state: finalState,
      reason,
      markBBox: state?.markBBox ?? null,
      independentMark: Boolean(state?.independentMark),
      inheritedFrom: state?.inheritedFrom ?? null,
    };
    states[questionId] = info;
    entries.push({
      questionId,
      number: node?.number ?? question.number,
      state: finalState,
      reason,
    });
  }
  const unresolvedCount = entries.filter((entry) => entry.state === 'UNCERTAIN').length;
  // v1.5：统计“无法归属到任何题目”的视觉标记。它们不参与选择、不会扩大范围，
  // 但必须记录并在 UI 提示，避免用户以为系统已经处理。
  const unmatchedMarkCount = countUnmatchedMarks(explicitMarks, ctx.hierarchy.nodes, options);
  const manifest = buildScopeManifest({
    entries,
    groups,
    questionFilter,
    source: normalizedSource,
    createdAt: input.createdAt,
    unmatchedMarkCount,
  });
  return {
    entries,
    groups,
    unresolvedCount,
    manifest,
    states,
    order: hierarchy.order.filter((id) => Boolean(questionById.get(id))),
  };
}

function runMarkResolution(
  ctx: ResolveContext,
  explicitMarks: ScopeMark[],
  markedLabels: string[],
  questions: ScopeQuestionInput[],
): void {
  const marks =
    explicitMarks.length > 0
      ? explicitMarks
      : synthesizeLegacyMarks(questions, markedLabels);
  for (const mark of marks) applyMark(ctx, mark);
}

/* ------------------------------------------------------------------ */
/* manifest / 应用 / 校验                                               */
/* ------------------------------------------------------------------ */

export interface BuildScopeManifestInput {
  entries: ScopeEntry[];
  groups: ScopeGroup[];
  questionFilter: 'marked_only' | 'all';
  source?: 'auto' | 'user-confirmed';
  createdAt?: number;
  unmatchedMarkCount?: number;
}

/** 生成执行清单（识别完成后保存到 Notebook.scope）。 */
export function buildScopeManifest(input: BuildScopeManifestInput): ScopeManifest {
  const entries = Array.isArray(input.entries) ? input.entries : [];
  return {
    createdAt: input.createdAt ?? Date.now(),
    questionFilter: input.questionFilter === 'marked_only' ? 'marked_only' : 'all',
    groups: Array.isArray(input.groups) ? input.groups : [],
    entries,
    unresolvedCount: entries.filter((entry) => entry.state === 'UNCERTAIN').length,
    source: input.source === 'user-confirmed' ? 'user-confirmed' : 'auto',
    ...(input.unmatchedMarkCount ? { unmatchedMarkCount: input.unmatchedMarkCount } : {}),
  };
}

/**
 * 统计无法归属到任何题目的标记：
 * - 没有 bbox 也没有 target 的标记（在 normalize 里已被丢弃，不会到这里）；
 * - 有 target 但 node 列表里匹配不到题号/小题号；
 * - 有 bbox 但与所有题目 bbox 都没有交集。
 * 只用于提示/日志，不改变选择结果。
 */
function countUnmatchedMarks(
  marks: ScopeMark[],
  nodes: QuestionHierarchyNode[],
  options: ScopeOptions & typeof DEFAULT_OPTIONS,
): number {
  if (!marks.length) return 0;
  const realNodes = nodes.filter((node) => !node.synthetic && node.bbox);
  let unmatched = 0;
  for (const mark of marks) {
    const target = (mark.targetNumber ?? '').replace(/\s+/g, '');
    const subpart = (mark.targetSubpart ?? '').replace(/\s+/g, '').toLowerCase();
    const matchedByNumber = Boolean(
      target &&
        realNodes.some((node) => {
          const number = (node.number ?? '').replace(/\s+/g, '');
          const sub = (node.subpart ?? '').toLowerCase();
          return number.includes(target) || (subpart && sub === subpart);
        }),
    );
    const box = mark.bbox;
    const matchedByGeometry = Boolean(
      box &&
        realNodes.some((node) => {
          if (!node.bbox) return false;
          if (intersectRect(box as BBox, node.bbox)) return true;
          return coverageOf(node.bbox, box) >= options.labelAreaRatio;
        }),
    );
    if (!matchedByNumber && !matchedByGeometry) unmatched += 1;
  }
  return unmatched;
}

/**
 * 把范围解析结果应用到识别出的题目列表：
 *   - kept：只包含 SELECTED / INHERITED_SELECTED，带 selection/selectionReason/markBBox 等字段；
 *   - dropped：NOT_SELECTED / INHERITED_NOT_SELECTED / UNCERTAIN（UNCERTAIN 的 scopePending=true）；
 *   - pendingGroups：resolution='pending' 的题组，UI 应弹窗让用户勾选。
 */
export function applyScopeToQuestions(
  questions: QuestionItem[],
  resolution: ScopeResolution | null | undefined,
): ApplyScopeResult {
  const kept: QuestionItem[] = [];
  const dropped: QuestionItem[] = [];
  const pendingGroups = (resolution?.groups ?? []).filter(
    (group) => group.resolution === 'pending',
  );
  const stateMap = resolution?.states ?? {};
  const entryMap = new Map((resolution?.entries ?? []).map((entry) => [entry.questionId, entry]));
  for (const question of questions ?? []) {
    const info = stateMap[question.id];
    const entry = entryMap.get(question.id);
    const state: SelectionState = info?.state ?? entry?.state ?? 'UNCERTAIN';
    question.selection = state;
    question.selectionReason = info?.reason ?? entry?.reason ?? 'unknown';
    question.scopePending = state === 'UNCERTAIN';
    question.independentMark = Boolean(info?.independentMark);
    if (info?.markBBox) question.markBBox = info.markBBox;
    if (stateIsSelected(state)) {
      kept.push(question);
    } else {
      dropped.push(question);
    }
  }
  return { kept, dropped, pendingGroups };
}

/**
 * 入库前最后校验（Track F 用）：模型多输出的未选子题必须丢弃，只保留 manifest 白名单。
 * manifest 为空时保持旧行为（不丢弃），并在返回的 allowed 里列出全部。
 */
export function validateAgainstManifest(
  questions: QuestionItem[],
  manifest: ScopeManifest | null | undefined,
): ValidateManifestResult {
  const all = questions ?? [];
  if (!manifest || !Array.isArray(manifest.entries) || !manifest.entries.length) {
    return {
      questions: [...all],
      dropped: [],
      missing: [],
      allowed: all.map((question) => question.id),
    };
  }
  const allowedSet = new Set(
    manifest.entries
      .filter((entry) => stateIsSelected(entry.state))
      .map((entry) => entry.questionId),
  );
  const presentIds = new Set(all.map((question) => question.id));
  const kept: QuestionItem[] = [];
  const dropped: QuestionItem[] = [];
  for (const question of all) {
    if (allowedSet.has(question.id)) {
      const entry = manifest.entries.find((item) => item.questionId === question.id);
      question.selection = entry?.state ?? 'SELECTED';
      question.selectionReason = entry?.reason ?? 'manifest';
      question.scopePending = false;
      kept.push(question);
    } else {
      const entry = manifest.entries.find((item) => item.questionId === question.id);
      const state: SelectionState = entry?.state ?? 'NOT_SELECTED';
      question.selection = state;
      question.selectionReason = entry?.reason ?? 'not-in-manifest';
      question.scopePending = state === 'UNCERTAIN';
      dropped.push(question);
    }
  }
  const missing = [...allowedSet].filter((id) => !presentIds.has(id));
  return { questions: kept, dropped, missing, allowed: [...allowedSet] };
}

/** 便捷：取某题在解析结果里的状态。 */
export function scopeStateOf(
  resolution: ScopeResolution | null | undefined,
  questionId: string,
): SelectionState | null {
  if (!resolution) return null;
  return resolution.states[questionId]?.state ?? null;
}

/** 便捷：manifest 里某题是否可执行。 */
export function isQuestionAllowedByManifest(
  manifest: ScopeManifest | null | undefined,
  questionId: string,
): boolean {
  if (!manifest) return true;
  const entry = manifest.entries.find((item) => item.questionId === questionId);
  return Boolean(entry && stateIsSelected(entry.state));
}

/** 便捷：统计 manifest 中各状态数量（报告/UI 用）。 */
export function summarizeManifest(manifest: ScopeManifest | null | undefined): {
  total: number;
  selected: number;
  inheritedSelected: number;
  notSelected: number;
  inheritedNotSelected: number;
  uncertain: number;
  pendingGroups: number;
} {
  const entries = manifest?.entries ?? [];
  const count = (state: SelectionState) =>
    entries.filter((entry) => entry.state === state).length;
  return {
    total: entries.length,
    selected: count('SELECTED'),
    inheritedSelected: count('INHERITED_SELECTED'),
    notSelected: count('NOT_SELECTED'),
    inheritedNotSelected: count('INHERITED_NOT_SELECTED'),
    uncertain: count('UNCERTAIN'),
    pendingGroups: (manifest?.groups ?? []).filter((group) => group.resolution === 'pending').length,
  };
}

/** 由 hierarchy + 解析结果生成 ScopeGroup.subparts 的便捷入口（Track F 弹窗用）。 */
export function scopeGroupsOf(
  resolution: ScopeResolution | null | undefined,
): ScopeGroup[] {
  return resolution?.groups ?? [];
}
