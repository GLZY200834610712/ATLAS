#!/usr/bin/env node
/**
 * ATLAS v1.7.0 · 数学报告方式 / 题型分类报告 / 自主练习试卷 真机 UI 冒烟（无 API）
 *
 * 用打包后的 ATLAS.exe（默认 E:\ATLAS\01-程序\ATLAS\ATLAS.exe）+ Playwright Electron 驱动：
 * 1. importDemo 得到数学示例笔记（2 道解答题）；
 * 2. 「生成报告」→ 选择「题型分类报告」→ 生成分类报告；
 * 3. 「试卷模式」→ 生成自主练习试卷；
 * 4. 「生成报告」→ 递进报告（默认）→ 生成原有递进报告；
 * 5. 校验：空题型禁用生成、取消不生成、生成中的加载/禁用、三份 docx 的封面/字段/答案隔离/识别码。
 *
 * 用法：
 *   $node scripts/smoke-v17-report-ui.mjs
 * 环境变量：ATLAS_SMOKE_EXE 可覆盖 exe 路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const APP_EXE = process.env.ATLAS_SMOKE_EXE || 'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe';
const SMOKE_ROOT = path.join(ROOT, '.v17-smoke-root');
const EVIDENCE_DIR = 'E:\\ATLAS\\09-技术文档\\验收v1.7';
const EVIDENCE = path.join(EVIDENCE_DIR, 'ui-smoke-evidence.json');
const SHOT_DIR = path.join(EVIDENCE_DIR, '预览');
const COPY_DIR = path.join(EVIDENCE_DIR, 'ui-文档');
const NOTEBOOK_NAME = '高等数学 · 导数与立体几何';
const UNCERTAIN_ID = 'v17-uncertain-smoke';
const UNCERTAIN_NAME = '题型核对测试';
const UNCERTAIN_QUESTIONS = [
  {
    id: 'a1b2c3d4e5f6',
    number: '9.1 (1)',
    parentNumber: '9.1',
    subpart: '1',
    page: 3,
    type: '单选题',
    original: '下列各式中正确的是（ ）。',
    options: ['A. 1', 'B. 2', 'C. 3', 'D. 4'],
    answer: 'A',
    steps: [],
    knowledgePoints: [],
    formulas: [],
    source: '',
    analysis: '解析：选 A。',
    image: null,
    sourceImageId: null,
    bbox: null,
    confidence: 'high',
    subjectKind: 'stem',
    createdAt: 1,
  },
  {
    id: 'a1b2c3d4e5f7',
    number: '9.1 (2)',
    parentNumber: '9.1',
    subpart: '2',
    page: 3,
    type: '填空题',
    original: '请填写结果：______。',
    options: [],
    answer: '42',
    steps: [],
    knowledgePoints: [],
    formulas: [],
    source: '',
    analysis: '解析：答案为 42。',
    image: null,
    sourceImageId: null,
    bbox: null,
    confidence: 'high',
    subjectKind: 'stem',
    createdAt: 2,
  },
  {
    id: 'a1b2c3d4e5f8',
    number: '9.2',
    parentNumber: '9.2',
    page: 3,
    type: '解答题',
    original: '求极限 $\\lim_{x\\to 0}\\frac{\\sin x}{x}$。',
    options: [],
    answer: '1',
    steps: [],
    knowledgePoints: [],
    formulas: [],
    source: '',
    analysis: '解析：重要极限，结果为 1。',
    image: null,
    sourceImageId: null,
    bbox: null,
    confidence: 'high',
    subjectKind: 'stem',
    createdAt: 3,
  },
];
const codeOfId = (id) => `ATL-${String(id).replace(/[^0-9a-zA-Z]/g, '').toUpperCase().slice(0, 12)}`;

const checks = [];
let app;
let page;

function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), ...(detail !== undefined ? { detail: String(detail) } : {}) });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  [${detail}]` : ''}`);
  if (!ok) throw new Error(`断言失败：${name}${detail !== undefined ? `（${detail}）` : ''}`);
}

/* ---------------------------- DOCX 读取（纯 Node） ---------------------------- */

function readZipEntries(buffer) {
  const entries = new Map();
  let eocd = -1;
  const minOffset = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP/DOCX');
  const total = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  for (let index = 0; index < total; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP 中央目录损坏');
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = zlib.inflateRawSync(compressed);
    else throw new Error(`不支持的 ZIP 压缩方式 ${method}`);
    entries.set(name, data);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function visibleText(xml) {
  const chunks = [];
  const pattern = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let match;
  while ((match = pattern.exec(xml)) !== null) {
    chunks.push(
      match[1]
        .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
        .replace(/&#([0-9]+);/g, (_m, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&'),
    );
  }
  return chunks.join('');
}

function readDocx(filePath) {
  const buffer = fs.readFileSync(filePath);
  const entries = readZipEntries(buffer);
  const documentXml = entries.get('word/document.xml').toString('utf8');
  const footerXml = [...entries]
    .filter(([name]) => /^word\/footer\d*\.xml$/.test(name))
    .map(([, data]) => data.toString('utf8'))
    .join('\n');
  return {
    bytes: buffer.length,
    text: visibleText(documentXml),
    footers: visibleText(footerXml),
    entries,
  };
}

function waitFor(predicate, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const value = predicate();
        if (value) return resolve(value);
      } catch {
        /* 继续等 */
      }
      if (Date.now() > deadline) return reject(new Error(`等待超时（${timeoutMs}ms）`));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function outputDir() {
  return path.join(SMOKE_ROOT, '04-输出', 'Word');
}

function listDocx() {
  try {
    return fs
      .readdirSync(outputDir())
      .filter((name) => name.toLowerCase().endsWith('.docx'));
  } catch {
    return [];
  }
}

/** 关闭当前所有 toast（避免上一轮提示干扰下一轮断言）。 */
async function dismissToasts() {
  try {
    for (let index = 0; index < 6; index += 1) {
      const close = page.locator('.toast-stack .icon-btn').first();
      if ((await close.count()) === 0) break;
      await close.click({ timeout: 1500 }).catch(() => {});
      await page.waitForTimeout(120);
    }
    await page.waitForTimeout(150);
  } catch {
    /* ignore */
  }
}

async function main() {
  /* ---------------------------- 1. 隔离环境 ---------------------------- */
  fs.rmSync(SMOKE_ROOT, { recursive: true, force: true });
  // v1.7.2：只清理本脚本生成的 PNG 截图，保留 `预览/` 下人工/Word 导出的 PDF 样本
  // （此前整目录删除会连带删掉 `ui-exam.pdf`/`real-progressive.pdf`）。
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  for (const name of fs.readdirSync(SHOT_DIR)) {
    if (name.toLowerCase().endsWith('.png')) fs.rmSync(path.join(SHOT_DIR, name), { force: true });
  }
  fs.rmSync(COPY_DIR, { recursive: true, force: true });
  fs.mkdirSync(COPY_DIR, { recursive: true });
  for (const rel of [
    'manifest.json',
    '示例图片/数学/math-01.jpg',
    '示例图片/数学/math-02.jpg',
    '示例图片/数学/math-03.jpg',
    '示例图片/英语/english-01.jpg',
    '示例图片/英语/english-02.jpg',
  ]) {
    const from = path.join('E:\\ATLAS\\08-示例', ...rel.split('/'));
    const to = path.join(SMOKE_ROOT, '08-示例', ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  fs.mkdirSync(path.join(SMOKE_ROOT, '05-配置'), { recursive: true });
  // v1.7.2：注入一本“题组题型冲突”的数学笔记（同一父题号下 选择+填空 → 需人工确认），
  // 用于真实 UI 验证不确定题组确认、overrides 持久化、试卷白名单 questionTypeSource。
  const uncertainDir = path.join(SMOKE_ROOT, '03-数据', 'notebooks', UNCERTAIN_ID);
  fs.mkdirSync(uncertainDir, { recursive: true });
  fs.writeFileSync(
    path.join(uncertainDir, 'notebook.json'),
    `${JSON.stringify(
      {
        id: UNCERTAIN_ID,
        name: UNCERTAIN_NAME,
        subject: 'math',
        customSubject: '',
        kind: 'stem',
        bookName: '测试册',
        startPage: null,
        pageStep: 1,
        questionHint: '',
        analysisNote: '',
        recognizeHandwriting: true,
        includeNotes: false,
        accent: '#0A84FF',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: 'ready',
        stats: { images: 0, analyzed: 0, pages: 1, questions: 3, highlights: 0, sections: 0, tokens: 0 },
        usage: { promptTokens: 0, completionTokens: 0, calls: 0 },
        lastError: null,
        sourceImages: [],
        sections: [],
        questions: UNCERTAIN_QUESTIONS,
        highlights: [],
        mindmap: null,
        mindmapAt: null,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const env = { ...process.env, ATLAS_HOME: SMOKE_ROOT, ATLAS_DEV: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ATLAS_DEV_URL;
  app = await electron.launch({
    executablePath: APP_EXE,
    cwd: path.dirname(APP_EXE),
    env,
    timeout: 120_000,
  });
  page = await app.firstWindow({ timeout: 60_000 });
  await page.waitForSelector('.app', { timeout: 30_000 });
  const demo = await page.evaluate(() => window.atlas.notebooks.importDemo());
  if (!demo?.id) throw new Error('importDemo 没有返回数学示例笔记');
  const notebookId = demo.id;
  console.log(`[smoke] 已导入示例笔记：${demo.name}（${notebookId}）`);

  /* ---------------------------- 2. 打开数学笔记 ---------------------------- */
  // 示例通过 IPC 导入，渲染层笔记库需要刷新（与 smoke-v15 一致：重载页面）。
  await page.reload();
  await page.waitForSelector('.app', { timeout: 30_000 });
  await page.waitForSelector('.notebook-card', { timeout: 20_000 });
  const mathCard = page.locator('.notebook-card').filter({ hasText: '高等数学' }).first();
  const englishCard = page.locator('.notebook-card').filter({ hasText: '高中英语' }).first();
  // v1.7.1：数学笔记不允许从笔记库卡片快捷导出绕过「生成报告」方式选择；非数学笔记保持旧快捷入口。
  check(
    '笔记库：数学笔记卡片不再提供旧的「导出 Word」快捷入口',
    (await mathCard.locator('[title="导出 Word"]').count()) === 0,
  );
  check(
    '笔记库：非数学笔记卡片保留「导出 Word」快捷入口（兼容）',
    (await englishCard.locator('[title="导出 Word"]').count()) === 1,
  );
  await mathCard.click();
  await page.waitForSelector('.notebook-hero', { timeout: 20_000 });
  const reportBtn = page.getByRole('button', { name: '生成报告', exact: true });
  const paperBtn = page.getByRole('button', { name: '试卷模式', exact: true });
  await reportBtn.waitFor({ timeout: 15_000 });
  check('数学笔记出现「生成报告」入口', await reportBtn.isVisible());
  check('数学笔记出现独立「试卷模式」入口', await paperBtn.isVisible());
  // 数学笔记页头操作区：旧「导出 Word」由生成报告 / 试卷模式替代。
  check(
    '数学笔记页头不再出现旧的「导出 Word」按钮（由生成报告/试卷模式替代）',
    (await page.locator('.notebook-hero__actions').getByRole('button', { name: '导出 Word', exact: true }).count()) === 0,
  );
  await page.screenshot({ path: path.join(SHOT_DIR, 'v1.7-数学笔记入口.png') });

  /* ---------------------------- 3. 取消不生成 ---------------------------- */
  await reportBtn.click();
  await page.waitForSelector('.report-dialog', { timeout: 10_000 });
  const dialogText = await page.locator('.report-dialog').innerText();
  check('报告弹窗先显示两种生成方式', dialogText.includes('递进报告') && dialogText.includes('题型分类报告'));
  check('报告默认选中递进报告', (await page.locator('.report-dialog__mode.is-active').innerText()).includes('递进报告'));
  await page.locator('.report-dialog').getByRole('button', { name: '取消', exact: true }).click();
  await page.waitForSelector('.report-dialog', { state: 'detached', timeout: 10_000 });
  check('取消后弹窗关闭且未生成文件', listDocx().length === 0, listDocx().join(','));

  /* ---------------------------- 4. 题型分类报告 ---------------------------- */
  await reportBtn.click();
  await page.waitForSelector('.report-dialog', { timeout: 10_000 });
  await page.locator('.report-dialog__mode').filter({ hasText: '题型分类报告' }).click();
  await page.waitForSelector('.report-dialog__types', { timeout: 10_000 });
  const typeRows = await page.locator('.report-dialog__type').allInnerTexts();
  check('分类报告显示四个题型与题数', typeRows.length === 4, typeRows.map((row) => row.replace(/\s+/g, ' ').trim()).join(' | '));
  const rowsText = typeRows.join('\n');
  check('四题型计数正确（示例为 2 道解答题）', rowsText.includes('解答题') && rowsText.includes('2 道'), rowsText.replace(/\s+/g, ' ').slice(0, 120));
  check('空题型标注「无匹配题目」', rowsText.includes('无匹配题目'));
  await page.screenshot({ path: path.join(SHOT_DIR, 'v1.7-分类报告弹窗.png') });

  // 全选 → 取消全选 → 只勾 0 题的选择题 → 生成按钮应禁用
  await page.locator('.report-dialog').getByRole('button', { name: '取消全选', exact: true }).click();
  const choices = page.locator('.report-dialog__type');
  await choices.filter({ hasText: '选择题' }).locator('input[type=checkbox]').check();
  await page.waitForTimeout(200);
  check('所选题型 0 题时禁用生成并提示', await page.locator('.sheet__foot-actions .btn--primary').isDisabled());
  const zeroStatus = await page.locator('.report-dialog__status').innerText();
  check('0 题状态提示可读', zeroStatus.includes('没有匹配的题目'), zeroStatus.replace(/\s+/g, ' '));

  // 只选解答题 → 生成
  await choices.filter({ hasText: '选择题' }).locator('input[type=checkbox]').uncheck();
  await choices.filter({ hasText: '解答题' }).locator('input[type=checkbox]').check();
  await page.waitForTimeout(200);
  const generateBtn = page.locator('.sheet__foot-actions .btn--primary');
  check('勾选有题题型后可生成', !(await generateBtn.isDisabled()));
  await generateBtn.click();
  // 生成中：按钮禁用 + 加载文案
  await page.waitForTimeout(300);
  const generating = await page.locator('.report-dialog').count();
  if (generating > 0) {
    const busyText = await page.locator('.report-dialog').innerText();
    check('生成中显示加载反馈且禁止关闭/重复点击', busyText.includes('正在生成') && (await page.locator('.sheet__foot-actions .btn--primary').isDisabled()));
    await page.screenshot({ path: path.join(SHOT_DIR, 'v1.7-分类报告生成中.png') });
  } else {
    check('生成很快完成（<300ms 无法捕获加载态）', true, '已直接关闭，由任务卡/文档结果验证');
  }
  await waitFor(() => !fs.existsSync(path.join(SMOKE_ROOT, '04-输出', 'Word')) ? false : listDocx().some((name) => name.includes('-题型分类报告')), 180_000);
  const classifiedName = listDocx().find((name) => name.includes('-题型分类报告'));
  check('分类报告文件已生成', Boolean(classifiedName), classifiedName);
  const classified = readDocx(path.join(outputDir(), classifiedName));
  check('分类报告封面：CATEGORIZED REPORT', classified.text.includes('CATEGORIZED REPORT'));
  check('分类报告封面宣传语：無限進步（繁体）', classified.footers.includes('無限進步') && !classified.footers.includes('无限进步'));
  check('分类报告保留答案/步骤/解析', ['【原题】', '【解题步骤】', '【答案】', '【解析】'].every((label) => classified.text.includes(label)));
  check('分类报告只包含解答题章节（无其他题型章节）', classified.text.includes('解答题') && !classified.text.includes('MULTIPLE CHOICE') && !classified.text.includes('FILL IN THE BLANK'));
  check('分类报告含识别码', /ATL-[0-9A-F]{12}/.test(classified.text));
  const classifiedSnapshot = { file: classifiedName, bytes: classified.bytes };
  fs.copyFileSync(path.join(outputDir(), classifiedName), path.join(COPY_DIR, classifiedName));
  // demo 有 2 道待核对截图题：分类报告保留截图提醒（预期）；清掉 toast 后单独验证试卷不出现截图告警。
  check('分类报告：demo 待核对截图仍会提示（保持原报告语义）', (await page.locator('.toast-stack').innerText().catch(() => '')).includes('截图'), 'toast 文本含截图提醒');
  await dismissToasts();

  /* ---------------------------- 5. 自主练习试卷 ---------------------------- */
  await paperBtn.click();
  await page.waitForSelector('.report-dialog', { timeout: 10_000 });
  const paperText = await page.locator('.report-dialog').innerText();
  check('试卷模式弹窗标题与说明', paperText.includes('自主练习试卷') && paperText.includes('不含答案与解析'));
  await page.screenshot({ path: path.join(SHOT_DIR, 'v1.7-试卷模式弹窗.png') });
  check('试卷模式默认四题型全选，已选 2 道题', paperText.includes('共 2 道题'), paperText.replace(/\s+/g, ' ').slice(0, 160));
  await page.locator('.sheet__foot-actions .btn--primary').click();
  await waitFor(() => listDocx().some((name) => name.includes('-自主练习试卷')), 180_000);
  const examName = listDocx().find((name) => name.includes('-自主练习试卷'));
  check('试卷文件已生成', Boolean(examName), examName);
  const exam = readDocx(path.join(outputDir(), examName));
  check('试卷封面：PRACTICE PAPER + 自主练习试卷', exam.text.includes('PRACTICE PAPER') && exam.text.includes('自主练习试卷'));
  check('试卷封面宣传语：無限進步', exam.footers.includes('無限進步') && !exam.footers.includes('无限进步'));
  check('试卷无答案/解析/步骤标签', !['【答案】', '【解题步骤】', '【解析】', '【知识点】', '【运用公式】'].some((label) => exam.text.includes(label)));
  check('试卷每题显示来源页码', /来源页码：第 \d+ 页/.test(exam.text));
  check('试卷每题显示唯一识别码', /唯一识别码：ATL-[0-9A-F]{12}/.test(exam.text));
  check('试卷含答题区', exam.text.includes('答题区'));
  check('试卷含章节标题「第一部分」', /第[一二三四]部分/.test(exam.text));
  const examSnapshot = { file: examName, bytes: exam.bytes };
  fs.copyFileSync(path.join(outputDir(), examName), path.join(COPY_DIR, examName));
  // v1.7.2（K7）：试卷不展示截图状态，不应出现与试卷无关的「截图待核对」告警。
  const examToastText = await page.locator('.toast-stack').innerText().catch(() => '');
  check('试卷导出不出现无关截图告警（v1.7.2 K7）', !examToastText.includes('截图'), examToastText.replace(/\s+/g, ' ').slice(0, 120));
  await dismissToasts();

  /* ---------------------------- 6. 递进报告（兼容） ---------------------------- */
  await reportBtn.click();
  await page.waitForSelector('.report-dialog', { timeout: 10_000 });
  const progressiveDialog = await page.locator('.report-dialog').innerText();
  check('递进报告不展开题型选择', !progressiveDialog.includes('选择题型'));
  await page.locator('.sheet__foot-actions .btn--primary').click();
  await waitFor(() => listDocx().some((name) => name === `${NOTEBOOK_NAME}.docx`), 180_000);
  const progressiveName = `${NOTEBOOK_NAME}.docx`;
  check('递进报告文件已生成（文件名保持原名）', listDocx().includes(progressiveName), listDocx().join(','));
  const progressive = readDocx(path.join(outputDir(), progressiveName));
  check('递进报告封面：STUDY REPORT（保持原有视觉身份）', progressive.text.includes('STUDY REPORT'));
  check('递进报告封面宣传语：無限進步', progressive.footers.includes('無限進步') && !progressive.footers.includes('无限进步'));
  check('递进报告保留答案/步骤/解析', ['【原题】', '【解题步骤】', '【答案】', '【解析】'].every((label) => progressive.text.includes(label)));
  check('递进报告包含全部 2 道题识别码', (progressive.text.match(/ATL-[0-9A-F]{12}/g) ?? []).length >= 2);
  fs.copyFileSync(path.join(outputDir(), progressiveName), path.join(COPY_DIR, progressiveName));

  /* ---------------------------- 7. 识别码互通 & 收尾 ---------------------------- */
  const codesOf = (text) => [...new Set(text.match(/ATL-[0-9A-F]{12}/g) ?? [])].sort();
  const codeSets = { progressive: codesOf(progressive.text), classified: codesOf(classified.text), exam: codesOf(exam.text) };
  check(
    '三份文档同一题识别码完全一致',
    codeSets.progressive.length === 2 &&
      JSON.stringify(codeSets.progressive) === JSON.stringify(codeSets.classified) &&
      JSON.stringify(codeSets.progressive) === JSON.stringify(codeSets.exam),
    JSON.stringify(codeSets),
  );
  check('全部三步生成后文件数 = 3（无重复生成）', listDocx().length === 3, listDocx().join(','));

  const notebookAfter = await page.evaluate((id) => window.atlas.notebooks.get(id), notebookId);
  check('生成后笔记仍可读取且题目数不变', notebookAfter?.questions?.length === 2);
  check('生成后笔记未被破坏（仍有原图与题目文本）', notebookAfter.questions.every((q) => q.original && q.page));

  /* ---------------------------- 8. 不确定题组（人工确认）与 setType IPC ---------------------------- */
  await dismissToasts();
  await page.locator('.notebook-topbar').getByRole('button', { name: /笔记库/ }).first().click();
  await page.waitForSelector('.notebook-card', { timeout: 20_000 });
  const uncertainCard = page.locator('.notebook-card').filter({ hasText: UNCERTAIN_NAME }).first();
  check('注入的「题型核对测试」笔记出现在笔记库', (await uncertainCard.count()) === 1);
  check('数学笔记卡片（另一本）同样不提供旧导出入口', (await uncertainCard.locator('[title="导出 Word"]').count()) === 0);
  await uncertainCard.click();
  await page.waitForSelector('.notebook-hero', { timeout: 20_000 });
  await reportBtn.waitFor({ timeout: 15_000 });
  check('不确定题组笔记：数学入口可见', await reportBtn.isVisible());

  // 8.1 递进报告：不显示人工确认区（v1.7.1 修复回归）
  await reportBtn.click();
  await page.waitForSelector('.report-dialog', { timeout: 10_000 });
  const uncertainProgressiveText = await page.locator('.report-dialog').innerText();
  check('递进报告：不显示人工确认区（v1.7.1 P1-1 回归）', !uncertainProgressiveText.includes('无法自动判断') && (await page.locator('.report-dialog__uncertain').count()) === 0);
  await page.locator('.sheet__foot-actions .btn--primary').click();
  await waitFor(() => listDocx().some((name) => name === `${UNCERTAIN_NAME}.docx`), 180_000);
  const uncertainProgressive = readDocx(path.join(outputDir(), `${UNCERTAIN_NAME}.docx`));
  const uncertainCodesAll = UNCERTAIN_QUESTIONS.map((item) => codeOfId(item.id));
  check(
    '递进报告：无法确定题型的 3 道题全部保留（分类失败不丢题）',
    uncertainCodesAll.every((code) => uncertainProgressive.text.includes(code)) && (uncertainProgressive.text.match(/【答案】/g) ?? []).length === 3,
    `code 命中 ${uncertainCodesAll.filter((code) => uncertainProgressive.text.includes(code)).length}/3`,
  );
  check('递进报告：封面仍为 STUDY REPORT', uncertainProgressive.text.includes('STUDY REPORT'));
  fs.copyFileSync(path.join(outputDir(), `${UNCERTAIN_NAME}.docx`), path.join(COPY_DIR, `${UNCERTAIN_NAME}.docx`));
  await dismissToasts();
  await page.waitForTimeout(250);

  // 8.2 题型分类报告：显示冲突题组并人工确认
  await reportBtn.click();
  await page.waitForSelector('.report-dialog', { timeout: 10_000 });
  await page.locator('.report-dialog__mode').filter({ hasText: '题型分类报告' }).click();
  await page.waitForSelector('.report-dialog__types', { timeout: 10_000 });
  await page.waitForSelector('.report-dialog__uncertain', { timeout: 10_000 });
  const uncertainRowText = await page.locator('.report-dialog__uncertain').first().innerText();
  check('冲突题组进入人工确认区（页码/题号/题数）', uncertainRowText.includes('9.1') && uncertainRowText.includes('2 道') && uncertainRowText.includes('第 3 页'), uncertainRowText.replace(/\s+/g, ' ').slice(0, 140));
  await page.screenshot({ path: path.join(SHOT_DIR, 'v1.7.2-不确定题组确认.png') });
  await page.locator('.report-dialog__uncertain').first().locator('.report-dialog__type-btn').filter({ hasText: '选择题' }).click();
  await page.waitForTimeout(250);
  const afterConfirmText = await page.locator('.report-dialog').innerText();
  check('人工确认后题数实时更新：共 3 道题（2 选择 + 1 解答）', afterConfirmText.includes('共 3 道题'), afterConfirmText.replace(/\s+/g, ' ').slice(0, 160));
  await page.locator('.sheet__foot-actions .btn--primary').click();
  await waitFor(() => listDocx().some((name) => name.startsWith(`${UNCERTAIN_NAME}-题型分类报告`)), 180_000);
  const uncertainClassifiedName = listDocx().find((name) => name.startsWith(`${UNCERTAIN_NAME}-题型分类报告`));
  check('不确定题组笔记：分类报告已生成', Boolean(uncertainClassifiedName), uncertainClassifiedName);
  const uncertainClassified = readDocx(path.join(outputDir(), uncertainClassifiedName));
  const uncertainCodes = UNCERTAIN_QUESTIONS.map((item) => codeOfId(item.id));
  check('分类报告：人工确认的题组 2 题与解答题 1 题都在', uncertainCodes.every((code) => uncertainClassified.text.includes(code)), uncertainCodes.join(','));
  check('分类报告：章节为 选择题 + 解答题（按序）', uncertainClassified.text.includes('选择题') && uncertainClassified.text.includes('解答题') && uncertainClassified.text.indexOf('选择题') < uncertainClassified.text.indexOf('解答题'));
  check('分类报告：人工确认题组不拆散（两题连续进入选择题章节）', (() => {
    const positions = uncertainCodes.slice(0, 2).map((code) => uncertainClassified.text.indexOf(code));
    return positions.every((position) => position >= 0) && Math.abs(positions[0] - positions[1]) < 12000;
  })());
  fs.copyFileSync(path.join(outputDir(), uncertainClassifiedName), path.join(COPY_DIR, uncertainClassifiedName));
  const persisted = await page.evaluate((id) => window.atlas.notebooks.get(id), UNCERTAIN_ID);
  const persistedById = new Map((persisted?.questions ?? []).map((item) => [item.id, item]));
  check('人工确认已持久化：u1/u2 → choice、来源 user', persistedById.get('a1b2c3d4e5f6')?.questionType === 'choice' && persistedById.get('a1b2c3d4e5f6')?.questionTypeSource === 'user' && persistedById.get('a1b2c3d4e5f7')?.questionType === 'choice' && persistedById.get('a1b2c3d4e5f7')?.questionTypeSource === 'user');
  check('未确认的解答题未被写入 questionType', !persistedById.get('a1b2c3d4e5f8')?.questionType);
  await dismissToasts();
  await page.waitForTimeout(250);

  // 8.3 试卷：人工确认题组按 choice 进入试卷（questionTypeSource 生效）
  await paperBtn.click();
  await page.waitForSelector('.report-dialog', { timeout: 10_000 });
  const uncertainPaperText = await page.locator('.report-dialog').innerText();
  check('试卷模式：已确认题组自动计入（共 3 道题）', uncertainPaperText.includes('共 3 道题'), uncertainPaperText.replace(/\s+/g, ' ').slice(0, 140));
  await page.locator('.sheet__foot-actions .btn--primary').click();
  await waitFor(() => listDocx().some((name) => name.startsWith(`${UNCERTAIN_NAME}-自主练习试卷`)), 180_000);
  const uncertainExamName = listDocx().find((name) => name.startsWith(`${UNCERTAIN_NAME}-自主练习试卷`));
  check('不确定题组笔记：试卷已生成', Boolean(uncertainExamName), uncertainExamName);
  const uncertainExam = readDocx(path.join(outputDir(), uncertainExamName));
  check('试卷：3 题识别码齐全', uncertainCodes.every((code) => uncertainExam.text.includes(code)));
  check('试卷：无答案/解析泄漏（解析文本不出现在试卷）', !uncertainExam.text.includes('解析：') && !uncertainExam.text.includes('【答案】'));
  check('试卷：每题来源页码 第 3 页', (uncertainExam.text.match(/来源页码：第 3 页/g) ?? []).length === 3);
  check('试卷：3 个答题区', (uncertainExam.text.match(/答题区/g) ?? []).length === 3);
  check('试卷：章节为 选择题 + 解答题', /第一部分\s*选择题/.test(uncertainExam.text) && /第二部分\s*解答题/.test(uncertainExam.text));
  fs.copyFileSync(path.join(outputDir(), uncertainExamName), path.join(COPY_DIR, uncertainExamName));
  await dismissToasts();

  // 8.4 questions.setType IPC：设置/清除人工确认（持久化 + source）
  const setFilled = await page.evaluate((id) => window.atlas.questions.setType(id, 'a1b2c3d4e5f8', 'fill'), UNCERTAIN_ID);
  const setById = new Map((setFilled?.questions ?? []).map((item) => [item.id, item]));
  check('setType：单题人工确认为 fill 并返回持久化笔记', setById.get('a1b2c3d4e5f8')?.questionType === 'fill' && setById.get('a1b2c3d4e5f8')?.questionTypeSource === 'user');
  const cleared = await page.evaluate((id) => window.atlas.questions.setType(id, 'a1b2c3d4e5f8', null), UNCERTAIN_ID);
  const clearById = new Map((cleared?.questions ?? []).map((item) => [item.id, item]));
  check('setType(null)：清除人工确认字段', !clearById.get('a1b2c3d4e5f8')?.questionType && !clearById.get('a1b2c3d4e5f8')?.questionTypeSource);

  // 8.5 错误路径：空题型 / 无效题型 / 不存在的题目 → 明确中文错误，不生成文件、不污染数据
  const errorCalls = await page.evaluate(async (id) => {
    const attempt = async (fn) => {
      try {
        await fn();
        return 'NO_ERROR';
      } catch (error) {
        return String(error?.message ?? error);
      }
    };
    return {
      paperEmpty: await attempt(() => window.atlas.exporter.paper(id, undefined, { categories: [] })),
      wordEmpty: await attempt(() => window.atlas.exporter.word(id, undefined, { mode: 'classified', categories: [] })),
      setBadQuestion: await attempt(() => window.atlas.questions.setType(id, 'no-such-question', 'fill')),
      setBadCategory: await attempt(() => window.atlas.questions.setType(id, 'a1b2c3d4e5f8', 'bogus')),
    };
  }, UNCERTAIN_ID);
  check('错误路径：试卷空题型被拒绝', errorCalls.paperEmpty.includes('请至少选择一种题型'), errorCalls.paperEmpty);
  check('错误路径：分类报告空题型被拒绝', errorCalls.wordEmpty.includes('请至少选择一种题型'), errorCalls.wordEmpty);
  check('错误路径：setType 不存在的题目被拒绝', errorCalls.setBadQuestion.includes('题目不存在'), errorCalls.setBadQuestion);
  check('错误路径：setType 非法题型被拒绝', errorCalls.setBadCategory.includes('未知题型'), errorCalls.setBadCategory);
  const afterErrors = await page.evaluate((id) => window.atlas.notebooks.get(id), UNCERTAIN_ID);
  check('错误路径：数据未被污染（仍 3 题、未出现非法题型）', afterErrors?.questions?.length === 3 && afterErrors.questions.every((item) => !item.questionType || ['choice', 'fill', 'calc', 'solution'].includes(item.questionType)));

  /* ---------------------------- 9. 非数学笔记：旧「导出 Word」路径保持兼容 ---------------------------- */
  await dismissToasts();
  await page.locator('.notebook-topbar').getByRole('button', { name: /笔记库/ }).first().click();
  await page.waitForSelector('.notebook-card', { timeout: 20_000 });
  const englishCardLater = page.locator('.notebook-card').filter({ hasText: '高中英语' }).first();
  await englishCardLater.click();
  await page.waitForSelector('.notebook-hero', { timeout: 20_000 });
  // 笔记库卡片（非数学）也保留「导出 Word」快捷图标；这里限定在笔记页头操作区，避免 strict mode 命中两个元素。
  const englishExportBtn = page.locator('.notebook-hero__actions').getByRole('button', { name: '导出 Word', exact: true });
  await englishExportBtn.waitFor({ timeout: 15_000 });
  check('非数学笔记：保留「导出 Word」直连入口', await englishExportBtn.isVisible());
  check('非数学笔记：不出现「生成报告 / 试卷模式」', (await page.getByRole('button', { name: '生成报告', exact: true }).count()) === 0 && (await page.getByRole('button', { name: '试卷模式', exact: true }).count()) === 0);
  await englishExportBtn.click();
  await waitFor(() => listDocx().some((name) => name.startsWith('高中英语')), 180_000);
  const englishName = listDocx().find((name) => name.startsWith('高中英语'));
  check('非数学笔记：原有 Word 报告已生成', Boolean(englishName), englishName);
  const englishDoc = readDocx(path.join(outputDir(), englishName));
  check('非数学报告：保持 STUDY REPORT + 無限進步 + 答案字段', englishDoc.text.includes('STUDY REPORT') && englishDoc.footers.includes('無限進步') && englishDoc.text.includes('【答案】'));
  fs.copyFileSync(path.join(outputDir(), englishName), path.join(COPY_DIR, englishName));
  await dismissToasts();

  return {
    ok: true,
    notebook: { id: notebookId, name: demo.name, questions: demo.questions?.length ?? null },
    classified: classifiedSnapshot,
    exam: examSnapshot,
    progressive: { file: progressiveName, bytes: progressive.bytes },
    codeSets,
    uncertain: {
      id: UNCERTAIN_ID,
      name: UNCERTAIN_NAME,
      codes: uncertainCodes,
      classified: { file: uncertainClassifiedName, bytes: uncertainClassified.bytes },
      exam: { file: uncertainExamName, bytes: uncertainExam.bytes },
      persisted: {
        u1: persistedById.get('a1b2c3d4e5f6')?.questionTypeSource ?? null,
        u2: persistedById.get('a1b2c3d4e5f7')?.questionTypeSource ?? null,
      },
      setType: { set: setById.get('a1b2c3d4e5f8')?.questionType ?? null, cleared: clearById.get('a1b2c3d4e5f8')?.questionType ?? null },
    },
    english: { file: englishName, bytes: englishDoc.bytes },
    screenshots: fs
      .readdirSync(SHOT_DIR)
      .filter((name) => name.toLowerCase().endsWith('.png'))
      .sort(),
  };
}

const evidence = { version: '1.7.2', generatedAt: null, checks, error: null, result: null };
try {
  evidence.result = await main();
} catch (error) {
  evidence.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  console.error('FAIL', error);
  process.exitCode = 1;
  try {
    if (page) await page.screenshot({ path: path.join(SHOT_DIR, 'v1.7-失败现场.png') });
  } catch {
    /* ignore */
  }
} finally {
  try {
    await app?.close();
  } catch {
    /* ignore */
  }
  evidence.generatedAt = new Date().toISOString();
  evidence.checks = checks;
  evidence.totals = {
    checks: checks.length,
    passed: checks.filter((item) => item.ok).length,
    failed: checks.filter((item) => !item.ok).length,
  };
  try {
    fs.rmSync(SMOKE_ROOT, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`[smoke] 断言 ${evidence.totals.passed}/${evidence.totals.checks} 通过；证据：${EVIDENCE}`);
}
