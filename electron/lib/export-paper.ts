/**
 * ATLAS · 自主练习试卷 Word 导出（v1.7 独立文档模式）
 *
 * 与学习报告（export-word.ts）完全独立排版：
 * 封面（PRACTICE PAPER / 自主练习试卷 / DOC PAGES / QUESTIONS / CATEGORIES / 無限進步）
 * → 正文按题型分章节（每章另起一页）→ 每题：文档题号、来源页码、原始题号、唯一识别码、
 * 原图（缺失回退整页图）、题干文字（公式 OMML）、选项、按题型/长度自适应的答题区。
 *
 * **答案隔离（硬规则）**：本模块是「白名单构造器」，不是排除法。
 * 试卷渲染层只允许访问题目白名单字段：
 *   id, number, page, parentNumber, subpart, original, options, image, sourceImageId, bbox,
 *   questionType, type
 * 禁止访问 answer / steps / analysis / source / sourceQuote / knowledgePoints / formulas /
 * trace.screenshot.manual 等任何答案侧字段——这些字段在 `toExamQuestion()` 构造后即不存在。
 * 另外用纯函数 `sanitizeExamText()` 清洗 OCR 混入题干/选项的答案块。
 *
 * 本模块只依赖 Node 内置模块、docx 与 `electron/lib/export-word.ts` 导出的排版组件，
 * 不调用 Electron API，因此可以在纯 Node 测试中直接生成文档。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  BorderStyle,
  Document,
  Header,
  HeadingLevel,
  LineRuleType,
  PageBreak,
  Packer,
  Paragraph,
  SectionType,
  Table,
  TableBorders,
  TableCell,
  TableRow,
  Tab,
  TabStopType,
  TextRun,
  WidthType,
  convertInchesToTwip,
} from 'docx';
import type { ISectionOptions } from 'docx';
import { estimatePageNumbersWith } from 'docx/layout';
import { subjectMeta } from '../../shared/subjects';
import { questionCode } from '../../shared/question-code';
import {
  QUESTION_CATEGORY_EN,
  QUESTION_CATEGORY_LABEL,
  normalizeCategoryList,
  planCategorySelection,
  type QuestionGroup,
} from '../../shared/question-type';
import type {
  BBox,
  ExportResult,
  Notebook,
  QuestionCategory,
  QuestionItem,
  SourceImage,
} from '../../shared/types';
import {
  createDiagnosticsCollector,
  summarizeMathDiagnostics,
  type MathOwner,
} from './math-render';
import { verifyDocxMath, type MathExpectation } from './docx-verify';
import {
  BRAND_BLUE,
  CONTENT_WIDTH,
  FONT_BODY_RUN,
  FONT_COVER_RUN,
  GRAY,
  HAIRLINE,
  INK,
  INK_SOFT,
  NAVY,
  TERTIARY,
  accentTextColor,
  bodyParagraphs,
  brandMarkPng,
  buildCoverFooter,
  buildFooter,
  coverMetaTable,
  coverTopTable,
  documentStyles,
  findSourceImageRelPath,
  formatDate,
  hairlineParagraph,
  imageParagraph,
  inlineText,
  loadFirstImage,
  logMathDiagnostics,
  pageEstimationFonts,
  pageNumber,
  pageOptions,
  sanitizeFileName,
  uniqueOutputPath,
  type RenderContext,
} from './export-word';

/* ------------------------------------------------------------------ */
/* 试卷版式常量                                                         */
/* ------------------------------------------------------------------ */

/** 试卷原图：等比缩放，宽度不超过版心，最大约 500 × 620 px（不得裁切）。 */
const EXAM_IMAGE_MAX_WIDTH = 500;
const EXAM_IMAGE_MAX_HEIGHT = 620;

/**
 * 答题区书写线：浅灰点状底线，行距 420 twips（21pt，精确行高保证可书写）。
 *
 * 注意（v1.7 视觉验收修复）：Word 会把「相邻且边框设置完全相同」的段落合并成同一个边框块，
 * 导致连续书写行只剩首尾两条线可见（LibreOffice 与 Word 都会合并）。
 * 因此相邻书写行交替使用两个肉眼难以区分的浅灰（CFD6DE / D0D7DF），
 * 使每行都独立绘制；线宽 size=6（0.75pt）保证打印/PDF 可见。
 */
const WRITING_LINE_COLORS = ['CFD6DE', 'D0D7DF'] as const;
const WRITING_LINE_SIZE = 6;
const WRITING_LINE_SPACING = 420;

/* ------------------------------------------------------------------ */
/* 白名单构造器                                                         */
/* ------------------------------------------------------------------ */

/** 试卷唯一允许访问的题目字段（契约 §2.3 硬规则）。 */
export const EXAM_QUESTION_FIELDS = [
  'id',
  'number',
  'page',
  // v1.7.2：父题关联（非答案侧字段）——让仅用 parentQuestionId 关联的题目在试卷里也能成组（K6）。
  'parentQuestionId',
  'parentNumber',
  'subpart',
  'original',
  'options',
  'image',
  'sourceImageId',
  'bbox',
  'questionType',
  // v1.7.1：人工确认来源（user/model/rule）——分类优先级需要；不属于答案侧字段。
  'questionTypeSource',
  'type',
] as const;

export type ExamQuestionField = (typeof EXAM_QUESTION_FIELDS)[number];

/** 试卷题目：只含白名单字段，答案侧字段在构造后不再存在。 */
export interface ExamQuestion {
  id: string;
  number: string;
  page: number | null;
  parentQuestionId?: string | null;
  parentNumber: string | null;
  subpart: string | null;
  original: string;
  options: string[];
  image: string | null;
  sourceImageId: string | null;
  bbox: BBox | null;
  questionType?: QuestionCategory;
  questionTypeSource?: 'user' | 'model' | 'rule';
  type: string;
}

function isQuestionCategoryValue(value: unknown): value is QuestionCategory {
  return value === 'choice' || value === 'fill' || value === 'calc' || value === 'solution';
}

function isQuestionTypeSourceValue(value: unknown): value is 'user' | 'model' | 'rule' {
  return value === 'user' || value === 'model' || value === 'rule';
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/**
 * 白名单构造器：从完整题目对象中**只读取**白名单字段，构造试卷题目。
 * 这是答案隔离的第一道闸门——返回值里没有 answer / steps / analysis / source 等字段。
 */
export function toExamQuestion(question: QuestionItem | null | undefined): ExamQuestion {
  const source = (question ?? {}) as Partial<QuestionItem>;
  const category = isQuestionCategoryValue(source.questionType) ? source.questionType : null;
  const categorySource = isQuestionTypeSourceValue(source.questionTypeSource)
    ? source.questionTypeSource
    : null;
  const bbox = Array.isArray(source.bbox) && source.bbox.length >= 4
    ? ([Number(source.bbox[0]), Number(source.bbox[1]), Number(source.bbox[2]), Number(source.bbox[3])] as BBox)
    : null;
  return {
    id: textValue(source.id),
    number: inlineText(source.number, 40),
    page: pageNumber(source.page),
    parentQuestionId: textValue(source.parentQuestionId) || null,
    parentNumber: textValue(source.parentNumber) || null,
    subpart: source.subpart === null || source.subpart === undefined ? null : String(source.subpart),
    original: textValue(source.original),
    options: stringList(source.options),
    image: textValue(source.image) || null,
    sourceImageId: textValue(source.sourceImageId) || null,
    bbox,
    ...(category ? { questionType: category } : {}),
    ...(categorySource ? { questionTypeSource: categorySource } : {}),
    type: inlineText(source.type, 40),
  };
}

/* ------------------------------------------------------------------ */
/* 答案块清洗                                                           */
/* ------------------------------------------------------------------ */

/**
 * 行首答案块标记（契约 §2.3.5）：`答案:` / `【解析】` / `正确答案：` / `答：` …
 * 命中整行删除，不保留残句。
 */
const EXAM_ANSWER_LINE_START =
  /^\s*(?:【|\[)?\s*(?:参考答案|正确答案|答案|解析|详解|解答|解题步骤|知识点|运用公式|答案出处|分析|思路|点评|考点|解后反思|试题分析|解题思路|解|答)\s*[:：】\]]/;

/**
 * v1.7.1：明显是「题干/提问」的行不应被行首答案块规则误删（独立审查发现）：
 * - 以问号结尾：`答：为什么函数在 x=0 处连续？`；
 * - `解答：` 后接题干式提示词：`解答：已知函数 f(x)=x²，求 f'(1)。`。
 * 注意：`解：由已知得…` 这类典型解题块（`解：` 后接「由/因为/设…」）仍按答案块删除；
 * `答：______` 这类答题空位也仍删除（避免把答案填写位带入试卷）。
 */
const EXAM_QUESTION_LIKE_END = /[?？]\s*$/;
const EXAM_QUESTION_LIKE_START =
  /^\s*(?:解答|解|答)\s*[:：]\s*(?:请|为什么|什么|哪|如何|是否|试|已知|若|下列|求|证明|计算|判断|讨论)/;

/**
 * 行内答案块标记：`答案：` 之后的内容整行截断；`【答案】` / `【解析】` 等报告字段标签出现即截断。
 *
 * 刻意不把单独的「解答：」「解：」作为行内截断标记（题干里可能出现「请解答：…」这种正常指令），
 * 只处理明确的答案侧词与括号标签。
 */
const EXAM_ANSWER_INLINE =
  /(?:【|\[)\s*(?:参考答案|正确答案|答案|解析|详解|解答|解题步骤|知识点|运用公式|答案出处|原题|出处截图)\s*(?:】|\])|(?:参考答案|正确答案|答案|解析|详解|答案出处|正确选项)\s*[:：]|(?:正确答案|参考答案|答案)\s*(?:是|为|选|应选|应填)\s*[A-Da-dＡ-Ｄ][\s。.、,，;；]?|正确选项\s*(?:是|为)\s*[A-Da-dＡ-Ｄ][\s。.、,，;；]?/;

/** 截断后清理残留的空括号/空白，避免出现「下列说法正确的是（」。 */
function trimTruncatedHead(head: string): string {
  return head.replace(/[\s（(]+$/g, '').replace(/\s+$/g, '');
}

/**
 * 清洗 OCR 混入题目文字的答案块（纯函数，不抛错）。
 *
 * 规则：
 * 1. 整行匹配行首答案块标记 → 删除该行；
 * 2. 行内出现 `答案：` / `【解析】` 等标记 → 截断该行标记之后的内容，保留题干；
 * 3. 删除后为空字符串时返回空串（渲染层给「缺失」提示）；
 * 4. 不处理正常题干里的「解」「答」字（仅在带冒号/括号标记时处理）。
 */
export function sanitizeExamText(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/g, '');
    if (!line.trim()) {
      kept.push('');
      continue;
    }
    if (EXAM_ANSWER_LINE_START.test(line)) {
      const questionLike = EXAM_QUESTION_LIKE_END.test(line) || EXAM_QUESTION_LIKE_START.test(line);
      if (questionLike) {
        // 题干式行保留，但同一行后面的明确答案标记仍要截断（如「答：为什么…？答案：A」）
        const inline = EXAM_ANSWER_INLINE.exec(line);
        if (inline && inline.index > 0) {
          const head = trimTruncatedHead(line.slice(0, inline.index));
          if (head) kept.push(head);
        } else {
          kept.push(line);
        }
      }
      continue;
    }
    const match = EXAM_ANSWER_INLINE.exec(line);
    if (match && match.index >= 0) {
      const head = trimTruncatedHead(line.slice(0, match.index));
      if (head.trim()) kept.push(head);
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{2,}/g, '\n').trim();
}

/* ------------------------------------------------------------------ */
/* 答题空间（按题型 / 长度自适应，契约 §2.3.3）                          */
/* ------------------------------------------------------------------ */

/**
 * 计算书写行数：
 * - choice：固定 1 行答案横线；
 * - fill：基础 2 行 + ceil(max(0,len-80)/120)（+0~2）→ 上限 4；
 * - calc：基础 7 行 + ceil(max(0,len-100)/100)（+0~8）→ 上限 15；
 * - solution：基础 11 行 + ceil(max(0,len-120)/90)（+0~10）→ 上限 21。
 */
export function answerLineCount(category: QuestionCategory, textLength: number): number {
  const length = Number.isFinite(textLength) && textLength > 0 ? Math.floor(textLength) : 0;
  switch (category) {
    case 'choice':
      return 1;
    case 'fill':
      return Math.min(4, 2 + Math.ceil(Math.max(0, length - 80) / 120));
    case 'calc':
      return Math.min(15, 7 + Math.ceil(Math.max(0, length - 100) / 100));
    case 'solution':
      return Math.min(21, 11 + Math.ceil(Math.max(0, length - 120) / 90));
    default:
      return 2;
  }
}

/** 答题区：灰色小标签 + 选择题答案横线 / 计算、解答、填空的浅灰点状书写线。 */
function answerAreaParagraphs(category: QuestionCategory, textLength: number): Paragraph[] {
  const paragraphs: Paragraph[] = [
    new Paragraph({
      spacing: { before: 160, after: 40 },
      keepNext: true,
      children: [new TextRun({ text: '答题区', size: 15, color: TERTIARY, font: FONT_BODY_RUN })],
    }),
  ];
  if (category === 'choice') {
    paragraphs.push(
      new Paragraph({
        spacing: { before: 40, after: 200 },
        children: [new TextRun({ text: '答案：＿＿＿＿＿＿＿＿', size: 22, color: INK, font: FONT_BODY_RUN })],
      }),
    );
    return paragraphs;
  }
  const lines = answerLineCount(category, textLength);
  for (let index = 0; index < lines; index += 1) {
    paragraphs.push(
      new Paragraph({
        spacing: { line: WRITING_LINE_SPACING, lineRule: LineRuleType.EXACT, before: 0, after: 0 },
        border: {
          bottom: {
            style: BorderStyle.DOTTED,
            size: WRITING_LINE_SIZE,
            color: WRITING_LINE_COLORS[index % WRITING_LINE_COLORS.length],
            space: 2,
          },
        },
        children: [new TextRun({ text: '', size: 2, font: FONT_BODY_RUN })],
      }),
    );
  }
  return paragraphs;
}

/* ------------------------------------------------------------------ */
/* 试卷选择计划（与报告共用 shared/question-type 的分类语义）             */
/* ------------------------------------------------------------------ */

interface ExamPlan {
  /** 实际非空的题型（按统一顺序）；不生成空白章节。 */
  categories: QuestionCategory[];
  /** 命中题组（按原始顺序，题组不拆散）。 */
  groups: QuestionGroup[];
  /** 每个题型的题目（组内顺序 = notebook.questions 原始顺序）。 */
  questionsByCategory: Record<QuestionCategory, ExamQuestion[]>;
  /** 试卷总题数。 */
  total: number;
  /** 题型无法确定、未收入试卷的题目数（如实返回，不得静默丢弃）。 */
  skippedUncategorized: number;
}

function emptyExamQuestions(): Record<QuestionCategory, ExamQuestion[]> {
  return { choice: [], fill: [], calc: [], solution: [] };
}

function objectQuestions(value: unknown): QuestionItem[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is QuestionItem => Boolean(item) && typeof item === 'object',
  );
}

/**
 * 计算试卷包含哪些题目：
 * 1. 先做白名单构造（只留考试允许字段）；
 * 2. 再交给 shared/question-type 的统一分类计划（与分类报告同一套语义）；
 * 3. 未选中的题型不生成章节；全部选中的题型都没有题目时抛中文错误。
 */
function planExam(
  questions: QuestionItem[],
  requested: unknown,
  overrides: Record<string, QuestionCategory> | undefined,
): ExamPlan {
  const requestedCategories = normalizeCategoryList(requested);
  if (requestedCategories.length === 0) {
    throw new Error('请至少选择一种题型');
  }

  // 白名单构造：分类计划与渲染都只接触 ExamQuestion 字段，答案侧字段不会进入试卷链路。
  const examQuestions = questions.map(toExamQuestion);
  const plan = planCategorySelection(examQuestions as unknown as QuestionItem[], requestedCategories, {
    overrides,
  });
  const categories = requestedCategories.filter((category) => plan.selectedCounts[category] > 0);
  if (categories.length === 0) {
    throw new Error('所选题型没有匹配的题目，未生成试卷');
  }

  const questionsByCategory = emptyExamQuestions();
  let total = 0;
  for (const category of categories) {
    for (const group of plan.selectedGroups) {
      if (group.category !== category) continue;
      for (const question of group.questions as unknown as ExamQuestion[]) {
        questionsByCategory[category].push(question);
        total += 1;
      }
    }
  }

  return {
    categories,
    groups: plan.selectedGroups,
    questionsByCategory,
    total,
    skippedUncategorized: plan.uncertainCount,
  };
}

/* ------------------------------------------------------------------ */
/* 题目渲染                                                             */
/* ------------------------------------------------------------------ */

function examOwner(question: ExamQuestion, field: string, paragraphIndex?: number): MathOwner {
  const owner: MathOwner = { type: 'question', field };
  if (question.id) owner.questionId = question.id;
  if (typeof paragraphIndex === 'number') owner.paragraphIndex = paragraphIndex;
  return owner;
}

/** 试卷单题内容：标题 / 来源页码 / 原始题号 / 识别码 / 原图 / 题干 / 选项 / 答题区。 */
function examQuestionParagraphs(
  question: ExamQuestion,
  index: number,
  category: QuestionCategory,
  ctx: RenderContext,
): Paragraph[] {
  const paragraphs: Paragraph[] = [];

  const titleRuns: TextRun[] = [
    new TextRun({ text: `第 ${index + 1} 题`, bold: true, size: 26, color: NAVY, font: FONT_BODY_RUN }),
    new TextRun({
      text: `　${QUESTION_CATEGORY_LABEL[category]}`,
      size: 18,
      color: GRAY,
      font: FONT_COVER_RUN,
    }),
  ];
  paragraphs.push(
    new Paragraph({
      spacing: { before: 120, after: 100 },
      keepNext: true,
      keepLines: true,
      children: titleRuns,
    }),
  );

  const page = pageNumber(question.page);
  const pageText = page
    ? `来源页码：第 ${page} 页`
    : '来源页码：未知（原图没有可靠页码）';
  const numberText = question.number ? `原始题号：${question.number}` : '原始题号：未知';
  paragraphs.push(
    new Paragraph({
      spacing: { before: 0, after: 40 },
      keepNext: true,
      children: [
        new TextRun({ text: `${pageText} · ${numberText}`, size: 18, color: GRAY, font: FONT_BODY_RUN }),
      ],
    }),
  );

  const code = question.id ? questionCode(question.id) : '';
  paragraphs.push(
    new Paragraph({
      spacing: { before: 0, after: 120 },
      keepNext: true,
      children: [
        new TextRun({
          text: code ? `唯一识别码：${code}` : '唯一识别码：—（缺少题目 ID）',
          font: FONT_COVER_RUN,
          size: 16,
          color: GRAY,
          characterSpacing: 20,
        }),
      ],
    }),
  );

  // 原图：优先题目截图；缺失回退该题来源页整页图（复用报告的 findSourceImageRelPath + loadFirstImage）。
  const pageImageRel = findSourceImageRelPath(ctx, question.sourceImageId, page);
  const mainImage = loadFirstImage(ctx, [question.image, pageImageRel]);
  if (mainImage) {
    paragraphs.push(imageParagraph(mainImage.asset, EXAM_IMAGE_MAX_WIDTH, EXAM_IMAGE_MAX_HEIGHT));
  }

  // 题干与选项：始终渲染（清洗 OCR 混入的答案块，公式走 richParagraphs → OMML）。
  const original = sanitizeExamText(question.original);
  const options = question.options
    .map((option) => inlineText(sanitizeExamText(option), 600))
    .filter((option) => option.length > 0);
  if (original) {
    paragraphs.push(
      ...bodyParagraphs(original, examOwner(question, 'original'), ctx, { color: INK, after: 120 }),
    );
  }
  options.forEach((option, optionIndex) => {
    paragraphs.push(
      ...bodyParagraphs(option, examOwner(question, 'options', optionIndex), ctx, {
        indent: 240,
        color: INK_SOFT,
        after: 60,
      }),
    );
  });
  if (!original && options.length === 0) {
    const hint = mainImage
      ? '（未识别到题目文字，请参考原图）'
      : '（题目文字与原图都缺失，请回原始笔记查看）';
    paragraphs.push(
      new Paragraph({
        spacing: { before: 60, after: 140 },
        children: [new TextRun({ text: hint, size: 19, color: TERTIARY, font: FONT_BODY_RUN })],
      }),
    );
  }

  paragraphs.push(...answerAreaParagraphs(category, original.length + options.join('').length));
  return paragraphs;
}

/**
 * 题目块：单行无边框 Table + `cantSplit: true`。
 * 题号 / 来源 / 识别码 / 原图 / 题干 / 选项 / 答题区全部在同一单元格内，整块不跨页；
 * 内容超过一页（超长综合题）时才允许 Word 自然拆分。
 */
function examQuestionTable(
  question: ExamQuestion,
  index: number,
  category: QuestionCategory,
  ctx: RenderContext,
): Table {
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: TableBorders.NONE,
    rows: [
      new TableRow({
        cantSplit: true,
        children: [
          new TableCell({
            margins: { top: 0, bottom: 0, left: 0, right: 0 },
            children: examQuestionParagraphs(question, index, category, ctx),
          }),
        ],
      }),
    ],
  });
}

/* ------------------------------------------------------------------ */
/* 封面 / 页眉 / 章节标题                                                */
/* ------------------------------------------------------------------ */

interface ExamCoverStats {
  questions: number;
  docPages: string;
  categories: string;
}

function coverTitleSize(name: string): number {
  const displayWidth = Array.from(name).reduce(
    (total, char) => total + (char.charCodeAt(0) > 0xff ? 2 : 1),
    0,
  );
  if (displayWidth > 80) return 44;
  if (displayWidth > 56) return 48;
  if (displayWidth > 36) return 56;
  if (displayWidth > 24) return 64;
  if (displayWidth > 14) return 72;
  return 80;
}

/**
 * 试卷封面：
 * 复用报告的品牌组件（Logo / ATLAS 字标 / 主标题 / 蓝色短线 / 双列元数据），
 * 以 PRACTICE PAPER + 自主练习试卷 + DOC PAGES / QUESTIONS / CATEGORIES 做视觉区分。
 */
function buildExamCover(
  notebook: Partial<Notebook>,
  subjectName: string,
  stats: ExamCoverStats,
): Array<Paragraph | Table> {
  const rawName = (inlineText(notebook.name, 80) || 'ATLAS 笔记').replace(/\r/g, '');
  const name = rawName || 'ATLAS 笔记';
  const titleSize = coverTitleSize(name);
  const bookName = inlineText(notebook.bookName, 60);
  const created = formatDate(notebook.createdAt ?? notebook.updatedAt);

  const children: Array<Paragraph | Table> = [coverTopTable()];
  children.push(
    new Paragraph({
      spacing: {
        before: convertInchesToTwip(0.55),
        after: 120,
        line: 300,
        lineRule: LineRuleType.AUTO,
      },
      keepLines: true,
      children: [
        new TextRun({ text: name, bold: true, size: titleSize, color: NAVY, font: FONT_COVER_RUN }),
      ],
    }),
  );
  children.push(
    new Paragraph({
      spacing: { before: 0, after: 300 },
      keepLines: true,
      children: [
        new TextRun({
          text: '自主练习试卷',
          size: 30,
          bold: true,
          color: BRAND_BLUE,
          font: FONT_COVER_RUN,
        }),
      ],
    }),
  );

  // 短蓝线 + PRACTICE PAPER 英文标识
  children.push(
    new Paragraph({
      spacing: { before: 80, after: 90 },
      indent: { right: convertInchesToTwip(4.4) },
      border: { bottom: { style: BorderStyle.SINGLE, size: 14, color: BRAND_BLUE, space: 2 } },
      children: [new TextRun({ text: '', size: 2 })],
    }),
  );
  children.push(
    new Paragraph({
      spacing: { before: 0, after: 120 },
      children: [
        new TextRun({
          text: 'PRACTICE PAPER',
          size: 17,
          color: BRAND_BLUE,
          characterSpacing: 60,
          font: FONT_COVER_RUN,
        }),
      ],
    }),
  );
  children.push(
    new Paragraph({
      spacing: { before: 0, after: 240 },
      children: [
        new TextRun({
          text: '由已识别题目重新组织 · 不含答案与解析',
          size: 18,
          color: GRAY,
          font: FONT_COVER_RUN,
        }),
      ],
    }),
  );

  children.push(
    coverMetaTable([
      [
        { label: 'DATE', value: created || '—' },
        { label: 'SUBJECT', value: subjectName || '—' },
      ],
      [
        { label: 'DOC PAGES', value: stats.docPages || '— 页' },
        { label: 'QUESTIONS', value: `${stats.questions} 道` },
      ],
      [
        { label: 'CATEGORIES', value: stats.categories || '—' },
        { label: 'BOOK', value: bookName || '—' },
      ],
    ]),
  );
  return children;
}

/** 封面题型标签：按统一顺序完整列出（如 `选择题 · 解答题`）。 */
function categoryCoverLabel(categories: QuestionCategory[]): string {
  return categories.map((category) => QUESTION_CATEGORY_LABEL[category]).join(' · ');
}

/** 正文页眉：小尺寸品牌 Logo + 文档类型 + 日期（与报告页眉同款细线）。 */
function buildExamHeader(notebook: Partial<Notebook>): Header {
  const date = formatDate(notebook.createdAt ?? notebook.updatedAt);
  return new Header({
    children: [
      new Paragraph({
        tabStops: [{ type: TabStopType.RIGHT, position: CONTENT_WIDTH }],
        spacing: { before: 0, after: 70 },
        border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: HAIRLINE, space: 8 } },
        children: [
          brandMarkPng(52, 23),
          new TextRun({ text: '  ', font: FONT_COVER_RUN }),
          new TextRun({ text: '自主练习试卷', size: 16, color: GRAY, font: FONT_COVER_RUN }),
          new TextRun({ children: [new Tab()] }),
          new TextRun({ text: date, size: 16, color: GRAY, font: FONT_COVER_RUN }),
        ],
      }),
    ],
  });
}

const CHINESE_ORDINALS = ['一', '二', '三', '四', '五', '六', '七', '八', '九'];

function chineseOrdinal(value: number): string {
  return CHINESE_ORDINALS[value - 1] ?? String(value);
}

/** 章节标题：PART 01 / 英文题型 → 中文大标题 → 共 N 道题 → 品牌蓝短线（每章另起一页）。 */
function examPartHeaderParagraphs(
  ordinal: number,
  category: QuestionCategory,
  questionCount: number,
): Paragraph[] {
  return [
    new Paragraph({
      spacing: { before: 0, after: 70 },
      keepNext: true,
      children: [
        new TextRun({
          text: `PART ${String(ordinal).padStart(2, '0')}`,
          bold: true,
          size: 22,
          color: BRAND_BLUE,
          characterSpacing: 30,
          font: FONT_COVER_RUN,
        }),
        new TextRun({ text: ' / ', size: 18, color: TERTIARY, font: FONT_COVER_RUN }),
        new TextRun({
          text: QUESTION_CATEGORY_EN[category],
          size: 16,
          color: GRAY,
          characterSpacing: 30,
          font: FONT_COVER_RUN,
        }),
      ],
    }),
    new Paragraph({
      heading: HeadingLevel.TITLE,
      spacing: { before: 0, after: 90 },
      keepNext: true,
      keepLines: true,
      children: [
        new TextRun({
          text: `第${chineseOrdinal(ordinal)}部分　${QUESTION_CATEGORY_LABEL[category]}`,
          font: FONT_BODY_RUN,
          bold: true,
          color: NAVY,
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 130 },
      keepNext: true,
      children: [
        new TextRun({
          text: `共 ${questionCount} 道题`,
          size: 19,
          color: GRAY,
          font: FONT_BODY_RUN,
        }),
      ],
    }),
    new Paragraph({
      spacing: { after: 280 },
      indent: { right: convertInchesToTwip(4.2) },
      keepNext: true,
      border: { bottom: { style: BorderStyle.SINGLE, size: 10, color: BRAND_BLUE, space: 2 } },
      children: [new TextRun({ text: '', size: 2 })],
    }),
  ];
}

/* ------------------------------------------------------------------ */
/* 正文 / 分节                                                          */
/* ------------------------------------------------------------------ */

function buildExamBody(notebook: Partial<Notebook>, ctx: RenderContext, plan: ExamPlan): Array<Paragraph | Table> {
  const children: Array<Paragraph | Table> = [];
  let ordinal = 0;
  for (const category of plan.categories) {
    const questions = plan.questionsByCategory[category];
    if (questions.length === 0) continue; // 不生成空白章节
    ordinal += 1;
    if (ordinal > 1) children.push(new Paragraph({ children: [new PageBreak()] }));
    children.push(...examPartHeaderParagraphs(ordinal, category, questions.length));
    questions.forEach((question, index) => {
      if (index > 0) children.push(hairlineParagraph());
      children.push(examQuestionTable(question, index, category, ctx));
    });
  }
  if (children.length === 0) {
    throw new Error('所选题型没有匹配的题目，未生成试卷');
  }
  return children;
}

interface ExamSectionsOptions {
  plan: ExamPlan;
  subjectName: string;
  docPagesLabel: string;
}

function buildExamSections(
  notebook: Partial<Notebook>,
  ctx: RenderContext,
  options: ExamSectionsOptions,
): ISectionOptions[] {
  const cover = buildExamCover(notebook, options.subjectName, {
    questions: options.plan.total,
    docPages: options.docPagesLabel,
    categories: categoryCoverLabel(options.plan.categories),
  });
  const body = buildExamBody(notebook, ctx, options.plan);
  return [
    {
      // 封面单独成节：页脚只放宣传语「無限進步」，不显示页码；下一页开始正文。
      properties: { type: SectionType.NEXT_PAGE, page: pageOptions(false) },
      footers: { default: buildCoverFooter() },
      children: cover,
    },
    {
      // 正文：页脚沿用报告公式（ATLAS · 学科 + PAGE 域），页码从 1 开始。
      properties: { page: pageOptions(true) },
      headers: { default: buildExamHeader(notebook) },
      footers: { default: buildFooter(ctx.accentText, options.subjectName) },
      children: body,
    },
  ];
}

/* ------------------------------------------------------------------ */
/* 公式校验报告（与报告同一标准）                                        */
/* ------------------------------------------------------------------ */

function writeMathCheckReport(
  target: string,
  mathSummary: ReturnType<typeof summarizeMathDiagnostics>,
  expected: MathExpectation,
  verification: ReturnType<typeof verifyDocxMath>,
): string {
  const reportPath = `${target}.math-check.json`;
  try {
    fs.writeFileSync(
      reportPath,
      `${JSON.stringify(
        {
          schema: 1,
          generatedAt: new Date().toISOString(),
          file: target,
          document: 'exam',
          math: mathSummary,
          expectation: expected,
          verification,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  } catch (error) {
    console.warn(`[atlas] 写入公式校验报告失败：${error instanceof Error ? error.message : String(error)}`);
  }
  logMathDiagnostics(mathSummary, verification, reportPath);
  return reportPath;
}

/* ------------------------------------------------------------------ */
/* 导出入口                                                             */
/* ------------------------------------------------------------------ */

/**
 * 导出一本笔记为「自主练习试卷」Word 文档（v1.7 独立文档模式）。
 *
 * 试卷只包含白名单字段，绝不输出答案/解析/步骤/知识点/运用公式/答案出处；
 * 每题显示原图、题目文字、来源页码、原始题号、唯一识别码，并按题型/长度自适应答题空间。
 *
 * @param notebook 完整的笔记数据（只读；不会写回任何字段）
 * @param options.dataRoot 数据根目录（notebook 里的图片路径都相对于它）
 * @param options.outDir 输出目录（函数内会自动创建）
 * @param options.categories 试卷包含的题型（必填、非空）
 * @param options.categoryOverrides 人工确认的题型覆盖（key = questionId）
 * @returns 绝对路径、文件名、字节数与分类统计；公式诊断写 `<docx>.math-check.json`
 */
export async function exportExamPaper(
  notebook: Notebook,
  options: {
    dataRoot: string;
    outDir: string;
    categories: QuestionCategory[];
    categoryOverrides?: Record<string, QuestionCategory>;
  },
): Promise<ExportResult> {
  const source = (notebook ?? {}) as Partial<Notebook>;
  const dataRoot = path.resolve(options?.dataRoot || '.');
  const outDir = path.resolve(options?.outDir || path.join(dataRoot, '04-输出', 'Word'));

  // 先校验题型与匹配题目：categories 为空 / 无匹配题目时抛中文错误，不生成空文档。
  const plan = planExam(
    objectQuestions(source.questions),
    options?.categories,
    options?.categoryOverrides,
  );

  const subject = subjectMeta(source.subject ?? 'other');
  const subjectName = inlineText(source.customSubject, 40) || subject.name;
  // 统一品牌色：与报告一致，正文结构、封面和章节标识都使用 ATLAS 品牌蓝。
  const accent = BRAND_BLUE;
  const baseCtx = {
    dataRoot,
    accent,
    accentText: accentTextColor(accent),
    // 试卷不展示听力缺答案提示（该提示属于报告字段语义）。
    listening: false,
    sourceImages: (Array.isArray(source.sourceImages) ? source.sourceImages : []).filter(
      (item): item is SourceImage => Boolean(item) && typeof item === 'object',
    ),
  };

  const displayName = inlineText(source.name, 80) || 'ATLAS 笔记';
  const documentTitle = `${displayName} · ATLAS 自主练习试卷`;
  const documentDescription = '由 ATLAS 根据已有题目重新组织的自主练习试卷（不含答案与解析）';

  // 第一遍：估算真实文档页数，写进封面的 DOC PAGES（与报告两遍构建模式一致）。
  let estimatedPageCount: number | undefined;
  const estimator = estimatePageNumbersWith({ guess: true, fonts: pageEstimationFonts() });
  const captureEstimator = ((body: unknown, context: unknown) => {
    const result = estimator(body as never, context as never);
    if (typeof result.pageCount === 'number' && result.pageCount > 0) {
      estimatedPageCount = result.pageCount;
    }
    return result;
  }) as never;
  const firstContext: RenderContext = { ...baseCtx, diagnostics: createDiagnosticsCollector() };
  const firstSections = buildExamSections(source, firstContext, {
    plan,
    subjectName,
    docPagesLabel: '— 页',
  });
  const firstDocument = new Document({
    creator: 'ATLAS',
    title: documentTitle,
    subject: subjectName,
    description: documentDescription,
    pageNumbers: captureEstimator,
    styles: documentStyles(),
    sections: firstSections,
  });
  await Packer.toBuffer(firstDocument);

  const docPagesLabel = estimatedPageCount ? `${estimatedPageCount} 页` : '— 页';
  const diagnostics = createDiagnosticsCollector();
  const ctx: RenderContext = { ...baseCtx, diagnostics };
  const document = new Document({
    creator: 'ATLAS',
    title: documentTitle,
    subject: subjectName,
    description: documentDescription,
    styles: documentStyles(),
    sections: buildExamSections(source, ctx, { plan, subjectName, docPagesLabel }),
  });

  const buffer = await Packer.toBuffer(document);
  const target = uniqueOutputPath(outDir, sanitizeFileName(`${displayName}-自主练习试卷`));
  fs.writeFileSync(target, buffer);

  // 公式诊断 / 校验：与报告同一标准，并写 <docx>.math-check.json。
  const mathSummary = summarizeMathDiagnostics(diagnostics);
  const expected: MathExpectation = {
    formulas: mathSummary.formulas,
    rendered: mathSummary.rendered,
    degraded: mathSummary.degraded,
    issues: mathSummary.issues.length,
    expectAppendix: mathSummary.issues.length > 0,
  };
  const verification = verifyDocxMath(buffer, expected);
  const reportPath = writeMathCheckReport(target, mathSummary, expected, verification);

  return {
    path: target,
    filename: path.basename(target),
    bytes: fs.statSync(target).size,
    mode: 'exam',
    categories: plan.categories,
    questions: plan.total,
    // 未分类题目不进入试卷，但数量显式返回（界面提示，不得静默丢弃）。
    skippedUncategorized: plan.skippedUncategorized,
    math: {
      formulas: mathSummary.formulas,
      rendered: mathSummary.rendered,
      degraded: mathSummary.degraded,
      issues: mathSummary.issues.length,
      reportPath,
    },
  };
}
