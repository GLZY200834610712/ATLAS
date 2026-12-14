import { randomUUID } from 'node:crypto';
import { LIMITS } from '../../shared/limits';
import { wrapBareMath } from '../../shared/math';
import { mainNumberOf, normalizeSubpartLabel } from '../../shared/question-number';
import { categoryFromTypeText, classifyQuestion, normalizeCategory } from '../../shared/question-type';
import { normalizeScopeMarks, type ScopeMark } from './annotation-scope';
import type {
  Confidence,
  HighlightItem,
  MindMapNode,
  NoteItem,
  NoteItemType,
  NoteSection,
  Notebook,
  QuestionCategory,
  QuestionItem,
  QuestionStep,
  FormulaItem,
  KnowledgePoint,
} from '../../shared/types';

export interface NormalizeContext {
  notebook: Notebook;
  sourceImageId: string;
  suggestedPage: number | null;
}

export interface NormalizedAnalysis {
  page: number | null;
  questionFilter: 'marked_only' | 'all';
  markedLabels: string[];
  /** v1.4：主识别返回的 180° 方向判定（'upside_down' 时 Track F 会旋转标准图并同步 bbox）。 */
  imageOrientation: 'upright' | 'upside_down';
  /** v1.4：视觉标记（bbox 已归一化；无标记时为空数组）。 */
  marks: ScopeMark[];
  sections: NoteSection[];
  questions: QuestionItem[];
  highlights: HighlightItem[];
  summary: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = any;

function str(value: unknown, max = 4000): string {
  if (typeof value === 'string') return value.trim().slice(0, max);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function pageOf(value: unknown): number | null {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const page = Math.round(number);
  if (page <= 0 || page > 5000) return null;
  return page;
}

function bboxOf(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length < 4) return null;
  const nums = value.slice(0, 4).map((item) => Number(item));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  let [x, y, w, h] = nums;
  // 兼容百分数写法与 [x1,y1,x2,y2] 写法
  if (Math.max(x, y, w, h) > 1.5) {
    x /= 100;
    y /= 100;
    w /= 100;
    h /= 100;
  }
  if (w <= 0 || h <= 0) return null;
  x = Math.max(0, Math.min(0.99, x));
  y = Math.max(0, Math.min(0.99, y));
  w = Math.max(0.01, Math.min(1 - x, w));
  h = Math.max(0.01, Math.min(1 - y, h));
  return [Number(x.toFixed(4)), Number(y.toFixed(4)), Number(w.toFixed(4)), Number(h.toFixed(4))];
}

function confidenceOf(value: unknown): Confidence {
  return value === 'high' || value === 'low' ? value : 'medium';
}

/** v1.4：主识别返回的 180° 方向判定。只有明确 upside_down 才旋转。 */
function orientationFlagOf(value: unknown): 'upright' | 'upside_down' {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!text) return 'upright';
  if (
    text === 'upside_down' ||
    text === 'upside-down' ||
    text === 'upsidedown' ||
    text === 'down' ||
    text === '180' ||
    text.includes('upside')
  ) {
    return 'upside_down';
  }
  return 'upright';
}

function itemType(value: unknown): NoteItemType {
  return value === 'bullet' || value === 'formula' || value === 'callout' ? value : 'text';
}

function normalizeItems(raw: unknown): NoteItem[] {
  if (!Array.isArray(raw)) return [];
  const items: NoteItem[] = [];
  for (const entry of raw.slice(0, 60)) {
    if (typeof entry === 'string') {
      if (entry.trim()) items.push({ id: randomUUID(), type: 'text', content: entry.trim().slice(0, 4000) });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const type = itemType(entry.type);
    const content = str(entry.content ?? entry.text, 4000);
    const latex = str(entry.latex, 1200);
    const plain = str(entry.plain, 1200);
    if (!content && !latex && !plain) continue;
    items.push({
      id: randomUUID(),
      type,
      content: content || latex || plain,
      ...(latex ? { latex } : {}),
      ...(plain ? { plain } : {}),
    });
  }
  return items;
}

function normalizeSteps(raw: unknown): QuestionStep[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 12)
    .map((step) => {
      if (typeof step === 'string') {
        return { id: randomUUID(), title: '', explanation: step.trim().slice(0, 3000) };
      }
      if (!step || typeof step !== 'object') return null;
      const title =
        str(step.title ?? step.name ?? step['标题'], 160) ||
        (Number(step.step) > 0 ? `第 ${Number(step.step)} 步` : '步骤');
      const explanation = str(
        step.explanation ?? step.detail ?? step.content ?? step['说明'] ?? step['解析'],
        3000,
      );
      if (!title && !explanation) return null;
      return { id: randomUUID(), title: title || '步骤', explanation };
    })
    .filter((step): step is QuestionStep => Boolean(step));
}

function normalizeKnowledge(raw: unknown): KnowledgePoint[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 6)
    .map((point) => {
      if (typeof point === 'string') {
        return { id: randomUUID(), name: point.trim().slice(0, 200), explanation: '' };
      }
      if (!point || typeof point !== 'object') return null;
      const name = str(point.name ?? point.title ?? point.point, 200);
      const explanation = str(point.explanation ?? point.content ?? point.description, 1600);
      const formula = str(point.formula ?? point.formula_plain, 500);
      if (!name && !explanation) return null;
      return { id: randomUUID(), name: name || '知识点', explanation, ...(formula ? { formula } : {}) };
    })
    .filter((point): point is KnowledgePoint => Boolean(point));
}

function normalizeFormulas(raw: unknown): FormulaItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 6)
    .map((formula) => {
      if (typeof formula === 'string') {
        return { id: randomUUID(), name: '公式', latex: '', plain: formula.trim().slice(0, 800), usage: '' };
      }
      if (!formula || typeof formula !== 'object') return null;
      const name = str(formula.name ?? formula.title, 200);
      const latex = str(formula.latex ?? formula.expression, 1200);
      const plain = str(formula.plain ?? formula.text, 800);
      const usage = str(formula.usage ?? formula.explanation, 1600);
      if (!latex && !plain && !name) return null;
      return {
        id: randomUUID(),
        name: name || '公式',
        latex: latex || '',
        plain: plain || latex || '',
        usage,
      };
    })
    .filter((formula): formula is FormulaItem => Boolean(formula));
}

/** 兼容模型偶尔使用中文键名的解题响应（如「题号」「题目」「选项」）。 */
function optionsOf(entry: Record<string, unknown>): string[] {
  const raw = entry.options ?? entry.choices ?? entry['选项'];
  if (Array.isArray(raw)) {
    return raw.map((option) => str(option, 1000)).filter(Boolean).slice(0, 12);
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>)
      .map(([label, value]) => {
        const text = str(value, 1000);
        return text ? `${label.toUpperCase()}. ${text}` : '';
      })
      .filter(Boolean)
      .slice(0, 12);
  }
  return [];
}

/**
 * v1.7：模型没给统一题型分类时，用既有 type 文字做规则兜底。
 * 精确标签（选择题 / 填空题 / 证明题 …）给 high；包含式匹配（如「解答题（附加）」）给 medium。
 * 置信度直接取共享分类器 `classifyQuestion` 的同一判断，避免在本地另维护一套规则。
 */
function ruleCategoryFromType(
  typeText: unknown,
): { category: QuestionCategory; confidence: Confidence } | null {
  const text = typeof typeText === 'string' ? typeText : '';
  const category = categoryFromTypeText(text);
  if (!category) return null;
  const info = classifyQuestion({ type: text });
  return { category, confidence: info.confidence };
}

/**
 * v1.7：解析一道题的统一题型分类增量字段。
 *
 * 兼容模型可能使用的键名：`question_type` / `questionType` / `「题型分类」` / `category`。
 * - 模型给出可识别分类 → `questionTypeSource = 'model'`，置信度取模型值，缺省 medium；
 * - 模型未给（或值无法识别）但既有 `type` 文字可判定 → `questionTypeSource = 'rule'`；
 * - 仍无法判断 → 不写任何字段（不猜测，交给界面人工确认）。
 * 旧数据/旧模型输出没有这些键时不会产生任何新字段，保持 1.6.3 行为不变。
 */
function questionCategoryFields(
  entry: Record<string, unknown>,
  typeText: string,
): Partial<Pick<QuestionItem, 'questionType' | 'questionTypeSource' | 'questionTypeConfidence'>> {
  const modelCategory = normalizeCategory(
    entry.question_type ?? entry.questionType ?? entry['题型分类'] ?? entry.category,
  );
  if (modelCategory) {
    return {
      questionType: modelCategory,
      questionTypeSource: 'model',
      // 模型未给分类置信度（或给了非法值）时回退 medium。
      questionTypeConfidence: confidenceOf(
        entry.question_type_confidence ??
          entry.questionTypeConfidence ??
          entry.category_confidence ??
          entry.categoryConfidence,
      ),
    };
  }
  const rule = ruleCategoryFromType(typeText);
  if (!rule) return {};
  return {
    questionType: rule.category,
    questionTypeSource: 'rule',
    questionTypeConfidence: rule.confidence,
  };
}

function normalizeQuestions(raw: unknown, context: NormalizeContext): QuestionItem[] {
  if (!Array.isArray(raw)) return [];
  const questions: QuestionItem[] = [];
  // 缺答案提示只属于英语听力：数学/阅读题即使模型返回 answer_missing，也不能显示“听力音频不在图片中”。
  const listening =
    context.notebook.kind === 'english' &&
    /听力|listening/i.test(`${context.notebook.name ?? ''} ${context.notebook.analysisNote ?? ''}`);
  for (const entry of raw.slice(0, LIMITS.questionsPerPage)) {
    if (!entry || typeof entry !== 'object') continue;
    const original = str(
      entry.original ?? entry.stem ?? entry.question ?? entry['题目'] ?? entry['题干'],
      6000,
    );
    if (!original) continue;
    const rawNumber = str(entry.number ?? entry.index ?? entry['题号'], 40);
    // v1.5：题号被遮挡/缺失时如实标记（number 仍保留兜底序号，避免破坏旧字段）。
    const numberMissing = !rawNumber || entry.number_missing === true || entry.numberMissing === true;
    const options = optionsOf(entry);
    const page = pageOf(entry.page ?? entry['页码']) ?? context.suggestedPage;
    // v1.4：层级与标记字段（旧模型没有这些字段时为 null，不影响 1.3.0 行为）。
    const parentNumberRaw = str(entry.parent_number ?? entry.parentNumber, 40);
    const parentNumber = parentNumberRaw ? (mainNumberOf(parentNumberRaw) ?? parentNumberRaw) : null;
    const subpartRaw =
      entry.subpart ?? entry.sub_part ?? entry.subPart ?? entry.subpart_label ?? null;
    const subpart =
      subpartRaw == null || String(subpartRaw).trim() === ''
        ? null
        : (normalizeSubpartLabel(subpartRaw) ?? str(subpartRaw, 20) ?? null);
    const markBBox = bboxOf(entry.mark_bbox ?? entry.markBBox);
    const markTypeValue = str(entry.mark_type ?? entry.markType, 30) || 'none';
    const selectedByMark =
      entry.selected === true ||
      [
        'circle',
        'ellipse',
        'irregular_circle',
        'highlighter',
        'underline',
        'wavy_underline',
        'double_underline',
        'strikethrough',
        'box',
        'bracket',
        'check',
        'cross',
        'star',
        'arrow',
        'marked',
        'scribble',
      ].includes(markTypeValue.toLowerCase());
    // 初始选择状态：只表达“模型看起来选中/未选中”，真正执行以 ScopeManifest 为准。
    const initialSelection = selectedByMark
      ? 'SELECTED'
      : entry.selected === false
        ? 'NOT_SELECTED'
        : null;
    const typeText = str(entry.type ?? entry.kind ?? entry['题型'], 80) || '题目';
    const categoryFields = questionCategoryFields(entry, typeText);
    questions.push({
      id: randomUUID(),
      number: rawNumber || String(questions.length + 1),
      parentNumber,
      subpart,
      ...(numberMissing ? { numberMissing: true } : {}),
      markBBox,
      page,
      type: typeText,
      ...categoryFields,
      original,
      options,
      answer: str(entry.answer ?? entry.content ?? entry['答案'], 3000),
      steps: normalizeSteps(
        entry.steps ?? entry.solution_steps ?? entry.solution ?? entry['步骤'],
      ),
      knowledgePoints: normalizeKnowledge(
        entry.knowledge_points ?? entry.knowledgePoints ?? entry.points ?? entry['知识点'],
      ),
      formulas: normalizeFormulas(entry.formulas ?? entry.formula ?? entry['公式']),
      source: str(entry.source ?? entry.answer_source ?? entry.evidence ?? entry['出处'], 2000),
      sourceQuote: str(entry.source_quote ?? entry.sourceQuote ?? entry.quote, 2000),
      sourceBbox: bboxOf(entry.source_bbox ?? entry.sourceBbox),
      analysis: str(entry.analysis ?? entry.explanation ?? entry['解析'], 3000),
      image: null,
      sourceImageId: context.sourceImageId,
      bbox: bboxOf(entry.bbox),
      confidence: confidenceOf(entry.confidence),
      selectedByMark,
      markType: markTypeValue,
      selectionEvidence: str(entry.selection_evidence ?? entry.selectionEvidence, 500),
      ...(initialSelection
        ? {
            selection: initialSelection as QuestionItem['selection'],
            selectionReason: selectedByMark ? 'model-selected' : 'model-not-selected',
            independentMark: selectedByMark || Boolean(markBBox),
          }
        : {}),
      answerMissing:
        listening && (entry.answer_missing === true || entry.answerMissing === true),
      section: str(entry.section ?? entry.task, 120),
      subjectKind: context.notebook.kind,
      createdAt: Date.now(),
    });
  }
  // 理科题目：把模型偶尔输出的「打字公式」（x²、√x、1/x、lim(x→∞)…）
  // 在入库时统一包成 $...$，导出 Word / 应用内都能渲染成原生公式。
  // 只改题目字段，notes / sections 保持原有 Unicode 写法。
  if (context.notebook.kind === 'stem') {
    for (const question of questions) {
      question.original = wrapBareMath(question.original);
      question.answer = wrapBareMath(question.answer);
      question.source = wrapBareMath(question.source);
      question.analysis = wrapBareMath(question.analysis);
      question.options = question.options.map((option) => wrapBareMath(option));
      for (const step of question.steps) step.explanation = wrapBareMath(step.explanation);
      for (const point of question.knowledgePoints) point.explanation = wrapBareMath(point.explanation);
    }
  }
  return questions;
}

function normalizeHighlights(raw: unknown, context: NormalizeContext): HighlightItem[] {
  if (!Array.isArray(raw)) return [];
  const highlights: HighlightItem[] = [];
  for (const entry of raw.slice(0, LIMITS.highlightsPerPage)) {
    if (!entry || typeof entry !== 'object') continue;
    const text = str(entry.text ?? entry.content ?? entry.quote, 3000);
    if (!text) continue;
    highlights.push({
      id: randomUUID(),
      text,
      note: str(entry.note ?? entry.annotation, 1000),
      page: pageOf(entry.page) ?? context.suggestedPage,
      book: str(entry.book ?? entry.book_name, 200) || context.notebook.bookName || null,
      image: null,
      sourceImageId: context.sourceImageId,
      bbox: bboxOf(entry.bbox),
      createdAt: Date.now(),
    });
  }
  return highlights;
}

export function normalizeAnalysis(raw: Raw, context: NormalizeContext): NormalizedAnalysis {
  const detectedPage = pageOf(raw?.page_number);
  const page = detectedPage ?? context.suggestedPage;
  const sections: NoteSection[] = [];
  if (Array.isArray(raw?.notes)) {
    for (const entry of raw.notes.slice(0, LIMITS.sectionsPerPage)) {
      if (!entry || typeof entry !== 'object') continue;
      const items = normalizeItems(entry.items ?? entry.points ?? entry.content);
      const heading = str(entry.heading ?? entry.title, 200);
      if (!items.length && !heading) continue;
      sections.push({
        id: randomUUID(),
        heading: heading || '本页笔记',
        level: Math.min(3, Math.max(1, Number(entry.level) || 1)),
        items,
        sourceImageId: context.sourceImageId,
        page,
      });
    }
  }
  return {
    page,
    questionFilter: raw?.question_filter === 'marked_only' ? 'marked_only' : 'all',
    markedLabels: Array.isArray(raw?.marked_labels)
      ? raw.marked_labels.map((label: unknown) => str(label, 40)).filter(Boolean).slice(0, 60)
      : [],
    imageOrientation: orientationFlagOf(raw?.image_orientation ?? raw?.imageOrientation),
    // v1.4：视觉标记（含 target 题号/小题号/coverage，bbox 已归一化）。
    // 旧模型没有 marks 字段时为空数组，Track F 会退回 marked_labels / selected 证据。
    marks: normalizeScopeMarks(raw?.marks),
    sections,
    questions: normalizeQuestions(raw?.questions, context),
    highlights: normalizeHighlights(raw?.highlights, context),
    summary: str(raw?.summary, 600),
  };
}

function normalizeNode(raw: Raw, depth: number, budget: { count: number }): MindMapNode | null {
  if (!raw || typeof raw !== 'object' || depth > 4 || budget.count > 60) return null;
  const title = str(raw.title ?? raw.name ?? raw.label, 60);
  if (!title) return null;
  budget.count += 1;
  const detail = str(raw.detail ?? raw.description ?? raw.note, 300);
  const children: MindMapNode[] = [];
  if (Array.isArray(raw.children) && depth < 4) {
    for (const child of raw.children.slice(0, 10)) {
      const node = normalizeNode(child, depth + 1, budget);
      if (node) children.push(node);
    }
  }
  return {
    id: randomUUID(),
    title,
    ...(detail ? { detail } : {}),
    children,
  };
}

export function normalizeMindmap(raw: Raw, fallbackTitle: string): MindMapNode | null {
  const root = normalizeNode(raw, 0, { count: 0 });
  if (!root) return null;
  if (root.title.length > 40) root.title = root.title.slice(0, 40);
  if (root.children.length === 0 && fallbackTitle) root.title = root.title || fallbackTitle;
  return root;
}

/** 从模型返回的文本里提取 JSON，兼容 ```json 代码块与前后废话。 */
export function extractJson(text: string): unknown {
  let value = text.trim();
  const fence = value.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) value = fence[1].trim();
  const attempt = (source: string): unknown => {
    try {
      return JSON.parse(source);
    } catch {
      return JSON.parse(repairJsonEscapes(source));
    }
  };
  try {
    return attempt(value);
  } catch {
    /* 继续尝试截取 */
  }
  const firstObject = value.indexOf('{');
  const firstArray = value.indexOf('[');
  const start = firstObject === -1 ? firstArray : firstArray === -1 ? firstObject : Math.min(firstObject, firstArray);
  if (start === -1) throw new Error('模型没有返回 JSON');
  const lastObject = value.lastIndexOf('}');
  const lastArray = value.lastIndexOf(']');
  const end = Math.max(lastObject, lastArray);
  if (end <= start) throw new Error('模型返回的 JSON 不完整');
  const sliced = value.slice(start, end + 1);
  try {
    return attempt(sliced);
  } catch (error) {
    throw new Error(`模型返回的 JSON 无法解析：${String(error).slice(0, 160)}`);
  }
}

/**
 * 模型经常在字符串里输出未转义的 LaTeX 命令（如 \(、\lim、\_）。
 * 把“非法 JSON 转义”的反斜杠补成两个，避免整个页面识别因一个字符失败。
 */
function repairJsonEscapes(source: string): string {
  let output = '';
  let inString = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '"') {
      inString = !inString;
      output += char;
      continue;
    }
    if (char !== '\\' || !inString) {
      output += char;
      continue;
    }
    const next = source[index + 1];
    if (!next) {
      output += '\\\\';
      continue;
    }
    if ('"\\/bfnrt'.includes(next)) {
      output += char + next;
      index += 1;
      continue;
    }
    if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(source.slice(index + 2, index + 6))) {
      output += source.slice(index, index + 6);
      index += 5;
      continue;
    }
    output += '\\\\';
  }
  return output;
}
