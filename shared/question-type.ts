/**
 * ATLAS v1.7 · 数学题型统一分类（主进程导出 + 渲染层界面唯一共用入口）
 *
 * 设计目标（对应 v1.7 任务书）：
 * 1. 每道已识别数学题归入四种题型之一：选择题 / 填空题 / 计算题 / 解答题；
 * 2. 分类必须建立统一数据关联：分类报告与试卷模式调用同一套函数，禁止两套判断逻辑；
 * 3. 优先复用已有识别数据（`type` 文字、`options`、题干等），不重复 OCR / 不重复调用模型；
 * 4. 无法可靠判断时不猜测 —— 返回 category = null，交由界面人工确认；
 * 5. 父题 / 小题关系必须保留：同一题组作为一个整体分类，不因分类把综合题拆散；
 * 6. 旧数据完全兼容：不要求新增字段，分类结果由既有字段确定性推导。
 *
 * 本文件是纯函数模块，不依赖 fs / electron，可同时在 Node 测试与浏览器渲染层使用。
 */

import type { Confidence, QuestionCategory, QuestionItem } from './types';

/* ------------------------------------------------------------------ */
/* 常量与文案                                                          */
/* ------------------------------------------------------------------ */

/** 四个统一题型，顺序即报告/试卷章节顺序。 */
export const QUESTION_CATEGORIES: readonly QuestionCategory[] = [
  'choice',
  'fill',
  'calc',
  'solution',
] as const;

export const QUESTION_CATEGORY_LABEL: Record<QuestionCategory, string> = {
  choice: '选择题',
  fill: '填空题',
  calc: '计算题',
  solution: '解答题',
};

/** 章节英文辅助标识（与 Word 报告章节 eyebrow 一致）。 */
export const QUESTION_CATEGORY_EN: Record<QuestionCategory, string> = {
  choice: 'MULTIPLE CHOICE',
  fill: 'FILL IN THE BLANK',
  calc: 'CALCULATION',
  solution: 'SOLUTION',
};

export const QUESTION_CATEGORY_DESCRIPTION: Record<QuestionCategory, string> = {
  choice: '要求从给出的选项中选择答案',
  fill: '要求填写数值、表达式或数学结论',
  calc: '以计算、运算或推导为主要要求',
  solution: '要求完整过程、逻辑论证或综合推理',
};

export const QUESTION_CATEGORY_INDEX: Record<QuestionCategory, number> = {
  choice: 0,
  fill: 1,
  calc: 2,
  solution: 3,
};

const CONFIDENCE_RANK: Record<Confidence, number> = { high: 3, medium: 2, low: 1 };

/** 分类来源：user 人工确认 > model 模型输出 > 本地规则推断。 */
export type CategorySource =
  | 'user'
  | 'model'
  | 'stored'
  | 'type-text'
  | 'options'
  | 'content'
  | 'parent'
  | 'unknown';

export interface QuestionCategoryInfo {
  /** null 表示无法可靠判断，必须人工确认；不得猜测成四种之一。 */
  category: QuestionCategory | null;
  source: CategorySource;
  confidence: Confidence;
  reason: string;
}

export interface ClassificationOptions {
  /** 人工确认覆盖：key = questionId；优先级最高，且会持久化到 notebook.json。 */
  overrides?: Record<string, QuestionCategory>;
}

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

export function isQuestionCategory(value: unknown): value is QuestionCategory {
  return value === 'choice' || value === 'fill' || value === 'calc' || value === 'solution';
}

/** 去重 + 按统一顺序（选择题→填空题→计算题→解答题）排序；非法值丢弃。 */
export function normalizeCategoryList(value: unknown): QuestionCategory[] {
  const raw = Array.isArray(value) ? value : [];
  const seen = new Set<QuestionCategory>();
  for (const item of raw) {
    if (isQuestionCategory(item)) seen.add(item);
  }
  return QUESTION_CATEGORIES.filter((category) => seen.has(category));
}

/** 把任意输入（规范值 / 中文标签 / 英文标签）转成统一分类，无法识别返回 null。 */
export function normalizeCategory(value: unknown): QuestionCategory | null {
  if (isQuestionCategory(value)) return value;
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (!text) return null;
  switch (text) {
    case 'choice':
    case '选择题':
    case '单选题':
    case '单项选择题':
    case '多选题':
    case '多项选择题':
    case '不定项选择题':
    case '判断题':
    case 'multiple choice':
      return 'choice';
    case 'fill':
    case '填空题':
    case 'fill in the blank':
      return 'fill';
    case 'calc':
    case 'calculation':
    case '计算题':
    case '运算题':
      return 'calc';
    case 'solution':
    case '解答题':
    case 'solution / proof':
      return 'solution';
    default:
      return categoryFromTypeText(value);
  }
}

const EXACT_TYPE_LABELS: Record<string, QuestionCategory> = {
  选择题: 'choice',
  单选题: 'choice',
  单项选择题: 'choice',
  多选题: 'choice',
  多项选择题: 'choice',
  不定项选择题: 'choice',
  判断题: 'choice',
  填空题: 'fill',
  计算题: 'calc',
  运算题: 'calc',
  解答题: 'solution',
  证明题: 'solution',
  综合题: 'solution',
  简答题: 'solution',
  应用题: 'solution',
  阅读题: 'solution',
};

interface TypeTextRule {
  category: QuestionCategory;
  pattern: RegExp;
}

/** 题型文字兜底规则：文字里出现这些词时按出现位置最早者判断。 */
const TYPE_TEXT_RULES: readonly TypeTextRule[] = [
  { category: 'choice', pattern: /选择|单选|多选|不定项|判断/ },
  { category: 'fill', pattern: /填空|填写|补全/ },
  { category: 'solution', pattern: /解答|证明|求证|综合|简答|应用|论述|探究|作图|讨论/ },
  { category: 'calc', pattern: /计算|运算|化简|求值/ },
];

/**
 * 按「题型文字」判断分类（这是旧数据里最可靠的已有信号）。
 * 精确标签给 high；包含式匹配给 medium；无法识别返回 null。
 */
export function categoryFromTypeText(value: unknown): QuestionCategory | null {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  const exact = EXACT_TYPE_LABELS[text];
  if (exact) return exact;
  let best: { category: QuestionCategory; at: number; order: number } | null = null;
  for (let order = 0; order < TYPE_TEXT_RULES.length; order += 1) {
    const rule = TYPE_TEXT_RULES[order];
    const match = rule.pattern.exec(text);
    if (!match) continue;
    const candidate = { category: rule.category, at: match.index, order };
    if (!best || candidate.at < best.at || (candidate.at === best.at && candidate.order < best.order)) {
      best = candidate;
    }
  }
  return best ? best.category : null;
}

/** 题型文字是否是系统已知的精确标签（用于置信度判断）。 */
function isExactTypeLabel(value: unknown): boolean {
  const text = typeof value === 'string' ? value.trim() : '';
  return Boolean(text && EXACT_TYPE_LABELS[text]);
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function inline(value: unknown, maxLength = 40): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function weakestConfidence(values: Confidence[]): Confidence {
  let result: Confidence = 'high';
  for (const value of values) {
    if (CONFIDENCE_RANK[value] < CONFIDENCE_RANK[result]) result = value;
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* 单题分类                                                            */
/* ------------------------------------------------------------------ */

/** 题目内容层面的兜底信号：只在题型文字缺失/无法识别时使用，且不强行猜测。 */
function contentSignal(question: Partial<QuestionItem>): QuestionCategoryInfo | null {
  const options = stringArray(question.options);
  if (options.length >= 2) {
    return {
      category: 'choice',
      source: 'options',
      confidence: 'high',
      reason: `题目含 ${options.length} 个选项，按选择题处理`,
    };
  }
  const original = typeof question.original === 'string' ? question.original : '';
  const answer = typeof question.answer === 'string' ? question.answer : '';
  const text = `${original}\n${answer}`;
  if (/(?:_{2,}|＿{2,}|（\s*）|\(\s*\))/.test(original)) {
    return {
      category: 'fill',
      source: 'content',
      confidence: 'medium',
      reason: '题干含填空占位符（横线/括号），按填空题处理',
    };
  }
  if (/证明|求证|试证/.test(original)) {
    return {
      category: 'solution',
      source: 'content',
      confidence: 'medium',
      reason: '题干含证明要求，按解答题处理',
    };
  }
  if (/(?:计算|运算|求值|化简|求极限|求导数|求积分|解方程|求解)/.test(original)) {
    return {
      category: 'calc',
      source: 'content',
      confidence: 'medium',
      reason: '题干以计算/运算要求为主，按计算题处理',
    };
  }
  if (!text.trim()) {
    return {
      category: null,
      source: 'unknown',
      confidence: 'low',
      reason: '题目内容为空，无法判断题型',
    };
  }
  return null;
}

/**
 * 给一道题判定统一题型。
 *
 * 优先级：人工确认覆盖 > 已保存 questionType > 既有 type 文字 > 内容特征 > 未知（null）。
 * 返回 category = null 时调用方必须走人工确认，不得猜测。
 */
export function classifyQuestion(
  question: Partial<QuestionItem> | null | undefined,
  options: ClassificationOptions = {},
): QuestionCategoryInfo {
  const source = question ?? {};
  const id = typeof source.id === 'string' ? source.id : '';

  const override = id ? options.overrides?.[id] : undefined;
  if (isQuestionCategory(override)) {
    return { category: override, source: 'user', confidence: 'high', reason: '用户人工确认的题型' };
  }

  if (isQuestionCategory(source.questionType)) {
    const storedSource = source.questionTypeSource;
    if (storedSource === 'user') {
      return { category: source.questionType, source: 'user', confidence: 'high', reason: '已保存的人工确认题型' };
    }
    if (storedSource === 'model') {
      return {
        category: source.questionType,
        source: 'model',
        confidence: source.questionTypeConfidence ?? 'medium',
        reason: '识别模型返回的题型分类',
      };
    }
    return {
      category: source.questionType,
      source: 'stored',
      confidence: source.questionTypeConfidence ?? 'medium',
      reason: '本地保存的题型分类',
    };
  }

  const fromText = categoryFromTypeText(source.type);
  if (fromText) {
    const exact = isExactTypeLabel(source.type);
    return {
      category: fromText,
      source: 'type-text',
      confidence: exact ? 'high' : 'medium',
      reason: `按原有题型文字「${inline(source.type)}」判断`,
    };
  }

  const signal = contentSignal(source);
  if (signal) return signal;

  return {
    category: null,
    source: 'unknown',
    confidence: 'low',
    reason: '现有识别数据不足以可靠判断题型，需人工确认',
  };
}

/** 便捷函数：只取分类值（null = 未确定）。 */
export function questionCategoryOf(
  question: Partial<QuestionItem> | null | undefined,
  options: ClassificationOptions = {},
): QuestionCategory | null {
  return classifyQuestion(question, options).category;
}

/* ------------------------------------------------------------------ */
/* 题组（父题 / 小题）分组                                              */
/* ------------------------------------------------------------------ */

export interface QuestionGroup {
  /** 稳定的组标识：优先父题 id，否则组内第一题 id。 */
  id: string;
  /** 组内题目；`groupQuestions` 输出保持 notebook.questions 原始顺序，`planCategorySelection` 会按文档阅读顺序重排副本。 */
  questions: QuestionItem[];
  /** 组内题目在原始数组中的最小下标（诊断用）。 */
  firstIndex: number;
  /** 组在 `groupQuestions` 输出中的下标（源顺序）；`planCategorySelection` 会重排为文档顺序。 */
  index: number;
  page: number | null;
  parentNumber: string | null;
  /** 组级分类；null = 无法确定（需人工确认）。 */
  category: QuestionCategory | null;
  categoryInfo: QuestionCategoryInfo;
  /** 组内小题显式题型不一致。 */
  mixed: boolean;
  /** 是否等待人工确认（category === null）。 */
  uncertain: boolean;
}

function pageKey(value: unknown): number | null {
  const page = Number(value);
  return Number.isFinite(page) && page > 0 ? Math.round(page) : null;
}

function normalizeParentNumber(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, '').trim();
}

function numberText(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' ? value.replace(/\s+/g, '').trim() : '';
}

function hasSubpart(question: Partial<QuestionItem>): boolean {
  return question.subpart !== null && question.subpart !== undefined && String(question.subpart).trim() !== '';
}

class UnionFind {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, index) => index);
  }

  find(index: number): number {
    let current = index;
    while (this.parent[current] !== current) {
      this.parent[current] = this.parent[this.parent[current]];
      current = this.parent[current];
    }
    return current;
  }

  union(left: number, right: number): void {
    const a = this.find(left);
    const b = this.find(right);
    if (a !== b) this.parent[b] = a;
  }
}

/** 同页重复题号通常是数据错误：只有存在小题 / 父题+小题时才合并成组。 */
function shouldMergeSamePage(
  indices: number[],
  members: QuestionItem[],
  parentNumber: string,
): boolean {
  if (indices.length < 2) return false;
  if (members.some((question) => hasSubpart(question))) return true;
  const numbers = new Set(members.map((question) => numberText(question.number)).filter(Boolean));
  if (numbers.size > 1) {
    return members.some((question) => numberText(question.number) === parentNumber);
  }
  return false;
}

/**
 * 把题目按「父题 / 小题」关系分组。分组规则（保守，不猜测）：
 * 1. 有 parentQuestionId 且能在本笔记里找到父题 → 直接链式合并；
 * 2. 有 parentNumber：同页分桶，仅当存在小题或父题+小题时合并；
 *    形如 "4.17" 的结构化父题号允许跨相邻页合并（跨页题）；
 * 3. 其余一律视为单题组。绝不把「同页同号但无小题」的重复题强行合并。
 */
export function groupQuestions(
  questions: readonly QuestionItem[] | null | undefined,
  options: ClassificationOptions = {},
): QuestionGroup[] {
  const list = (Array.isArray(questions) ? questions : []).filter(
    (item): item is QuestionItem => Boolean(item) && typeof item === 'object',
  );
  const size = list.length;
  if (size === 0) return [];

  const uf = new UnionFind(size);
  const indexById = new Map<string, number>();
  list.forEach((question, index) => {
    const id = typeof question.id === 'string' ? question.id : '';
    if (id && !indexById.has(id)) indexById.set(id, index);
  });

  // 1) parentQuestionId 链
  list.forEach((question, index) => {
    const parentId = typeof question.parentQuestionId === 'string' ? question.parentQuestionId : '';
    const target = parentId ? indexById.get(parentId) : undefined;
    if (target !== undefined && target !== index) uf.union(index, target);
  });

  // 2) parentNumber 分桶
  const buckets = new Map<string, number[]>();
  list.forEach((question, index) => {
    const parentNumber = normalizeParentNumber(question.parentNumber);
    if (!parentNumber) return;
    const bucket = buckets.get(parentNumber);
    if (bucket) bucket.push(index);
    else buckets.set(parentNumber, [index]);
  });

  for (const [parentNumber, indices] of buckets) {
    if (indices.length < 2) continue;
    const members = indices.map((index) => list[index]);
    const structured = /\d+[.．]\d+/.test(parentNumber);
    if (structured) {
      const pages = [
        ...new Set(
          indices
            .map((index) => pageKey(list[index].page))
            .filter((page): page is number => page !== null),
        ),
      ].sort((left, right) => left - right);
      const adjacent = pages.length > 1 && pages.every((page, position) => position === 0 || page - pages[position - 1] <= 1);
      if (adjacent && members.some((question) => hasSubpart(question))) {
        for (let position = 1; position < indices.length; position += 1) {
          uf.union(indices[0], indices[position]);
        }
        continue;
      }
    }
    // 非结构化父题号：只在同页内按保守规则合并
    const byPage = new Map<string, number[]>();
    indices.forEach((index) => {
      const page = pageKey(list[index].page);
      const key = page === null ? 'unknown' : String(page);
      const group = byPage.get(key);
      if (group) group.push(index);
      else byPage.set(key, [index]);
    });
    for (const pageIndices of byPage.values()) {
      const pageMembers = pageIndices.map((index) => list[index]);
      if (!shouldMergeSamePage(pageIndices, pageMembers, parentNumber)) continue;
      for (let position = 1; position < pageIndices.length; position += 1) {
        uf.union(pageIndices[0], pageIndices[position]);
      }
    }
  }

  // 3) 汇总分组并按原始顺序输出
  const components = new Map<number, number[]>();
  for (let index = 0; index < size; index += 1) {
    const root = uf.find(index);
    const component = components.get(root);
    if (component) component.push(index);
    else components.set(root, [index]);
  }

  const groups: QuestionGroup[] = [];
  const sortedComponents = [...components.values()].sort((left, right) => left[0] - right[0]);
  sortedComponents.forEach((indices, order) => {
    indices.sort((left, right) => left - right);
    const members = indices.map((index) => list[index]);
    groups.push(resolveGroup(members, indices[0], order, options));
  });
  return groups;
}

/** 由组内题目推导组级分类：父题/小题关系优先，冲突时置为“需人工确认”。 */
function resolveGroup(
  members: QuestionItem[],
  firstIndex: number,
  index: number,
  options: ClassificationOptions,
): QuestionGroup {
  const infos = members.map((question) => classifyQuestion(question, options));
  const defined = infos
    .map((info, position) => ({ info, question: members[position] }))
    .filter((entry): entry is { info: QuestionCategoryInfo & { category: QuestionCategory }; question: QuestionItem } =>
      Boolean(entry.info.category),
    );
  const distinct = new Set(defined.map((entry) => entry.info.category));
  const userDefined = defined.filter((entry) => entry.info.source === 'user');
  const parentNumberRaw = members
    .map((question) => normalizeParentNumber(question.parentNumber))
    .find((value) => value.length > 0) ?? null;
  const page = members.map((question) => pageKey(question.page)).find((value) => value !== null) ?? null;

  // 父题 / 题组主干：无小题，或题号与父题号相同
  const parentNumber = parentNumberRaw ?? '';
  const stem = members.find(
    (question) =>
      !hasSubpart(question) &&
      (!parentNumber || numberText(question.number) === parentNumber || members.length === 1),
  );
  const stemInfo = stem ? infos[members.indexOf(stem)] : undefined;

  let category: QuestionCategory | null = null;
  let source: CategorySource = 'unknown';
  let confidence: Confidence = 'low';
  let reason = '现有识别数据不足以可靠判断题型，需人工确认';
  let mixed = distinct.size > 1;

  if (userDefined.length > 0) {
    category = userDefined[0].info.category;
    source = 'user';
    confidence = 'high';
    reason = userDefined.length > 1 && new Set(userDefined.map((entry) => entry.info.category)).size > 1
      ? '用户对同一题组内小题给出了不同题型，已按第一项确认'
      : '用户人工确认的题型';
    mixed = new Set(userDefined.map((entry) => entry.info.category)).size > 1 || distinct.size > 1;
  } else if (stemInfo && stemInfo.category) {
    category = stemInfo.category;
    source = stemInfo.source;
    confidence = weakestConfidence([stemInfo.confidence, ...defined.map((entry) => entry.info.confidence)]);
    reason = members.length > 1 ? `按父题题型判断（${stemInfo.reason}）` : stemInfo.reason;
  } else if (distinct.size === 1 && defined.length > 0) {
    category = defined[0].info.category;
    source = defined[0].info.source;
    confidence = weakestConfidence(defined.map((entry) => entry.info.confidence));
    reason = members.length > 1 ? `题组内小题题型一致（${defined[0].info.reason}）` : defined[0].info.reason;
  } else if (distinct.size > 1) {
    category = null;
    source = 'unknown';
    confidence = 'low';
    reason = '同一题组内小题题型不一致，无法在不拆散题组的前提下分类，需人工确认';
  }

  const id =
    (stem && typeof stem.id === 'string' && stem.id) ||
    (typeof members[0]?.id === 'string' && members[0].id) ||
    `group-${index}`;

  return {
    id,
    questions: members,
    firstIndex,
    index,
    page,
    parentNumber: parentNumberRaw,
    category,
    categoryInfo: { category, source, confidence, reason },
    mixed,
    uncertain: category === null,
  };
}

/* ------------------------------------------------------------------ */
/* 分类选择计划（界面与导出共用）                                       */
/* ------------------------------------------------------------------ */

export interface CategorySelectionPlan {
  /** 全部题组（含未确定的）。 */
  groups: QuestionGroup[];
  /** 被选中的题型（去重、按统一顺序）。 */
  requestedCategories: QuestionCategory[];
  /** 实际命中的题组（按文档顺序：页码 → 题号；题组不拆散）。 */
  selectedGroups: QuestionGroup[];
  /** 命中的题组内全部题目（按原页码 → 题号 → 子题号顺序；跨页题组整体归位）。 */
  selectedQuestions: QuestionItem[];
  /** 每个题型的题目数（按题组归类；未确定的题不计入）。 */
  counts: Record<QuestionCategory, number>;
  /** 命中的每个题型的题目数。 */
  selectedCounts: Record<QuestionCategory, number>;
  /** 题型无法确定的题组（不会被静默丢弃，界面需提示/人工确认）。 */
  uncertainGroups: QuestionGroup[];
  /** 题型无法确定的题目数。 */
  uncertainCount: number;
  /** 选择了但没有任何匹配题目的题型（不得生成空白章节）。 */
  emptyCategories: QuestionCategory[];
}

function emptyCounts(): Record<QuestionCategory, number> {
  return { choice: 0, fill: 0, calc: 0, solution: 0 };
}

/* ------------------------------------------------------------------ */
/* 文档阅读顺序（v1.7.2：按原页码 → 题号 → 子题号稳定排序）              */
/* ------------------------------------------------------------------ */

/** 自然排序：把 "2" < "10"、"1.9" < "1.17"、"2 (1)" < "2 (2)" 按数字语义比较。 */
export function naturalCompare(left: unknown, right: unknown): number {
  const a = String(left ?? '').trim();
  const b = String(right ?? '').trim();
  if (a === b) return 0;
  const aParts = a.match(/\d+|\D+/g) ?? [];
  const bParts = b.match(/\d+|\D+/g) ?? [];
  const length = Math.max(aParts.length, bParts.length);
  for (let index = 0; index < length; index += 1) {
    const x = aParts[index] ?? '';
    const y = bParts[index] ?? '';
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff < 0 ? -1 : 1;
      continue;
    }
    return x < y ? -1 : 1;
  }
  return 0;
}

interface ReadingOrderKey {
  page: number;
  main: string;
  subpart: string;
  number: string;
  sourceIndex: number;
}

function readingOrderKey(question: QuestionItem, sourceIndex: number): ReadingOrderKey {
  const page = pageKey(question.page);
  return {
    page: page === null ? Number.POSITIVE_INFINITY : page,
    // 主号：优先 parentNumber（大题号），否则题号本身
    main: normalizeParentNumber(question.parentNumber) || numberText(question.number),
    // 无小题的主干题排在小题之前；有小题时按子题号自然排序
    subpart: hasSubpart(question) ? String(question.subpart).trim() : '',
    number: numberText(question.number),
    sourceIndex,
  };
}

function compareReadingOrder(left: ReadingOrderKey, right: ReadingOrderKey): number {
  if (left.page !== right.page) return left.page < right.page ? -1 : 1;
  const main = naturalCompare(left.main, right.main);
  if (main !== 0) return main;
  if (left.subpart !== right.subpart) {
    // 空 subpart（主干题）排在任意子题之前；子题之间按自然序
    if (!left.subpart) return -1;
    if (!right.subpart) return 1;
    const subpart = naturalCompare(left.subpart, right.subpart);
    if (subpart !== 0) return subpart;
  }
  const number = naturalCompare(left.number, right.number);
  if (number !== 0) return number;
  return left.sourceIndex - right.sourceIndex;
}

/**
 * 把 `groupQuestions` 的源顺序题组重排为「文档阅读顺序」：
 * - 组内：页码 → 题号（含子题号自然序）→ 源下标；
 * - 组间：按组内阅读顺序最靠前的题目（anchor）排序；
 * - 题组整体不拆散；跨页题组按 anchor 页/号整体归位（可能局部出现后一页题目提前，属题组完整性优先）。
 * 返回新对象，不修改原始题目数组；`firstIndex` 仍为组内最小源下标，`index` 重排为文档顺序。
 */
function orderGroupsForDocument(
  groups: QuestionGroup[],
  questions: readonly QuestionItem[],
): QuestionGroup[] {
  const sourceIndexByQuestion = new Map<QuestionItem, number>();
  questions.forEach((question, index) => {
    if (question && typeof question === 'object') sourceIndexByQuestion.set(question, index);
  });
  const fallbackIndex = (question: QuestionItem, optionIndex: number): number =>
    sourceIndexByQuestion.get(question) ?? optionIndex;

  const ordered = groups.map((group) => {
    const members = group.questions
      .map((question, optionIndex) => ({ question, sourceIndex: fallbackIndex(question, optionIndex) }))
      .sort((left, right) =>
        compareReadingOrder(
          readingOrderKey(left.question, left.sourceIndex),
          readingOrderKey(right.question, right.sourceIndex),
        ),
      );
    return {
      group,
      members: members.map((entry) => entry.question),
      anchor: readingOrderKey(members[0].question, members[0].sourceIndex),
    };
  });

  ordered.sort((left, right) => compareReadingOrder(left.anchor, right.anchor));
  return ordered.map((entry, index) => ({
    ...entry.group,
    questions: entry.members,
    index,
  }));
}

/**
 * 计算一次分类选择：哪些题组进入文档、各题型多少题、哪些需要人工确认。
 * 分类报告与试卷模式必须共用本函数，保证两处结果一致。
 */
export function planCategorySelection(
  questions: readonly QuestionItem[] | null | undefined,
  categories: unknown,
  options: ClassificationOptions = {},
): CategorySelectionPlan {
  const list = (Array.isArray(questions) ? questions : []).filter(
    (item): item is QuestionItem => Boolean(item) && typeof item === 'object',
  );
  // v1.7.2：按原页码 → 题号 → 子题号稳定排序（题组整体不拆散）；`groupQuestions` 本身仍输出源顺序。
  const groups = orderGroupsForDocument(groupQuestions(list, options), list);
  const requestedCategories = normalizeCategoryList(categories);
  const counts = emptyCounts();
  const selectedCounts = emptyCounts();
  for (const group of groups) {
    if (!group.category) continue;
    counts[group.category] += group.questions.length;
  }
  const selectedGroups = requestedCategories.length
    ? groups.filter(
        (group) => group.category !== null && requestedCategories.includes(group.category),
      )
    : [];
  for (const group of selectedGroups) {
    if (group.category) selectedCounts[group.category] += group.questions.length;
  }
  const selectedQuestions = selectedGroups.flatMap((group) => group.questions);
  const uncertainGroups = groups.filter((group) => group.uncertain);
  const emptyCategories = requestedCategories.filter((category) => selectedCounts[category] === 0);
  return {
    groups,
    requestedCategories,
    selectedGroups,
    selectedQuestions,
    counts,
    selectedCounts,
    uncertainGroups,
    uncertainCount: uncertainGroups.reduce((total, group) => total + group.questions.length, 0),
    emptyCategories,
  };
}

/** 统计每个题型的题目数（含未确定题数），供界面显示与测试断言。 */
export function countQuestionsByCategory(
  questions: readonly QuestionItem[] | null | undefined,
  options: ClassificationOptions = {},
): { counts: Record<QuestionCategory, number>; uncertain: number; total: number } {
  const plan = planCategorySelection(questions, QUESTION_CATEGORIES, options);
  return { counts: plan.counts, uncertain: plan.uncertainCount, total: plan.selectedQuestions.length };
}

/**
 * 把界面人工确认的题型写回题目对象（增量字段，不改原 `type` 文字、不改 id / 页码）。
 * 返回实际修改的题目数；调用方负责保存 notebook.json。
 */
export function applyCategoryOverrides(
  questions: QuestionItem[] | null | undefined,
  overrides: Record<string, QuestionCategory> | null | undefined,
  at: number = Date.now(),
): number {
  if (!Array.isArray(questions) || !overrides) return 0;
  const byId = new Map<string, QuestionItem>();
  for (const question of questions) {
    if (question && typeof question.id === 'string' && question.id) byId.set(question.id, question);
  }
  let changed = 0;
  for (const [questionId, category] of Object.entries(overrides)) {
    if (!isQuestionCategory(category)) continue;
    const question = byId.get(questionId);
    if (!question) continue;
    if (question.questionType === category && question.questionTypeSource === 'user') continue;
    question.questionType = category;
    question.questionTypeSource = 'user';
    question.questionTypeConfidence = 'high';
    question.questionTypeUpdatedAt = at;
    changed += 1;
  }
  return changed;
}

/** 选中题型的可读文案，例如「选择题 · 计算题 · 解答题」。 */
export function describeCategories(categories: unknown): string {
  const list = normalizeCategoryList(categories);
  if (list.length === 0) return '';
  if (list.length === QUESTION_CATEGORIES.length) return '全部题型';
  return list.map((category) => QUESTION_CATEGORY_LABEL[category]).join(' · ');
}

/** 三份文档共用的题目唯一识别码说明（保持与 shared/question-code.ts 同一生成规则）。 */
export const QUESTION_CODE_SCOPE_NOTE =
  '唯一识别码由题目 id 稳定派生，递进报告 / 分类报告 / 练习试卷完全一致，不随排序或分类变化';
