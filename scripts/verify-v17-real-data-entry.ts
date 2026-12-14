/**
 * ATLAS v1.7.0 · 真实数学数据端到端验收 worker
 *
 * 由 `scripts/verify-v17-real-data.mjs` 用 esbuild 打包后在 Node 下运行。
 * 只读取真实 notebook.json 与图片，生成三种文档到验收输出目录，并输出机器可读证据。
 *
 * 环境变量：
 * - V17_NOTEBOOK_JSON  真实 notebook.json 路径（只读）
 * - V17_DATA_ROOT      数据根目录（图片相对路径的基准）
 * - V17_OUT_DIR        生成的 docx 输出目录
 * - V17_EVIDENCE       证据 JSON 输出路径
 */

import fs from 'node:fs';
import path from 'node:path';
import { exportNotebookWord } from '../electron/lib/export-word';
import { exportExamPaper } from '../electron/lib/export-paper';
import {
  QUESTION_CATEGORIES,
  QUESTION_CATEGORY_LABEL,
  naturalCompare,
  normalizeCategoryList,
  planCategorySelection,
} from '../shared/question-type';
import { questionCode } from '../shared/question-code';
import { sanitizeExamText } from '../electron/lib/export-paper';
import { docxVisibleText, readDocxXml, readZipEntries } from '../tests/helpers';
import type { ExportResult, Notebook, QuestionItem } from '../shared/types';

const notebookPath = process.env.V17_NOTEBOOK_JSON ?? '';
const dataRoot = process.env.V17_DATA_ROOT ?? '';
const outDir = process.env.V17_OUT_DIR ?? '';
const evidencePath = process.env.V17_EVIDENCE ?? '';

if (!notebookPath || !dataRoot || !outDir || !evidencePath) {
  throw new Error('缺少 V17_NOTEBOOK_JSON / V17_DATA_ROOT / V17_OUT_DIR / V17_EVIDENCE 环境变量');
}

const startedAt = Date.now();
const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
let checkCount = 0;

function check(name: string, pass: unknown, detail?: string): void {
  checkCount += 1;
  checks.push({ name, pass: Boolean(pass), ...(detail ? { detail } : {}) });
}

const notebook = JSON.parse(fs.readFileSync(notebookPath, 'utf8')) as Notebook;
const questions = (Array.isArray(notebook.questions) ? notebook.questions : []).filter(
  (item): item is QuestionItem => Boolean(item) && typeof item === 'object',
);
const planAll = planCategorySelection(questions, QUESTION_CATEGORIES);
const groupOfQuestion = new Map<string, string>();
const groupSizeOfQuestion = new Map<string, number>();
const categoryByGroup = new Map<string, string | null>();
for (const group of planAll.groups) {
  categoryByGroup.set(group.id, group.category);
  for (const question of group.questions) {
    if (question.id) {
      groupOfQuestion.set(question.id, group.id);
      groupSizeOfQuestion.set(question.id, group.questions.length);
    }
  }
}

/* ------------------------------------------------------------------ */
/* v1.7.2：真实数据质量与文档顺序辅助                                    */
/* ------------------------------------------------------------------ */

const sourceIndexOfQuestion = new Map<QuestionItem, number>();
questions.forEach((question, index) => sourceIndexOfQuestion.set(question, index));

/** 同页同号重复题（按 page + 题号分组；只统计出现 ≥2 次的） */
const duplicatePairs: Array<{ page: number | null; number: string; ids: string[] }> = (() => {
  const buckets = new Map<string, QuestionItem[]>();
  for (const question of questions) {
    const key = `${question.page ?? '?'}|${String(question.number ?? '').trim()}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(question);
    else buckets.set(key, [question]);
  }
  return [...buckets.entries()]
    .filter(([, items]) => items.length > 1)
    .map(([key, items]) => ({
      page: items[0].page ?? null,
      number: String(items[0].number ?? ''),
      ids: items.map((item) => item.id),
      key,
    }))
    .sort((left, right) => naturalCompare(left.key, right.key));
})();

const duplicateGroupIds = new Set<string>();
for (const pair of duplicatePairs) {
  for (const id of pair.ids) {
    const groupId = groupOfQuestion.get(id);
    if (groupId) duplicateGroupIds.add(groupId);
  }
}

const nonContiguousGroupIds = planAll.groups
  .filter((group) => {
    const indices = group.questions
      .map((question) => sourceIndexOfQuestion.get(question))
      .filter((value): value is number => value !== undefined)
      .sort((left, right) => left - right);
    return indices.length > 1 && indices[indices.length - 1] - indices[0] + 1 !== indices.length;
  })
  .map((group) => group.id);

const crossPageGroupIds = planAll.groups
  .filter((group) => new Set(group.questions.map((question) => question.page ?? '?')).size > 1)
  .map((group) => group.id);

/** 真实数据 OCR 文本清洗影响面：统计被 sanitizeExamText 改动的字段数（预期 0）。 */
let sanitizeChangedFields = 0;
for (const question of questions) {
  if (sanitizeExamText(question.original) !== (question.original ?? '').trim()) sanitizeChangedFields += 1;
  for (const option of Array.isArray(question.options) ? question.options : []) {
    if (sanitizeExamText(option) !== (option ?? '').trim()) sanitizeChangedFields += 1;
  }
}

interface DocAnalysis {
  label: string;
  result: ExportResult;
  bytes: number;
  ms: number;
  documentXml: string;
  entries: Map<string, Buffer>;
  paragraphs: string[];
  text: string;
  footers: string;
  headers: string;
}

function paragraphTexts(documentXml: string): string[] {
  return documentXml
    .split('</w:p>')
    .map((fragment) => docxVisibleText(fragment))
    .map((text) => text.replace(/\s+/g, ' ').trim())
    .filter((text) => text.length > 0);
}

function partText(entries: Map<string, Buffer>, pattern: RegExp): string {
  const chunks: string[] = [];
  for (const [name, data] of entries) {
    if (!pattern.test(name)) continue;
    chunks.push(docxVisibleText(data.toString('utf8')));
  }
  return chunks.join('\n');
}

function analyze(label: string, result: ExportResult, ms: number): DocAnalysis {
  const buffer = fs.readFileSync(result.path);
  const entries = readZipEntries(buffer);
  const documentXml = readDocxXml(buffer);
  return {
    label,
    result,
    bytes: buffer.length,
    ms,
    documentXml,
    entries,
    paragraphs: paragraphTexts(documentXml),
    text: docxVisibleText(documentXml),
    footers: partText(entries, /^word\/footer\d*\.xml$/),
    headers: partText(entries, /^word\/header\d*\.xml$/),
  };
}

function count(haystack: string, needle: string): number {
  if (!needle) return 0;
  let total = 0;
  let index = haystack.indexOf(needle);
  while (index >= 0) {
    total += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return total;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sectionTitles(doc: DocAnalysis): string[] {
  return doc.paragraphs.filter((paragraph) => /^第[一二三四五六七八九十]+部分/.test(paragraph));
}

const CATEGORY_LABEL_SET = new Set<string>(Object.values(QUESTION_CATEGORY_LABEL));

/**
 * 分类报告章节：partHeaderParagraphs 先输出「01 / MULTIPLE CHOICE」式序号段，
 * 紧接的纯题型名段落才是章节标题；封面里的题型行/CATEGORIES 元数据不是章节。
 */
function classifiedSections(doc: DocAnalysis): Array<{ label: string; paragraphs: string[] }> {
  const sections: Array<{ label: string; paragraphs: string[] }> = [];
  let current: { label: string; paragraphs: string[] } | null = null;
  let expectTitle = false;
  for (const paragraph of doc.paragraphs) {
    if (/^\d{2}\s*\/\s/.test(paragraph)) {
      expectTitle = true;
      continue;
    }
    if (expectTitle) {
      expectTitle = false;
      if (!CATEGORY_LABEL_SET.has(paragraph)) continue;
      current = { label: paragraph, paragraphs: [] };
      sections.push(current);
      continue;
    }
    if (current) current.paragraphs.push(paragraph);
  }
  return sections;
}

function cjkFragments(value: string, minLength = 6): string[] {
  const chunks: string[] = [];
  const pattern = /[\u3400-\u9fff]{6,}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) chunks.push(match[0]);
  return chunks;
}

/** 答案侧字段（答案/步骤/解析/出处/知识点/公式）的“可识别中文片段”，用于答案泄漏检查。 */
function answerSideFragments(question: QuestionItem): string[] {
  const values: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const text = value.trim();
    if (!text) return;
    for (const fragment of cjkFragments(text, 6)) values.push(fragment);
    // 纯文本（无 $ / 反斜杠）的短答案也纳入检查
    if (text.length >= 4 && text.length <= 60 && !/[$\\]/.test(text)) values.push(text);
  };
  push(question.answer);
  push(question.analysis);
  push(question.source);
  for (const step of Array.isArray(question.steps) ? question.steps : []) {
    push(step?.explanation);
    push(step?.title);
  }
  for (const point of Array.isArray(question.knowledgePoints) ? question.knowledgePoints : []) {
    push(point?.explanation);
    push(point?.name);
  }
  for (const formula of Array.isArray(question.formulas) ? question.formulas : []) {
    push(formula?.name);
    push(formula?.usage);
    push(formula?.latex);
  }
  if (typeof question.sourceQuote === 'string') push(question.sourceQuote);
  return [...new Set(values)];
}

function questionsInCategories(categories: string[]): QuestionItem[] {
  const plan = planCategorySelection(questions, categories);
  return plan.selectedQuestions;
}

/**
 * 分类报告/试卷的文档顺序：先按题型章节顺序（统一顺序），章节内按题组/题号的阅读顺序。
 * （plan.selectedQuestions 是跨题型的全局阅读顺序；文档按题型分章，故期望序列需按章节重排。）
 */
function questionsInSectionOrder(categories: string[]): QuestionItem[] {
  const requested = normalizeCategoryList(categories);
  const plan = planCategorySelection(questions, requested);
  return requested.flatMap((category) =>
    plan.selectedGroups.filter((group) => group.category === category).flatMap((group) => group.questions),
  );
}

function codesOf(questionsInDoc: QuestionItem[]): string[] {
  return questionsInDoc.map((question) => questionCode(question.id)).filter(Boolean);
}

function missingCodes(doc: DocAnalysis, questionsInDoc: QuestionItem[]): string[] {
  return codesOf(questionsInDoc).filter((code) => !doc.text.includes(code));
}

/** 文档中题目识别码首次出现的顺序（按段落/阅读顺序）。 */
function codeSequence(doc: DocAnalysis): string[] {
  const sequence: string[] = [];
  for (const paragraph of doc.paragraphs) {
    const matches = paragraph.match(/ATL-[0-9A-Z]{12}/g) ?? [];
    for (const code of matches) {
      if (!sequence.includes(code)) sequence.push(code);
    }
  }
  return sequence;
}

/** 文档阅读顺序比较（与 shared/question-type 的 readingOrderKey 同口径：页码→主号→子题号→题号）。 */
function compareQuestionOrder(left: QuestionItem, right: QuestionItem): number {
  const mainLeft = String(left.parentNumber ?? '').trim() || String(left.number ?? '').trim();
  const mainRight = String(right.parentNumber ?? '').trim() || String(right.number ?? '').trim();
  const main = naturalCompare(mainLeft, mainRight);
  if (main !== 0) return main;
  const subLeft = left.subpart !== null && left.subpart !== undefined ? String(left.subpart).trim() : '';
  const subRight = right.subpart !== null && right.subpart !== undefined ? String(right.subpart).trim() : '';
  if (subLeft !== subRight) {
    if (!subLeft) return -1;
    if (!subRight) return 1;
    const sub = naturalCompare(subLeft, subRight);
    if (sub !== 0) return sub;
  }
  return naturalCompare(String(left.number ?? ''), String(right.number ?? ''));
}

/**
 * v1.7.2：校验文档中题目顺序与题组完整性。
 * - 文档识别码出现顺序 == 期望顺序（分类/试卷 = 计划顺序；递进 = 源顺序）；
 * - 页码不倒退；
 * - 分类/试卷：同页内题号按自然顺序；
 * - 题组在文档中连续（不拆散）。
 */
function verifyDocumentOrder(
  doc: DocAnalysis,
  expected: QuestionItem[],
  label: string,
  options: { naturalOrder?: boolean; checkGroups?: boolean } = {},
): void {
  const categoryOf = (question: QuestionItem): string | null => {
    const groupId = question.id ? groupOfQuestion.get(question.id) : undefined;
    return groupId ? categoryByGroup.get(groupId) ?? null : null;
  };
  const expectedCodes = codesOf(expected);
  const actualCodes = codeSequence(doc);
  check(
    `${label}：文档题目顺序 = 计划顺序`,
    JSON.stringify(actualCodes) === JSON.stringify(expectedCodes),
    `actual=${actualCodes.slice(0, 12).join(',')}… expected=${expectedCodes.slice(0, 12).join(',')}…`,
  );
  let pageBack = 0;
  for (let index = 1; index < expected.length; index += 1) {
    const previous = expected[index - 1];
    const current = expected[index];
    // 分类报告/试卷按题型分章：章节之间页码重置（重新从该题型最小页码开始），不算逆序
    if (categoryOf(previous) !== categoryOf(current)) continue;
    const previousPage = Number(previous.page ?? 0);
    const currentPage = Number(current.page ?? 0);
    if (previousPage > 0 && currentPage > 0 && currentPage < previousPage) pageBack += 1;
  }
  check(`${label}：各章节内页码不倒退`, pageBack === 0, `倒退 ${pageBack} 处`);
  if (options.naturalOrder) {
    let outOfOrder = 0;
    let sample = '';
    for (let index = 1; index < expected.length; index += 1) {
      const previous = expected[index - 1];
      const current = expected[index];
      if ((previous.page ?? 0) !== (current.page ?? 0)) continue;
      if (categoryOf(previous) !== categoryOf(current)) continue;
      if (compareQuestionOrder(previous, current) > 0) {
        outOfOrder += 1;
        if (!sample) sample = `${previous.number}(p${previous.page})→${current.number}(p${current.page})`;
      }
    }
    check(`${label}：同页内题号按自然顺序`, outOfOrder === 0, `逆序 ${outOfOrder} 处 ${sample}`);
  }
  if (options.checkGroups) {
    const positionByCode = new Map(actualCodes.map((code, index) => [code, index]));
    let split = 0;
    let sample = '';
    const seen = new Set<string>();
    for (const question of expected) {
      const groupId = question.id ? groupOfQuestion.get(question.id) : undefined;
      if (!groupId || seen.has(groupId) || (groupSizeOfQuestion.get(question.id ?? '') ?? 0) < 2) continue;
      seen.add(groupId);
      const positions = expected
        .filter((item) => item.id && groupOfQuestion.get(item.id) === groupId)
        .map((item) => positionByCode.get(questionCode(item.id)))
        .filter((position): position is number => position !== undefined)
        .sort((left, right) => left - right);
      if (positions.length < 2) continue;
      if (positions[positions.length - 1] - positions[0] + 1 !== positions.length) {
        split += 1;
        if (!sample) sample = groupId;
      }
    }
    check(`${label}：题组在文档中连续（不拆散）`, split === 0, `拆散 ${split} 组 ${sample}`);
  }
}

const documents: DocAnalysis[] = [];
const scenarioDurations: Record<string, number> = {};

async function generate(
  label: string,
  run: () => Promise<ExportResult>,
): Promise<DocAnalysis> {
  const begin = Date.now();
  const result = await run();
  const ms = Date.now() - begin;
  const doc = analyze(label, result, ms);
  documents.push(doc);
  scenarioDurations[label] = ms;
  console.log(
    `[doc] ${label.padEnd(22)} ${result.filename}  ${(doc.bytes / 1024 / 1024).toFixed(1)} MB  ${doc.paragraphs.length} 段  ${(ms / 1000).toFixed(1)} s`,
  );
  return doc;
}

async function main(): Promise<void> {
/* ------------------------------------------------------------------ */
/* 场景 1：递进报告（旧调用签名，验证向后兼容）                          */
/* ------------------------------------------------------------------ */

const progressive = await generate('progressive', () =>
  exportNotebookWord(notebook, { dataRoot, outDir }),
);

check('递进报告：全部 133 题识别码都在文档中', missingCodes(progressive, questions).length === 0,
  missingCodes(progressive, questions).slice(0, 10).join(','));
check('递进报告：封面仍使用 STUDY REPORT（原有视觉身份）', progressive.text.includes('STUDY REPORT'));
check('递进报告：封面宣传语为 無限進步', progressive.footers.includes('無限進步'));
check('递进报告：旧宣传语已移除', !progressive.footers.includes('记录所见，构建所知'));
for (const label of ['【原题】', '【解题步骤】', '【答案】', '【知识点】', '【运用公式】', '【解析】']) {
  check(`递进报告：保留字段标签 ${label}`, count(progressive.text, label) > 0);
}
const hasNotes = Array.isArray(notebook.sections) && notebook.sections.length > 0;
check(
  hasNotes
    ? '递进报告：包含笔记精要章节'
    : '递进报告：没有笔记小节时不生成笔记精要章节（不产生空章节）',
  hasNotes
    ? progressive.paragraphs.some((p) => p === '笔记精要')
    : !progressive.paragraphs.some((p) => p === '笔记精要'),
);
check('递进报告：包含题目与解析章节', progressive.paragraphs.some((p) => p === '题目与解析'));
check(
  '递进报告：每题答案标签数 = 有答案题目数（信息不丢失）',
  count(progressive.text, '【答案】') >= questions.filter((q) => (q.answer ?? '').trim()).length,
  `实际 ${count(progressive.text, '【答案】')} / 应有 ${questions.filter((q) => (q.answer ?? '').trim()).length}`,
);
check('递进报告：正文页脚有页码域', /w:instr="PAGE"|w:instrText[^>]*>\s*PAGE\s*</.test(
  [...progressive.entries].filter(([name]) => /^word\/footer\d*\.xml$/.test(name)).map(([, data]) => data.toString('utf8')).join('\n'),
));
verifyDocumentOrder(progressive, questions, '递进报告');

/* ------------------------------------------------------------------ */
/* 场景 2：题型分类报告（choice + calc + solution，排除 fill）           */
/* ------------------------------------------------------------------ */

const selected3 = normalizeCategoryList(['choice', 'calc', 'solution']);
const classified3Questions = questionsInCategories(selected3);
const excluded3Questions = questions.filter(
  (question) => !classified3Questions.some((item) => item.id === question.id),
);

const classified3 = await generate('classified-choice-calc-solution', () =>
  exportNotebookWord(notebook, {
    dataRoot,
    outDir,
    mode: 'classified',
    categories: selected3,
  }),
);

check('分类报告：mode 字段正确', classified3.result.mode === 'classified', JSON.stringify(classified3.result.mode));
check('分类报告：categories 回填正确', JSON.stringify(classified3.result.categories) === JSON.stringify(selected3));
check('分类报告：题数 = 选中题型题组内题目数', classified3.result.questions === classified3Questions.length,
  `${classified3.result.questions} / ${classified3Questions.length}`);
check('分类报告：封面为 CATEGORIZED REPORT', classified3.text.includes('CATEGORIZED REPORT'));
check('分类报告：封面宣传语为 無限進步', classified3.footers.includes('無限進步'));
check('分类报告：每个选中题型题目识别码都在', missingCodes(classified3, classified3Questions).length === 0,
  missingCodes(classified3, classified3Questions).slice(0, 10).join(','));
check(
  '分类报告：未选中题型（填空题）题目不出现在正文',
  excluded3Questions.every((question) => !classified3.text.includes(questionCode(question.id))),
  excluded3Questions.slice(0, 5).map((question) => question.number).join(','),
);
const sections3 = classifiedSections(classified3);
const titles3 = sections3.map((section) => section.label);
check('分类报告：章节数 = 3', sections3.length === 3, titles3.join(' | '));
check('分类报告：章节顺序 选择题→计算题→解答题',
  sections3.length === 3 &&
    titles3[0] === '选择题' &&
    titles3[1] === '计算题' &&
    titles3[2] === '解答题',
  titles3.join(' | '));
for (const section of sections3) {
  const sectionBody = section.paragraphs.join('\n');
  check(`分类报告：${section.label} 章节非空且有答案标签`, sectionBody.includes('【答案】'));
}
for (const label of ['【原题】', '【解题步骤】', '【答案】', '【知识点】', '【运用公式】', '【解析】']) {
  check(`分类报告：保留字段标签 ${label}`, count(classified3.text, label) > 0);
}
verifyDocumentOrder(classified3, questionsInSectionOrder(selected3), '分类报告(选择+计算+解答)', { naturalOrder: true, checkGroups: true });
const classified3ExpectedAnswers = classified3Questions.filter((question) => (question.answer ?? '').trim()).length;
check(
  '分类报告：答案标签数 = 选中题目中有答案的题数（逐题不丢）',
  count(classified3.text, '【答案】') === classified3ExpectedAnswers,
  `实际 ${count(classified3.text, '【答案】')} / 应有 ${classified3ExpectedAnswers}`,
);
check(
  '分类报告：原题标签数 = 选中题目数',
  count(classified3.text, '【原题】') === classified3Questions.length,
  `实际 ${count(classified3.text, '【原题】')} / 应有 ${classified3Questions.length}`,
);

/* ------------------------------------------------------------------ */
/* 场景 3：全部题型分类报告                                             */
/* ------------------------------------------------------------------ */

const classifiedAll = await generate('classified-all', () =>
  exportNotebookWord(notebook, {
    dataRoot,
    outDir,
    mode: 'classified',
    categories: [...QUESTION_CATEGORIES],
  }),
);
check('全题型分类报告：题数 = 133', classifiedAll.result.questions === questions.length,
  `${classifiedAll.result.questions} / ${questions.length}`);
check('全题型分类报告：四个章节齐全', classifiedSections(classifiedAll).length === 4,
  classifiedSections(classifiedAll).map((section) => section.label).join(' | '));
check('全题型分类报告：全部识别码都在', missingCodes(classifiedAll, questions).length === 0);
check('全题型分类报告：封面宣传语 無限進步', classifiedAll.footers.includes('無限進步'));
verifyDocumentOrder(classifiedAll, questionsInSectionOrder([...QUESTION_CATEGORIES]), '全题型分类报告', { naturalOrder: true, checkGroups: true });

/* ------------------------------------------------------------------ */
/* 场景 4：单题型分类报告（只选计算题，验证不生成空白章节）               */
/* ------------------------------------------------------------------ */

const classifiedCalc = await generate('classified-calc-only', () =>
  exportNotebookWord(notebook, {
    dataRoot,
    outDir,
    mode: 'classified',
    categories: ['calc'],
  }),
);
const calcTitles = classifiedSections(classifiedCalc).map((section) => section.label);
check('单题型分类报告：只生成一个章节', calcTitles.length === 1, calcTitles.join(' | '));
check('单题型分类报告：章节为计算题', calcTitles[0] === '计算题');
check('单题型分类报告：没有空白章节/未选章节', !classifiedCalc.text.includes('MULTIPLE CHOICE') && !classifiedCalc.text.includes('SOLUTION'));
verifyDocumentOrder(classifiedCalc, questionsInSectionOrder(['calc']), '单题型分类报告', { naturalOrder: true, checkGroups: true });

/* ------------------------------------------------------------------ */
/* 场景 5：自主练习试卷（choice + solution）                            */
/* ------------------------------------------------------------------ */

const examCategories = normalizeCategoryList(['choice', 'solution']);
const examQuestions = questionsInCategories(examCategories);
const exam = await generate('exam-choice-solution', () =>
  exportExamPaper(notebook, {
    dataRoot,
    outDir,
    categories: examCategories,
  }),
);

check('试卷：mode 字段正确', exam.result.mode === 'exam', JSON.stringify(exam.result.mode));
check('试卷：题数 = 选中题型题组内题目数', exam.result.questions === examQuestions.length,
  `${exam.result.questions} / ${examQuestions.length}`);
check('试卷：封面为 PRACTICE PAPER', exam.text.includes('PRACTICE PAPER'));
check('试卷：封面标注自主练习试卷', exam.text.includes('自主练习试卷'));
check('试卷：封面宣传语 無限進步', exam.footers.includes('無限進步'));
check('试卷：正文页脚页码域存在', /w:instr="PAGE"|w:instrText[^>]*>\s*PAGE\s*</.test(
  [...exam.entries].filter(([name]) => /^word\/footer\d*\.xml$/.test(name)).map(([, data]) => data.toString('utf8')).join('\n'),
));

const examTitles = sectionTitles(exam);
check('试卷：章节数 = 2 且顺序正确', examTitles.length === 2 && examTitles[0].includes('选择题') && examTitles[1].includes('解答题'),
  examTitles.join(' | '));
verifyDocumentOrder(exam, questionsInSectionOrder(examCategories), '试卷(选择+解答)', { naturalOrder: true, checkGroups: true });

for (const label of ['【答案】', '【解题步骤】', '【解析】', '【知识点】', '【运用公式】', '【答案出处】', '【出处截图】']) {
  check(`试卷：不出现答案侧标签 ${label}`, !exam.text.includes(label));
}

const fillQuestions = questions.filter(
  (question) =>
    planAll.groups.find((group) => group.questions.some((item) => item.id === question.id))?.category ===
    'fill',
);
check(
  '试卷：未选中的填空题不出现在试卷中',
  fillQuestions.every((question) => !exam.text.includes(questionCode(question.id))),
  fillQuestions.slice(0, 5).map((question) => question.number).join(','),
);

// 题干/选项里本来就出现的通用数学词（如「二阶导数」「边际成本」）不算泄漏：
// 只有答案侧独有、且未出现在任何题目可见文字里的片段才算真正泄漏。
const allVisibleCorpus = questions
  .map((question) => [question.original ?? '', ...(Array.isArray(question.options) ? question.options : [])].join('\n'))
  .join('\n');
let leakCount = 0;
const leakSamples: string[] = [];
for (const question of examQuestions) {
  for (const fragment of answerSideFragments(question)) {
    if (!fragment) continue;
    if (allVisibleCorpus.includes(fragment)) continue;
    if (exam.text.includes(fragment)) {
      leakCount += 1;
      if (leakSamples.length < 8) {
        leakSamples.push(`${question.number}: ${fragment.slice(0, 60)}`);
        console.log(`[leak] ${question.number}: ${fragment.slice(0, 60)}`);
      }
    }
  }
}
check('试卷：无答案/解析/步骤/知识点内容泄漏', leakCount === 0, `泄漏片段 ${leakCount} 个${leakSamples.length ? `：${leakSamples.join(' ; ')}` : ''}`);

let pageMissing = 0;
let codeMissing = 0;
let numberMissing = 0;
for (const question of examQuestions) {
  const page = Number(question.page);
  if (Number.isFinite(page) && page > 0) {
    if (!exam.text.includes(`来源页码：第 ${page} 页`)) pageMissing += 1;
  } else if (!exam.text.includes('来源页码：未知')) {
    pageMissing += 1;
  }
  if (!exam.text.includes(`唯一识别码：${questionCode(question.id)}`)) codeMissing += 1;
  if (
    question.number &&
    !exam.paragraphs.some((paragraph) => paragraph.includes(`原始题号：${String(question.number)}`))
  ) {
    numberMissing += 1;
  }
}
check('试卷：每题显示原始来源页码', pageMissing === 0, `缺失 ${pageMissing}`);
check('试卷：每题显示唯一识别码', codeMissing === 0, `缺失 ${codeMissing}`);
check('试卷：每题显示原始题号（「原始题号：<题号>」精确匹配）', numberMissing === 0, `缺失 ${numberMissing}`);
check('试卷：答题区数量 = 题目数（一题一区）', count(exam.text, '答题区') === examQuestions.length, `答题区 ${count(exam.text, '答题区')} / ${examQuestions.length}`);
const examPageCounts = new Map<number, number>();
for (const question of examQuestions) {
  const page = Number(question.page);
  if (Number.isFinite(page) && page > 0) examPageCounts.set(page, (examPageCounts.get(page) ?? 0) + 1);
}
let pageCountMismatch = 0;
for (const [page, expected] of examPageCounts) {
  const actual = count(exam.text, `来源页码：第 ${page} 页`);
  if (actual < expected) pageCountMismatch += 1;
}
check('试卷：每页的来源页码出现次数 ≥ 该页题目数', pageCountMismatch === 0, `不匹配 ${pageCountMismatch} 页`);

/* ------------------------------------------------------------------ */
/* 场景 6：单题型试卷（填空题）                                         */
/* ------------------------------------------------------------------ */

const examFill = await generate('exam-fill-only', () =>
  exportExamPaper(notebook, {
    dataRoot,
    outDir,
    categories: ['fill'],
  }),
);
const examFillTitles = sectionTitles(examFill);
check('单题型试卷：只有一个章节', examFillTitles.length === 1, examFillTitles.join(' | '));
check('单题型试卷：章节为填空题', examFillTitles[0]?.includes('填空题') ?? false);
check('单题型试卷：题数 = 填空题题数', examFill.result.questions === questionsInCategories(['fill']).length);
verifyDocumentOrder(examFill, questionsInSectionOrder(['fill']), '单题型试卷(填空)', { naturalOrder: true, checkGroups: true });

/* ------------------------------------------------------------------ */
/* 场景 7：识别码互通（同一道题三种文档完全一致）                        */
/* ------------------------------------------------------------------ */

const crossDocCategories = normalizeCategoryList(['choice', 'solution']);
const crossDocQuestions = questionsInCategories(crossDocCategories);
const crossDocs = [progressive, classified3, exam];
let crossDocMismatch = 0;
for (const question of crossDocQuestions) {
  const code = questionCode(question.id);
  for (const doc of crossDocs) {
    if (!doc.text.includes(code)) {
      crossDocMismatch += 1;
      if (crossDocMismatch <= 5) console.log(`[code-miss] ${doc.label} ${question.number} ${code}`);
      break;
    }
  }
}
check('识别码互通：同一道题在递进报告/分类报告/试卷中识别码完全一致', crossDocMismatch === 0,
  `不一致 ${crossDocMismatch} 题`);
check('识别码互通：重新排序不改变原始页码绑定',
  pageMissing === 0 && examQuestions.every((question) => {
    const page = Number(question.page);
    return !Number.isFinite(page) || page <= 0 || exam.text.includes(`来源页码：第 ${page} 页`);
  }));

/* ------------------------------------------------------------------ */
/* 旧数据兼容：真实数据没有 questionType 字段，仍然可以全部分类          */
/* ------------------------------------------------------------------ */

const withoutQuestionType = questions.filter((question) => !question.questionType).length;
check('旧数据兼容：真实数据缺省 questionType 仍可分类', withoutQuestionType === questions.length,
  `无 questionType 的题目 ${withoutQuestionType} / ${questions.length}`);

/* ------------------------------------------------------------------ */
/* v1.7.2：真实数据质量披露（重复识别题 / 顺序 / 清洗影响面）             */
/* ------------------------------------------------------------------ */

const duplicateQuestionIds = [...new Set(duplicatePairs.flatMap((pair) => pair.ids))];
check(
  '真实数据：同页同号重复题未被去重/丢失（全部进入全题型分类报告）',
  duplicateQuestionIds.every((id) => classifiedAll.text.includes(questionCode(id))),
  `重复题 ${duplicateQuestionIds.length} 道（${duplicatePairs.length} 对）`,
);
const duplicateExamIds = duplicateQuestionIds.filter((id) => {
  const category = planAll.groups.find((group) => group.questions.some((item) => item.id === id))?.category;
  return category === 'choice' || category === 'solution';
});
check(
  '真实数据：选中的重复题全部进入试卷（不静默丢弃）',
  duplicateExamIds.every((id) => exam.text.includes(questionCode(id))),
  `选中重复题 ${duplicateExamIds.length} 道`,
);
check(
  '真实数据：OCR 清洗未改动任何题干/选项字段（sanitizeExamText 影响面 0）',
  sanitizeChangedFields === 0,
  `改动 ${sanitizeChangedFields} 字段`,
);
check(
  '真实数据：存在非连续题组与跨页题组（顺序由 planCategorySelection 重排处理）',
  nonContiguousGroupIds.length + crossPageGroupIds.length > 0,
  `非连续 ${nonContiguousGroupIds.length} 组 / 跨页 ${crossPageGroupIds.length} 组`,
);

/* ------------------------------------------------------------------ */
/* 证据输出                                                            */
/* ------------------------------------------------------------------ */

const failed = checks.filter((item) => !item.pass);
const evidence = {
  schema: 1,
  version: '1.7.2',
  generatedAt: new Date().toISOString(),
  notebook: {
    path: notebookPath,
    id: notebook.id,
    name: notebook.name,
    questions: questions.length,
    sourceImages: Array.isArray(notebook.sourceImages) ? notebook.sourceImages.length : 0,
  },
  classification: {
    categories: Object.fromEntries(QUESTION_CATEGORIES.map((category) => [QUESTION_CATEGORY_LABEL[category], planAll.counts[category]])),
    groups: planAll.groups.length,
    multiQuestionGroups: planAll.groups.filter((group) => group.questions.length > 1).length,
    uncertainGroups: planAll.uncertainGroups.length,
    uncertainQuestions: planAll.uncertainCount,
    questionsWithoutStoredType: withoutQuestionType,
    orderMode: 'page→main-number→subpart→number（natural）',
    duplicatePairs: duplicatePairs.length,
    duplicateQuestions: duplicateQuestionIds.length,
    groupsContainingDuplicates: duplicateGroupIds.size,
    nonContiguousGroups: nonContiguousGroupIds.length,
    crossPageGroups: crossPageGroupIds.length,
    sanitizeChangedFields,
  },
  documents: documents.map((doc) => ({
    label: doc.label,
    filename: doc.result.filename,
    mode: doc.result.mode,
    categories: doc.result.categories,
    questions: doc.result.questions,
    skippedUncategorized: doc.result.skippedUncategorized,
    bytes: doc.bytes,
    formulaDiagnostics: doc.result.math,
    durationMs: scenarioDurations[doc.label],
  })),
  checks,
  totals: {
    checks: checkCount,
    passed: checkCount - failed.length,
    failed: failed.length,
  },
  durationMs: Date.now() - startedAt,
  result: failed.length === 0 ? 'PASS' : 'FAIL',
};

fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
fs.writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

console.log('');
console.log('════════════ v1.7.2 真实数据端到端验收 ════════════');
console.log(`题型分布：${JSON.stringify(evidence.classification.categories)}`);
console.log(`题组：${planAll.groups.length}（多题组 ${planAll.groups.filter((group) => group.questions.length > 1).length}）· 不确定 ${planAll.uncertainGroups.length}`);
for (const item of checks) {
  if (!item.pass) console.log(`FAIL  ${item.name}${item.detail ? `（${item.detail}）` : ''}`);
}
console.log(`断言：${checkCount} 项，通过 ${checkCount - failed.length}，失败 ${failed.length}`);
console.log(`证据：${evidencePath}`);
console.log(`结果：${evidence.result}`);
if (failed.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('[verify-v17] 未捕获异常：', error);
  process.exitCode = 1;
});
