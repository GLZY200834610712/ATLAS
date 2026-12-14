/**
 * v1.7 · 三种 Word 文档模式测试（递进报告 / 题型分类报告 / 自主练习试卷）
 *
 * 覆盖契约 §2 全节、§3.1、§4：
 * - 递进报告：默认 mode、全部题目、旧字段标签、宣传语「無限進步」；
 * - 题型分类报告：只含选中题型、按题型分章、题组不拆散、信息完整（答案/步骤/解析/知识点/
 *   公式/页码/题号/识别码）、未选题型不出章节、空结果抛中文错误、文件名后缀；
 * - 自主练习试卷：无任何答案泄漏、清洗题干混入的答案块、来源页码/原始题号/识别码/原图/
 *   答题区/分章/封面 PRACTICE PAPER、两遍页数估算、math-check.json；
 * - 三种文档：同一题识别码一致、三种封面可区分且页脚都有「無限進步」。
 *
 * 断言原则：docx 可见文本里公式会转成 OMML（`<m:t>`，不在 `<w:t>` 里），因此对题干只断言
 * 公式之外的稳定文字；答案侧泄漏用唯一 SENTINEL 标记 + 完整 XML 断言。
 */

import fs from 'node:fs';
import type { TestContext } from './helpers';
import {
  docxVisibleText,
  fixturePath,
  makeTempDir,
  readDocxXml,
  readZipEntries,
  removeTempDir,
} from './helpers';
import { exportNotebookWord } from '../electron/lib/export-word';
import {
  EXAM_QUESTION_FIELDS,
  answerLineCount,
  exportExamPaper,
  sanitizeExamText,
  toExamQuestion,
} from '../electron/lib/export-paper';
import { questionCode } from '../shared/question-code';
import { classifyQuestion, planCategorySelection } from '../shared/question-type';
import type { QuestionCategory } from '../shared/types';

const DATA_ROOT = fixturePath('data');

/* ------------------------------------------------------------------ */
/* fixture                                                              */
/* ------------------------------------------------------------------ */

/** 答案侧唯一标记：试卷 XML 里出现任何 SENTINEL 都说明答案泄漏。 */
const SENTINEL = 'SENTINEL';

function makeQuestion(overrides: Record<string, unknown>): any {
  return {
    id: '',
    number: '',
    page: null,
    type: '',
    original: '',
    options: [],
    answer: '',
    steps: [],
    knowledgePoints: [],
    formulas: [],
    source: '',
    analysis: '',
    image: null,
    sourceImageId: null,
    bbox: null,
    confidence: 'high',
    subjectKind: 'stem',
    createdAt: 1,
    ...overrides,
  };
}

const IMAGE_CROP_1 = '03-数据/notebooks/fixture-math/images/crop-1.jpg';
const IMAGE_CROP_2 = '03-数据/notebooks/fixture-math/images/crop-2.jpg';
const IMAGE_CROP_3 = '03-数据/notebooks/fixture-math/images/crop-3.jpg';
const IMAGE_PAGE_2 = '03-数据/notebooks/fixture-math/images/page-2.jpg';
const IMAGE_PAGE_1 = '03-数据/notebooks/fixture-math/images/page-1.jpg';

/**
 * 构造一份覆盖 4 种题型 + 父子题组 + 同页重复题号 + 公式 + 混入答案的 original 的笔记。
 *
 * 题目顺序（= notebook.questions 原始顺序）：
 * 1) 选择题父题 + 2 道小题（同一 parentNumber，父题组不得拆散）
 * 2) 填空题（题干混入「答案：SENTINEL-…」）
 * 3) 计算题（原图缺失 → 回退整页图）
 * 4) 解答题（题干混入「【解析】…」；报告字段齐全，含出处截图）
 * 5) 两道同页同号「9」的重复题号（识别错误，不得被合并）
 * 6) 题型无法确定的题（分类报告/试卷跳过并计数）
 * 7) 文字为空的解答题（页面未知 → 如实显示未知）
 * 8) 只有原图没有文字的填空题（提示参考原图）
 */
function makeNotebook(): any {
  const questions = [
    makeQuestion({
      id: 'q-choice-parent',
      number: '2.1',
      parentNumber: '2.1',
      subpart: null,
      page: 5,
      type: '选择题',
      original: `已知函数 $f(x)=x^2+1$，则 $f(1)$ 的值为（　）`,
      options: ['A. 1', 'B. 2', 'C. 3', 'D. 4'],
      answer: `${SENTINEL}-ANSWER-CHOICE`,
      steps: [{ id: 'step-choice-parent', title: '代入计算', explanation: `${SENTINEL}-STEP-CHOICE` }],
      knowledgePoints: [
        { id: 'kp-choice-parent', name: '函数求值', explanation: `${SENTINEL}-KP-CHOICE`, formula: '' },
      ],
      formulas: [
        {
          id: 'formula-choice-parent',
          name: '函数表达式',
          latex: 'f(x)=x^2+1',
          plain: 'f(x)=x^2+1',
          usage: `${SENTINEL}-FORMULA-CHOICE`,
        },
      ],
      source: `${SENTINEL}-SOURCE-CHOICE`,
      analysis: `${SENTINEL}-ANALYSIS-CHOICE`,
      image: IMAGE_CROP_1,
    }),
    makeQuestion({
      id: 'q-choice-1',
      number: '2.1(1)',
      parentNumber: '2.1',
      subpart: '1',
      page: 5,
      type: '选择题',
      original: '（1）$f(0)$ 的值是多少？',
      options: ['A. 0', 'B. 1', 'C. 2', 'D. 3'],
      answer: 'B',
      steps: [{ id: 'step-choice-1', title: '代入', explanation: '把 0 代入。' }],
    }),
    makeQuestion({
      id: 'q-choice-2',
      number: '2.1(2)',
      parentNumber: '2.1',
      subpart: '2',
      page: 5,
      type: '选择题',
      original: '（2）$f(2)$ 的值是多少？',
      options: ['A. 2', 'B. 3', 'C. 4', 'D. 5'],
      answer: 'D',
      steps: [{ id: 'step-choice-2', title: '代入', explanation: '把 2 代入。' }],
    }),
    makeQuestion({
      id: 'q-fill-1',
      number: '3',
      parentNumber: '3',
      page: 6,
      type: '填空题',
      original: `若 $x+1=3$，则 $x$ 的值是 ____。\n答案：${SENTINEL}-INLINE-FILL`,
      answer: `${SENTINEL}-ANSWER-FILL`,
      steps: [{ id: 'step-fill-1', title: '移项', explanation: `${SENTINEL}-STEP-FILL` }],
      analysis: `${SENTINEL}-ANALYSIS-FILL`,
    }),
    makeQuestion({
      id: 'q-calc-1',
      number: '4',
      parentNumber: '4',
      page: 7,
      type: '计算题',
      original: '计算：$\\frac{1}{2}+\\frac{1}{3}$',
      answer: `${SENTINEL}-ANSWER-CALC`,
      steps: [{ id: 'step-calc-1', title: '通分', explanation: `${SENTINEL}-STEP-CALC` }],
      image: null,
      sourceImageId: 'img-page-7',
    }),
    makeQuestion({
      id: 'q-solution-1',
      number: '5',
      parentNumber: '5',
      page: 8,
      type: '解答题',
      original: `证明：当 $x>0$ 时，$\\ln(1+x)<x$。\n【解析】${SENTINEL}-INLINE-SOLUTION`,
      answer: `${SENTINEL}-ANSWER-SOLUTION`,
      steps: [{ id: 'step-solution-1', title: '构造函数', explanation: `${SENTINEL}-STEP-SOLUTION` }],
      knowledgePoints: [
        { id: 'kp-solution-1', name: '导数应用', explanation: `${SENTINEL}-KP-SOLUTION`, formula: '' },
      ],
      formulas: [
        {
          id: 'formula-solution-1',
          name: '重要极限',
          latex: '\\frac{\\sin x}{x}',
          plain: 'sin x / x',
          usage: `${SENTINEL}-FORMULA-SOLUTION`,
        },
      ],
      source: `${SENTINEL}-SOURCE-SOLUTION`,
      sourceQuote: `${SENTINEL}-SOURCEQUOTE-SOLUTION`,
      analysis: `${SENTINEL}-ANALYSIS-SOLUTION`,
      sourceImage: IMAGE_CROP_3,
    }),
    makeQuestion({
      id: 'q-dup-a',
      number: '9',
      page: 9,
      type: '选择题',
      original: '重复题号第一题：求 $1+1$ 的值。',
      options: ['A. 1', 'B. 2', 'C. 3', 'D. 4'],
      answer: `${SENTINEL}-ANSWER-DUP-A`,
    }),
    makeQuestion({
      id: 'q-dup-b',
      number: '9',
      page: 9,
      type: '选择题',
      original: '重复题号第二题：求 $2+2$ 的值。',
      options: ['A. 3', 'B. 4', 'C. 5', 'D. 6'],
      answer: `${SENTINEL}-ANSWER-DUP-B`,
    }),
    makeQuestion({
      id: 'q-uncertain',
      number: '10',
      page: 10,
      type: '',
      original: '如图所示，完成下面的任务。',
      answer: `${SENTINEL}-ANSWER-UNCERTAIN`,
    }),
    makeQuestion({
      id: 'q-empty-note',
      number: '6',
      parentNumber: '6',
      page: null,
      type: '解答题',
      original: '',
      answer: `${SENTINEL}-ANSWER-EMPTY`,
    }),
    makeQuestion({
      id: 'q-image-only',
      number: '7',
      parentNumber: '7',
      page: 11,
      type: '填空题',
      original: '',
      image: IMAGE_CROP_2,
    }),
  ];

  return {
    id: 'export-modes-fixture',
    name: 'v1.7 导出模式 fixture',
    subject: 'math',
    customSubject: '微积分',
    kind: 'stem',
    bookName: '微积分练习册',
    startPage: null,
    pageStep: 1,
    questionHint: '',
    analysisNote: '',
    recognizeHandwriting: true,
    includeNotes: true,
    accent: null,
    createdAt: Date.UTC(2026, 11, 14, 2, 0, 0),
    updatedAt: Date.UTC(2026, 11, 14, 2, 0, 0),
    status: 'ready',
    sourceImages: [
      {
        id: 'img-page-7',
        fileName: 'page-2.jpg',
        relPath: IMAGE_PAGE_2,
        thumbRelPath: null,
        width: 1000,
        height: 1400,
        page: 7,
        status: 'done',
        error: null,
        regions: [],
        markings: [],
        addedAt: 1,
        analyzedAt: 1,
      },
      {
        id: 'img-page-5',
        fileName: 'page-1.jpg',
        relPath: IMAGE_PAGE_1,
        thumbRelPath: null,
        width: 1000,
        height: 1400,
        page: 5,
        status: 'done',
        error: null,
        regions: [],
        markings: [],
        addedAt: 1,
        analyzedAt: 1,
      },
    ],
    sections: [
      {
        id: 'note-1',
        heading: '极限与导数',
        level: 1,
        page: 1,
        sourceImageId: null,
        items: [
          { id: 'note-item-1', type: 'text', content: 'SENTINEL-NOTE-笔记精要内容' },
          { id: 'note-item-2', type: 'formula', content: 'x^2', latex: 'x^2', plain: 'x²' },
        ],
      },
    ],
    questions,
    highlights: [],
    mindmap: null,
    mindmapAt: null,
    stats: { images: 2, analyzed: 2, pages: 20, questions: questions.length, highlights: 0, sections: 1, tokens: 0 },
    usage: { promptTokens: 0, completionTokens: 0, calls: 0 },
    lastError: null,
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/* ------------------------------------------------------------------ */
/* 导出 + 读 docx 工具                                                  */
/* ------------------------------------------------------------------ */

interface DocEvidence {
  result: Awaited<ReturnType<typeof exportNotebookWord>>;
  documentXml: string;
  documentText: string;
  footerText: string;
  entries: Map<string, Buffer>;
  outDir: string;
}

const createdOutDirs: string[] = [];

function partText(entries: Map<string, Buffer>, partPrefix: string): string {
  const chunks: string[] = [];
  for (const [name, data] of entries) {
    if (!name.startsWith(partPrefix)) continue;
    chunks.push(docxVisibleText(data.toString('utf8')));
  }
  return chunks.join('\n');
}

async function readEvidence(
  result: DocEvidence['result'],
  outDir: string,
): Promise<DocEvidence> {
  const buffer = fs.readFileSync(result.path);
  const entries = readZipEntries(buffer);
  const documentXml = readDocxXml(buffer);
  return {
    result,
    documentXml,
    documentText: docxVisibleText(documentXml),
    footerText: partText(entries, 'word/footer'),
    entries,
    outDir,
  };
}

async function exportWordDoc(
  t: TestContext,
  notebook: any,
  options: Record<string, unknown>,
  label: string,
): Promise<DocEvidence | null> {
  const outDir = makeTempDir('atlas-export-modes-');
  createdOutDirs.push(outDir);
  try {
    const result = await exportNotebookWord(notebook, {
      dataRoot: DATA_ROOT,
      outDir,
      ...options,
    });
    return await readEvidence(result, outDir);
  } catch (error) {
    t.fail(`${label}：exportNotebookWord 抛错：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    return null;
  }
}

async function exportExamDoc(
  t: TestContext,
  notebook: any,
  options: Record<string, unknown>,
  label: string,
): Promise<DocEvidence | null> {
  const outDir = makeTempDir('atlas-export-exam-');
  createdOutDirs.push(outDir);
  try {
    const result = await exportExamPaper(notebook, {
      dataRoot: DATA_ROOT,
      outDir,
      ...options,
    } as never);
    return await readEvidence(result, outDir);
  } catch (error) {
    t.fail(`${label}：exportExamPaper 抛错：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 契约 §2.3.3 的自适应行数（测试侧独立实现，避免与被测代码共用）        */
/* ------------------------------------------------------------------ */

function specAnswerLines(category: QuestionCategory, length: number): number {
  const safeLength = Number.isFinite(length) && length > 0 ? Math.floor(length) : 0;
  switch (category) {
    case 'choice':
      return 1;
    case 'fill':
      return Math.min(4, 2 + Math.ceil(Math.max(0, safeLength - 80) / 120));
    case 'calc':
      return Math.min(15, 7 + Math.ceil(Math.max(0, safeLength - 100) / 100));
    case 'solution':
      return Math.min(21, 11 + Math.ceil(Math.max(0, safeLength - 120) / 90));
    default:
      return 2;
  }
}

function examTextLength(question: any): number {
  const original = sanitizeExamText(question?.original);
  const options = (Array.isArray(question?.options) ? question.options : [])
    .map((option: unknown) => sanitizeExamText(option))
    .join('');
  return original.length + options.length;
}

/* ------------------------------------------------------------------ */
/* 测试                                                                 */
/* ------------------------------------------------------------------ */

export default async function run(t: TestContext): Promise<void> {
  const notebook = makeNotebook();
  const questionById = new Map<string, any>(notebook.questions.map((question: any) => [question.id, question]));

  try {
    /* ---------------- 0. 答案块清洗纯函数 ---------------- */
    t.section('0. sanitizeExamText：答案隔离纯函数');
    t.eq(
      sanitizeExamText(`求极限。\n答案：A\n【解析】解析内容\n正确答案：B`),
      '求极限。',
      '行首答案块整行删除',
    );
    t.eq(sanitizeExamText('求极限。答案：A'), '求极限。', '行内「答案：」之后截断');
    t.eq(sanitizeExamText('求极限。\n【解析】这是解析'), '求极限。', '行首【解析】删除');
    t.eq(sanitizeExamText('答：这是答案'), '', '删空后返回空字符串');
    t.eq(sanitizeExamText('【知识点】函数'), '', '行首【知识点】删除');
    t.eq(sanitizeExamText(undefined), '', '非字符串返回空串');
    t.eq(sanitizeExamText(42), '', '非字符串返回空串（数字）');
    t.eq(
      sanitizeExamText('正常题目里的解答与答案是两个词'),
      '正常题目里的解答与答案是两个词',
      '不处理正常题干里的「解答」「答案」字',
    );
    t.eq(sanitizeExamText('已知 $x=1$，求 $x+1$。'), '已知 $x=1$，求 $x+1$。', '公式文本原样保留');
    // v1.7.1：独立审查发现的误伤边界 —— 明显是题干/提问的行保留
    t.eq(
      sanitizeExamText('答：为什么函数在 x=0 处连续？'),
      '答：为什么函数在 x=0 处连续？',
      '行首「答：」+ 问句应保留（不误删题干）',
    );
    t.eq(
      sanitizeExamText("解答：已知函数 f(x)=x^2，求 f'(1)。"),
      "解答：已知函数 f(x)=x^2，求 f'(1)。",
      '行首「解答：已知…求…」题干式提示应保留',
    );
    t.eq(sanitizeExamText('解：由已知得 $x=1$。'), '', '行首「解：」解题块仍删除');
    t.eq(sanitizeExamText('答：______'), '', '行首「答：」答题空位仍删除');
    // v1.7.2：扩展答案侧标签与「正确答案是 A」类行内答案；截断后清理残留空括号
    t.eq(sanitizeExamText('正确答案是 A。'), '', '行内「正确答案是 A」整行删除');
    t.eq(sanitizeExamText('求导数。\n正确答案是 B'), '求导数。', '「正确答案是 B」行删除而保留题干行');
    t.eq(sanitizeExamText('正确选项是 C'), '', '「正确选项是 C」删除');
    t.eq(sanitizeExamText('正确选项：D'), '', '「正确选项：D」删除');
    t.eq(sanitizeExamText('分析：使用洛必达法则。'), '', '行首「分析：」删除');
    t.eq(sanitizeExamText('思路：先求导再代值'), '', '行首「思路：」删除');
    t.eq(sanitizeExamText('考点：导数的几何意义'), '', '行首「考点：」删除');
    t.eq(sanitizeExamText('点评：注意定义域'), '', '行首「点评：」删除');
    t.eq(
      sanitizeExamText('请分析：该函数的单调性。'),
      '请分析：该函数的单调性。',
      '题干中的「请分析：」不删除（只处理行首答案侧标签）',
    );
    t.eq(
      sanitizeExamText('下列说法正确的是（答案：B）。'),
      '下列说法正确的是',
      '题干内嵌「（答案：B）」截断并清理残留空括号',
    );
    t.eq(
      sanitizeExamText('答：为什么函数在 x=0 处连续？答案：A'),
      '答：为什么函数在 x=0 处连续？',
      '题干式行保留，但同一行后面的答案标记仍被截断',
    );

    t.section('0.1 白名单构造器：试卷题目只含考试字段');
    const fullQuestion = { ...questionById.get('q-solution-1'), questionType: 'solution', questionTypeSource: 'user' };
    const constructed = toExamQuestion(fullQuestion);
    t.eq(
      Object.keys(constructed).sort(),
      [...EXAM_QUESTION_FIELDS].sort(),
      '白名单构造器输出字段应严格等于 EXAM_QUESTION_FIELDS',
    );
    for (const forbidden of [
      'answer',
      'answerMissing',
      'steps',
      'analysis',
      'source',
      'sourceQuote',
      'sourceBbox',
      'knowledgePoints',
      'formulas',
      'trace',
      'screenshotStatus',
    ]) {
      t.ok(!(forbidden in constructed), `白名单构造器不得保留答案侧字段「${forbidden}」`);
    }
    t.eq(constructed.questionTypeSource, 'user', 'v1.7.1：白名单保留 questionTypeSource（人工确认来源）');
    t.eq(
      classifyQuestion(constructed).source,
      'user',
      '白名单构造后的题目仍能识别 user 人工确认来源（报告与试卷分类优先级一致）',
    );
    // v1.7.2（K6）：白名单保留 parentQuestionId，仅靠它关联的题组在试卷规划中也能成组
    const parentOnlyBase = questionById.get('q-solution-1');
    const parentOnlyRoot = toExamQuestion({
      ...parentOnlyBase,
      id: 'parent-root',
      number: '5',
      parentNumber: null,
      subpart: null,
      parentQuestionId: null,
      page: 8,
      type: '解答题',
      original: '仅靠 parentQuestionId 关联的父题',
    });
    const parentOnlyA = toExamQuestion({
      ...parentOnlyBase,
      id: 'parent-only-a',
      number: '5 (1)',
      parentNumber: null,
      subpart: '1',
      parentQuestionId: 'parent-root',
      page: 8,
      type: '解答题',
      original: '仅靠 parentQuestionId 关联的题 A',
    });
    const parentOnlyB = toExamQuestion({
      ...parentOnlyBase,
      id: 'parent-only-b',
      number: '5 (2)',
      parentNumber: null,
      subpart: '2',
      parentQuestionId: 'parent-root',
      page: 8,
      type: '解答题',
      original: '仅靠 parentQuestionId 关联的题 B',
    });
    t.eq(parentOnlyA.parentQuestionId, 'parent-root', '白名单保留 parentQuestionId');
    const parentOnlyPlan = planCategorySelection(
      [parentOnlyB as any, parentOnlyRoot as any, parentOnlyA as any],
      ['solution'],
    );
    t.eq(parentOnlyPlan.selectedGroups.length, 1, '仅靠 parentQuestionId 关联的父题+两小题在试卷规划中合并为 1 个题组');
    t.eq(
      parentOnlyPlan.selectedQuestions.map((item) => item.id),
      ['parent-root', 'parent-only-a', 'parent-only-b'],
      'parentQuestionId 题组按题号/子题号顺序整体进入试卷，不拆散',
    );

    t.section('0.2 答题空间行数（契约 §2.3.3 表）');
    t.eq(answerLineCount('choice', 0), 1, '选择题固定 1 行');
    t.eq(answerLineCount('choice', 5000), 1, '选择题上限 1 行');
    t.eq(answerLineCount('fill', 0), 2, '填空题基础 2 行');
    t.eq(answerLineCount('fill', 81), 3, '填空题长度加成 +1');
    t.eq(answerLineCount('fill', 5000), 4, '填空题上限 4 行');
    t.eq(answerLineCount('calc', 0), 7, '计算题基础 7 行');
    t.eq(answerLineCount('calc', 101), 8, '计算题长度加成 +1');
    t.eq(answerLineCount('calc', 5000), 15, '计算题上限 15 行');
    t.eq(answerLineCount('solution', 0), 11, '解答题基础 11 行');
    t.eq(answerLineCount('solution', 121), 12, '解答题长度加成 +1');
    t.eq(answerLineCount('solution', 5000), 21, '解答题上限 21 行');

    /* ---------------- 0.3 白名单构造器：运行期不读取答案侧字段 ---------------- */
    t.section('0.3 白名单隔离：试卷导出过程不读取答案侧字段');
    const forbiddenFields = new Set([
      'answer',
      'answerMissing',
      'steps',
      'analysis',
      'source',
      'sourceQuote',
      'sourceBbox',
      'knowledgePoints',
      'formulas',
      'trace',
      'screenshotStatus',
      'cropStatus',
      'cropWarning',
      'sourceImage',
    ]);
    const forbiddenReads: string[] = [];
    const proxiedNotebook = clone(notebook);
    proxiedNotebook.questions = proxiedNotebook.questions.map((raw: any) =>
      new Proxy(raw, {
        get(target, property, receiver) {
          if (typeof property === 'string' && forbiddenFields.has(property)) {
            forbiddenReads.push(`${String(target.id)}.${property}`);
          }
          return Reflect.get(target, property, receiver);
        },
      }),
    );
    const proxiedExam = await exportExamDoc(
      t,
      proxiedNotebook,
      { categories: ['choice', 'fill', 'calc', 'solution'] },
      'exam-whitelist-proxy',
    );
    if (proxiedExam) {
      t.eq(forbiddenReads, [], '试卷导出链路不得读取任何答案侧字段');
      t.eq(proxiedExam.result.questions, 10, '代理数据下试卷题数仍应正确');
      t.ok(!proxiedExam.documentXml.includes(SENTINEL), '代理数据下试卷仍无答案泄漏');
    }

    /* ---------------- 1. 递进报告（默认 mode，v1.6.3 行为） ---------------- */
    t.section('1. 递进报告：默认 mode 保持 v1.6.3 行为');
    const progressive = await exportWordDoc(t, notebook, {}, 'progressive');
    if (!progressive) return;

    t.eq(progressive.result.mode, 'progressive', '默认 mode 应为 progressive');
    t.eq(progressive.result.questions, notebook.questions.length, '递进报告应包含全部题目');
    t.eq(progressive.result.skippedUncategorized, 0, '递进报告没有题目被跳过');
    t.eq(
      progressive.result.categories,
      ['choice', 'fill', 'calc', 'solution'],
      '递进报告 categories 应覆盖全部出现的题型',
    );
    t.eq(progressive.result.filename, `${notebook.name}.docx`, '递进报告文件名保持「<笔记名>.docx」');
    for (const text of ['STUDY REPORT', '笔记精要', '题目与解析', 'STUDY NOTES']) {
      t.ok(progressive.documentText.includes(text), `递进报告应包含「${text}」`);
    }
    t.ok(/PAGES(\d+) 页/.test(progressive.documentText), '递进报告封面 PAGES 应为真实页数');
    t.ok(!progressive.documentText.includes('CATEGORIZED REPORT'), '递进报告不应出现分类报告封面标识');
    t.ok(!progressive.documentText.includes('PRACTICE PAPER'), '递进报告不应出现试卷封面标识');
    for (const label of [
      '【原题】',
      '【解题步骤】',
      '【答案】',
      '【知识点】',
      '【运用公式】',
      '【答案出处】',
      '【解析】',
      '【出处截图】',
    ]) {
      t.ok(progressive.documentText.includes(label), `递进报告应保留「${label}」字段标签`);
    }
    t.ok(
      progressive.documentText.includes(`${SENTINEL}-ANSWER-CHOICE`),
      '递进报告应完整保留答案',
    );
    t.ok(
      progressive.documentText.includes(`${SENTINEL}-INLINE-SOLUTION`),
      '递进报告应完整保留题干原文（含混入的解析块）',
    );
    t.ok(
      progressive.documentText.includes('如图所示，完成下面的任务。'),
      '递进报告应包含未分类题目',
    );
    t.ok(progressive.footerText.includes('無限進步'), '递进报告封面页脚宣传语应为「無限進步」');
    t.ok(
      !progressive.footerText.includes('记录所见，构建所知。'),
      '旧宣传语「记录所见，构建所知。」应已替换',
    );
    t.ok(!progressive.documentText.includes('无限进步'), '不得出现简体「无限进步」');
    t.ok(
      (progressive.entries.get('docProps/core.xml')?.toString('utf8') ?? '').includes('学习笔记'),
      '递进报告 docProps 标题/描述应保持学习笔记',
    );

    /* ---------------- 2. 题型分类报告 ---------------- */
    t.section('2. 题型分类报告：只含选中题型且按题型分章');
    const classified = await exportWordDoc(
      t,
      notebook,
      { mode: 'classified', categories: ['choice', 'solution'] },
      'classified',
    );
    if (!classified) return;

    t.eq(classified.result.mode, 'classified', 'classified 模式应回填 mode');
    t.eq(classified.result.categories, ['choice', 'solution'], 'categories 应为实际非空题型（统一顺序）');
    t.eq(classified.result.questions, 7, '分类报告应只含选中题型题目（5 选择 + 2 解答）');
    t.eq(classified.result.skippedUncategorized, 1, '未分类题目数必须通过 skippedUncategorized 告知');
    t.ok(
      classified.result.filename.endsWith('-题型分类报告.docx'),
      `分类报告文件名应为「<笔记名>-题型分类报告.docx」（实际 ${classified.result.filename}）`,
    );
    t.ok(classified.documentText.includes('CATEGORIZED REPORT'), '分类报告封面 eyebrow 应为 CATEGORIZED REPORT');
    t.ok(classified.documentText.includes('选择题 · 解答题'), '封面应显示所选题型标签');
    t.ok(classified.documentText.includes('CATEGORIES'), '封面元数据应含 CATEGORIES');
    t.ok(classified.documentText.includes('REPORT TYPE'), '封面元数据应含 REPORT TYPE');
    t.ok(classified.documentText.includes('题型分类报告'), '封面/文档标题应标识题型分类报告');
    const classifiedCore = classified.entries.get('docProps/core.xml')?.toString('utf8') ?? '';
    t.ok(classifiedCore.includes('ATLAS 题型分类报告'), 'docx 标题应调整为题型分类报告');
    t.ok(classifiedCore.includes('由 ATLAS 自动导出的题型分类报告'), 'docx 描述应调整为题型分类报告');
    t.ok(
      /PAGES(\d+) 页/.test(classified.documentText),
      '分类报告封面 PAGES 应为两遍估算出的真实页数',
    );
    t.ok(!classified.documentText.includes('STUDY REPORT'), '分类报告不应出现 STUDY REPORT');
    t.ok(!classified.documentText.includes('PRACTICE PAPER'), '分类报告不应出现 PRACTICE PAPER');
    t.ok(classified.footerText.includes('無限進步'), '分类报告封面页脚宣传语应为「無限進步」');

    // 选中题型各自成章；未选题型不出章节。
    t.ok(classified.documentText.includes('MULTIPLE CHOICE'), '选择题章节英文标识');
    t.ok(classified.documentText.includes('SOLUTION'), '解答题章节英文标识');
    t.ok(!classified.documentText.includes('FILL IN THE BLANK'), '未选中的填空题不应生成章节');
    t.ok(!classified.documentText.includes('CALCULATION'), '未选中的计算题不应生成章节');
    t.ok(classified.documentText.includes('选择题'), '章节中文标题「选择题」');
    t.ok(classified.documentText.includes('解答题'), '章节中文标题「解答题」');
    t.ok(!classified.documentText.includes('共 0 道题'), '不得生成空白章节');
    t.ok(classified.documentText.includes('笔记精要'), '分类报告应保留笔记精要');
    t.ok(classified.documentText.includes('SENTINEL-NOTE-笔记精要内容'), '笔记精要内容完整保留');

    // 未选中的题目完全不出现在分类报告中。
    t.ok(!classified.documentText.includes(`${SENTINEL}-ANSWER-FILL`), '未选中填空题的答案不应出现');
    t.ok(!classified.documentText.includes(`${SENTINEL}-INLINE-FILL`), '未选中填空题的原文不应出现');
    t.ok(!classified.documentText.includes('计算：'), '未选中计算题的原文不应出现');

    // 信息完整性：答案/步骤/解析/知识点/公式/出处/页码/题号/识别码全部保留。
    for (const expected of [
      `${SENTINEL}-ANSWER-CHOICE`,
      `${SENTINEL}-STEP-CHOICE`,
      `${SENTINEL}-ANALYSIS-CHOICE`,
      `${SENTINEL}-KP-CHOICE`,
      `${SENTINEL}-FORMULA-CHOICE`,
      `${SENTINEL}-SOURCE-CHOICE`,
      `${SENTINEL}-ANSWER-SOLUTION`,
      `${SENTINEL}-STEP-SOLUTION`,
      `${SENTINEL}-KP-SOLUTION`,
      `${SENTINEL}-FORMULA-SOLUTION`,
      `${SENTINEL}-SOURCE-SOLUTION`,
      `${SENTINEL}-ANALYSIS-SOLUTION`,
      `${SENTINEL}-INLINE-SOLUTION`,
    ]) {
      t.ok(classified.documentText.includes(expected), `分类报告应完整保留「${expected}」`);
    }
    t.ok(classified.documentText.includes('第 5 页'), '分类报告每道题仍应显示原始页码');
    t.ok(classified.documentText.includes('题号 2.1'), '分类报告应显示原始题号');
    for (const questionId of ['q-choice-parent', 'q-choice-1', 'q-choice-2', 'q-solution-1']) {
      t.ok(
        classified.documentText.includes(questionCode(questionId)),
        `分类报告应包含题目识别码 ${questionCode(questionId)}`,
      );
    }

    // 题组不拆散：父题与两道小题都出现，且保持原始顺序。
    const parentIndex = classified.documentText.indexOf('已知函数');
    const child1Index = classified.documentText.indexOf('（1）');
    const child2Index = classified.documentText.indexOf('（2）');
    t.ok(parentIndex >= 0 && child1Index > parentIndex && child2Index > child1Index, '同一父题的小题不得拆散且顺序保持');

    // 同页重复题号不得被错误合并：两道题都出现。
    t.ok(classified.documentText.includes('重复题号第一题'), '重复题号第一题应保留');
    t.ok(classified.documentText.includes('重复题号第二题'), '重复题号第二题应保留');

    t.section('2.1 分类报告：空选择 / 无匹配题目抛中文错误 / 空题型不生成章节');
    const invalidOutDir = makeTempDir('atlas-export-modes-invalid-');
    createdOutDirs.push(invalidOutDir);
    await t.throwsAsync(
      () =>
        exportNotebookWord(notebook, {
          dataRoot: DATA_ROOT,
          outDir: invalidOutDir,
          mode: 'classified',
          categories: [],
        }),
      '请至少选择一种题型',
      'categories 为空应抛「请至少选择一种题型」',
    );
    await t.throwsAsync(
      () =>
        exportNotebookWord(notebook, {
          dataRoot: DATA_ROOT,
          outDir: invalidOutDir,
          mode: 'classified',
        }),
      '请至少选择一种题型',
      '缺少 categories 应抛「请至少选择一种题型」',
    );
    const onlyUncertain = clone(notebook);
    onlyUncertain.questions = onlyUncertain.questions.filter((question: any) => question.id === 'q-uncertain');
    await t.throwsAsync(
      () =>
        exportNotebookWord(onlyUncertain, {
          dataRoot: DATA_ROOT,
          outDir: invalidOutDir,
          mode: 'classified',
          categories: ['choice', 'fill'],
        }),
      '所选题型没有匹配的题目',
      '选中题型都没有题目时应抛中文错误',
    );

    const withoutFill = clone(notebook);
    withoutFill.questions = withoutFill.questions.filter((question: any) => question.type !== '填空题');
    const partial = await exportWordDoc(
      t,
      withoutFill,
      { mode: 'classified', categories: ['choice', 'fill'] },
      'classified-empty-category',
    );
    if (partial) {
      t.eq(partial.result.categories, ['choice'], '空题型不应出现在 result.categories');
      t.ok(partial.documentText.includes('MULTIPLE CHOICE'), '非空题型章节仍应生成');
      t.ok(!partial.documentText.includes('FILL IN THE BLANK'), '空题型不得生成空白章节');
    t.eq(partial.result.questions, 5, '只统计实际收入文档的题目');

    // 人工确认覆盖（categoryOverrides）应即时生效：把未确定题指定为选择题后收入分类报告。
    const overridden = await exportWordDoc(
      t,
      notebook,
      { mode: 'classified', categories: ['choice'], categoryOverrides: { 'q-uncertain': 'choice' } },
      'classified-overrides',
    );
    if (overridden) {
      t.eq(overridden.result.questions, 6, '人工确认覆盖后应收入该题（5 + 1）');
      t.eq(overridden.result.skippedUncategorized, 0, '人工确认后不再有未分类题');
      t.ok(overridden.result.categories.includes('choice'), 'categories 应包含 choice');
    }
    }

    /* ---------------- 3. 自主练习试卷 ---------------- */
    t.section('3. 自主练习试卷：无答案泄漏 + 分章 + 答题区');
    const exam = await exportExamDoc(
      t,
      notebook,
      { categories: ['choice', 'fill', 'calc', 'solution'] },
      'exam',
    );
    if (!exam) return;

    t.eq(exam.result.mode, 'exam', '试卷应回填 mode=exam');
    t.eq(exam.result.categories, ['choice', 'fill', 'calc', 'solution'], '试卷 categories 为实际非空题型');
    t.eq(exam.result.questions, 10, '试卷应包含全部已分类题目（10 题），不含未分类题');
    t.eq(exam.result.skippedUncategorized, 1, '试卷 skippedUncategorized 应为 1');
    t.ok(
      exam.result.filename.endsWith('-自主练习试卷.docx'),
      `试卷文件名应为「<笔记名>-自主练习试卷.docx」（实际 ${exam.result.filename}）`,
    );

    // 封面：PRACTICE PAPER / 自主练习试卷 / DOC PAGES / QUESTIONS / CATEGORIES / 無限進步。
    for (const text of [
      'PRACTICE PAPER',
      '自主练习试卷',
      'DOC PAGES',
      'QUESTIONS',
      'CATEGORIES',
      'DATE',
      'SUBJECT',
      'BOOK',
      '选择题 · 填空题 · 计算题 · 解答题',
    ]) {
      t.ok(exam.documentText.includes(text), `试卷封面应包含「${text}」`);
    }
    t.ok(
      /DOC PAGES(\d+) 页/.test(exam.documentText),
      '试卷封面 DOC PAGES 应为两遍估算出的真实页数',
    );
    t.ok(exam.footerText.includes('無限進步'), '试卷封面页脚宣传语应为「無限進步」');
    t.ok(!exam.footerText.includes('记录所见，构建所知。'), '试卷封面不得保留旧宣传语');
    t.ok(!exam.documentText.includes('无限进步'), '不得出现简体「无限进步」');
    t.ok(!exam.documentText.includes('STUDY REPORT'), '试卷不应出现学习报告标识');
    t.ok(!exam.documentText.includes('CATEGORIZED REPORT'), '试卷不应出现分类报告标识');
    const examCore = exam.entries.get('docProps/core.xml')?.toString('utf8') ?? '';
    t.ok(examCore.includes('ATLAS 自主练习试卷'), '试卷 docx 标题应标识自主练习试卷');
    t.ok(examCore.includes('不含答案与解析'), '试卷 docx 描述应说明不含答案与解析');

    // 分章：按统一顺序，每章另起一页（PageBreak 数 >= 章节数 - 1）。
    for (const text of [
      '第一部分　选择题',
      '第二部分　填空题',
      '第三部分　计算题',
      '第四部分　解答题',
      'PART 01',
      'PART 02',
      'PART 03',
      'PART 04',
      'MULTIPLE CHOICE',
      'FILL IN THE BLANK',
      'CALCULATION',
      'SOLUTION',
    ]) {
      t.ok(exam.documentText.includes(text), `试卷应包含章节标识「${text}」`);
    }
    t.ok(!exam.documentText.includes('共 0 道题'), '试卷不得生成空白章节');
    const pageBreakXmlCount = (exam.documentXml.match(/<w:br w:type="page"\/>/g) ?? []).length;
    t.ok(pageBreakXmlCount >= 3, `4 个章节之间应有 PageBreak（实际 ${pageBreakXmlCount}）`);

    // 每道题：来源页码 / 原始题号 / 唯一识别码 / 原图 / 答题区。
    t.ok(exam.documentText.includes('来源页码：第 5 页'), '已知页码应如实显示');
    t.ok(exam.documentText.includes('原始题号：2.1'), '应显示原始题号');
    t.eq(
      (exam.documentText.match(/来源页码：/g) ?? []).length,
      10,
      '每道试卷题目都应显示来源页码（含未知时如实写未知）',
    );
    t.eq(
      (exam.documentText.match(/原始题号：/g) ?? []).length,
      10,
      '每道试卷题目都应显示原始题号',
    );
    t.eq(
      (exam.documentText.match(/唯一识别码：/g) ?? []).length,
      10,
      '每道试卷题目都应显示唯一识别码',
    );
    t.ok(
      exam.documentText.includes('来源页码：未知（原图没有可靠页码）'),
      '未知页码应如实写「未知（原图没有可靠页码）」',
    );
    for (const question of notebook.questions.filter((item: any) => item.id !== 'q-uncertain')) {
      t.ok(
        exam.documentText.includes(`唯一识别码：${questionCode(question.id)}`),
        `试卷应包含题目识别码 ${questionCode(question.id)}`,
      );
    }
    t.ok(exam.documentXml.includes('<w:drawing'), '试卷应嵌入原图');
    const drawingCount = (exam.documentXml.match(/<w:drawing/g) ?? []).length;
    t.ok(drawingCount >= 3, `题目原图 + 封面 Logo 应嵌入（实际 ${drawingCount} 个 drawing）`);

    // 答题区：每题一个标签；选择题只有答案横线（5 题）；其余为点状书写线。
    t.eq(
      (exam.documentText.match(/答题区/g) ?? []).length,
      10,
      '每道试卷题目应有且仅有一个答题区',
    );
    t.eq(
      (exam.documentText.match(/答案：＿＿＿＿＿＿＿＿/g) ?? []).length,
      5,
      '5 道选择题各一条答案横线',
    );
    const expectedDottedLines = notebook.questions
      .filter((question: any) => question.id !== 'q-uncertain')
      .reduce((total: number, question: any) => {
        const category: QuestionCategory =
          question.type === '选择题' ? 'choice' : question.type === '填空题' ? 'fill' : question.type === '计算题' ? 'calc' : 'solution';
        return total + (category === 'choice' ? 0 : specAnswerLines(category, examTextLength(question)));
      }, 0);
    t.eq(
      (exam.documentXml.match(/w:val="dotted"/g) ?? []).length,
      expectedDottedLines,
      `点状书写线数量应等于按题型/长度计算的自适应行数（期望 ${expectedDottedLines}）`,
    );

    // 答案隔离：完整 XML（含页眉页脚）不得出现任何答案侧 SENTINEL 或报告字段标签。
    t.ok(!exam.documentXml.includes(SENTINEL), '试卷任何一个 part 都不得出现答案/步骤/解析/知识点/公式原文');
    for (const label of [
      '【原题】',
      '【解题步骤】',
      '【答案】',
      '【知识点】',
      '【运用公式】',
      '【答案出处】',
      '【解析】',
      '【出处截图】',
    ]) {
      t.ok(!exam.documentText.includes(label), `试卷不得出现报告字段标签「${label}」`);
    }
    t.ok(!exam.documentXml.includes('正确答案'), '试卷 XML 不得出现「正确答案」');
    t.ok(!exam.documentXml.includes('答案：SENTINEL'), '试卷 XML 不得出现题干混入的答案块');
    t.ok(!exam.documentText.includes('如图所示，完成下面的任务。'), '未分类题目不应进入试卷');
    t.ok(!exam.documentText.includes('SENTINEL-NOTE'), '试卷不应包含笔记精要内容');
    t.ok(!exam.documentText.includes('笔记精要'), '试卷不应出现笔记精要章节');

    // 题干/选项/原图提示仍完整。
    t.ok(exam.documentText.includes('已知函数'), '试卷应保留题干文字');
    t.ok(exam.documentText.includes('证明：当'), '试卷应保留清洗后的题干开头（只截掉答案块）');
    t.ok(exam.documentText.includes('A. 1'), '试卷应保留选项');
    // 题组不拆散：选择题父题的两道小题都进入试卷。
    t.eq(
      (exam.documentText.match(/的值是多少？/g) ?? []).length,
      2,
      '同一父题的两道小题都应进入试卷（题组不拆散）',
    );
    t.ok(exam.documentText.includes('重复题号第一题'), '试卷应保留同页重复题号第一题');
    t.ok(exam.documentText.includes('重复题号第二题'), '试卷应保留同页重复题号第二题');
    t.ok(
      exam.documentText.includes('（未识别到题目文字，请参考原图）'),
      '有图无文时应有「请参考原图」提示',
    );
    t.ok(
      exam.documentText.includes('（题目文字与原图都缺失，请回原始笔记查看）'),
      '无图无文时应回原始笔记提示',
    );

    // 公式诊断：与报告同一标准并写 math-check.json。
    t.ok(Boolean(exam.result.math), '试卷应返回 math 诊断');
    const examMath = exam.result.math as NonNullable<typeof exam.result.math>;
    t.ok(examMath.formulas > 0, `试卷应渲染公式（实际 ${examMath.formulas} 条）`);
    t.eq(examMath.degraded, 0, '试卷公式不应降级');
    t.eq(examMath.issues, 0, '试卷不应有 MathIssue');
    t.ok(Boolean(examMath.reportPath), '试卷应写 <docx>.math-check.json');
    if (examMath.reportPath && fs.existsSync(examMath.reportPath)) {
      const report = JSON.parse(fs.readFileSync(examMath.reportPath, 'utf8'));
      t.eq(report.document, 'exam', 'math-check.json 应标识 exam 文档');
      t.eq(report.verification.ok, true, `试卷 DOCX 公式校验应通过（${(report.verification.issues ?? []).join('；')}）`);
      t.eq(report.verification.oMath, report.math.rendered, '试卷 oMath 应等于 IR rendered');
    }

    t.section('3.1 试卷：白名单校验与空结果错误');
    const examInvalidOutDir = makeTempDir('atlas-export-exam-invalid-');
    createdOutDirs.push(examInvalidOutDir);
    await t.throwsAsync(
      () =>
        exportExamPaper(notebook, {
          dataRoot: DATA_ROOT,
          outDir: examInvalidOutDir,
          categories: [],
        }),
      '请至少选择一种题型',
      '试卷 categories 为空应抛「请至少选择一种题型」',
    );
    await t.throwsAsync(
      () =>
        exportExamPaper(onlyUncertain, {
          dataRoot: DATA_ROOT,
          outDir: examInvalidOutDir,
          categories: ['choice', 'fill'],
        }),
      '所选题型没有匹配的题目，未生成试卷',
      '试卷无匹配题目应抛「所选题型没有匹配的题目，未生成试卷」',
    );

    // id 缺失：不得伪造识别码，如实显示「—（缺少题目 ID）」。
    const missingId = clone(notebook);
    delete missingId.questions.find((question: any) => question.id === 'q-fill-1').id;
    const missingIdExam = await exportExamDoc(t, missingId, { categories: ['fill'] }, 'exam-missing-id');
    if (missingIdExam) {
      t.eq(missingIdExam.result.questions, 2, '缺少 id 的题目仍应进入试卷');
      t.ok(
        missingIdExam.documentText.includes('唯一识别码：—（缺少题目 ID）'),
        '缺少题目 ID 时应显示「唯一识别码：—（缺少题目 ID）」',
      );
      t.ok(
        missingIdExam.documentText.includes(`唯一识别码：${questionCode('q-image-only')}`),
        '同一试卷中其它题目的识别码不受影响',
      );
    }

    /* ---------------- 4. 三文档一致性 / 封面区分 ---------------- */
    t.section('4. 三种文档：识别码一致 + 封面互相区分');
    const sharedCodeIds = ['q-choice-parent', 'q-solution-1', 'q-fill-1'];
    for (const questionId of sharedCodeIds) {
      const code = questionCode(questionId);
      t.ok(progressive.documentText.includes(code), `递进报告应含识别码 ${code}`);
      t.ok(exam.documentText.includes(code), `试卷应含识别码 ${code}`);
    }
    // 分类报告包含 choice + solution，不含 fill：前两个识别码必须在。
    t.ok(classified.documentText.includes(questionCode('q-choice-parent')), '分类报告与另两份文档识别码一致（选择）');
    t.ok(classified.documentText.includes(questionCode('q-solution-1')), '分类报告与另两份文档识别码一致（解答）');

    const eyebrows: Array<[string, DocEvidence, string, string[]]> = [
      ['递进报告', progressive, 'STUDY REPORT', ['CATEGORIZED REPORT', 'PRACTICE PAPER']],
      ['分类报告', classified, 'CATEGORIZED REPORT', ['STUDY REPORT', 'PRACTICE PAPER']],
      ['练习试卷', exam, 'PRACTICE PAPER', ['STUDY REPORT', 'CATEGORIZED REPORT']],
    ];
    for (const [label, evidence, ownEyebrow, otherEyebrows] of eyebrows) {
      t.ok(evidence.documentText.includes(ownEyebrow), `${label}封面应有专属标识「${ownEyebrow}」`);
      for (const other of otherEyebrows) {
        t.ok(!evidence.documentText.includes(other), `${label}封面不得出现其它文档标识「${other}」`);
      }
      t.ok(evidence.footerText.includes('無限進步'), `${label}封面页脚都应有「無限進步」`);
    }

    t.note(
      `三种文档导出：progressive ${progressive.result.bytes} bytes / classified ${classified.result.bytes} bytes / exam ${exam.result.bytes} bytes`,
    );
  } finally {
    for (const dir of createdOutDirs) {
      try {
        removeTempDir(dir);
      } catch {
        /* 临时目录清理失败不影响断言 */
      }
    }
  }
}
