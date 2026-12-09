/**
 * Track D · 整份 Word 导出公式测试（`electron/lib/export-word.ts` + `docx-verify.ts`）
 *
 * 覆盖：
 * - math-fixture（20 类公式）整份导出：OMML 数 == IR rendered、$ / LaTeX / Unicode 残留 0、
 *   行内 vs 独立公式区分、图片引用不丢、ExportResult.math、<docx>.math-check.json；
 * - 独立公式（$$ / \[ / 独占一行）真的落在独立段落；
 * - 非法公式：degraded>0 + MathIssue + 文档末尾「公式转换异常」附录 + 校验报告；
 * - 长文档性能：240 题（>200 条公式）导出耗时 < 10s；
 * - 真实微积分 84 题笔记（只读）：oMath 数与 1.3.0 基线（2022）对比。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Document, Packer, Paragraph, TextRun } from 'docx';

import {
  docxVisibleText,
  fixturePath,
  loadNotebookFixture,
  makeTempDir,
  readDocxXml,
  testRoot,
  type TestContext,
} from './helpers';
import { exportNotebookWord } from '../electron/lib/export-word';
import { verifyDocxFile, verifyDocxMath } from '../electron/lib/docx-verify';

const FIXTURE_DATA_ROOT = fixturePath('data');

interface ExportedMathEvidence {
  path: string;
  math: {
    formulas: number;
    rendered: number;
    degraded: number;
    issues: number;
    reportPath?: string;
  };
  verification: ReturnType<typeof verifyDocxFile>;
  visibleText: string;
}

async function exportFixture(t: TestContext, notebook: unknown, label: string): Promise<ExportedMathEvidence | null> {
  const outDir = makeTempDir('atlas-export-math-');
  let result;
  try {
    result = await exportNotebookWord(notebook as never, { dataRoot: FIXTURE_DATA_ROOT, outDir });
  } catch (error) {
    t.fail(`${label}：exportNotebookWord 抛错：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    return null;
  }
  t.ok(Boolean(result.math), `${label}：ExportResult.math 应存在`);
  const math = result.math ?? { formulas: 0, rendered: 0, degraded: 0, issues: 0 };
  const verification = verifyDocxFile(result.path, {
    formulas: math.formulas,
    rendered: math.rendered,
    degraded: math.degraded,
    issues: math.issues,
  });
  const xml = readDocxXml(fs.readFileSync(result.path));
  return { path: result.path, math, verification, visibleText: docxVisibleText(xml) };
}

/** 数据本身推导「应出现在 Word 里的图片引用数」，避免硬编码。 */
function expectedImageRefs(notebook: any, dataRoot: string): { total: number; questionImages: number; highlightImages: number } {
  const exists = (relPath: unknown): boolean => {
    if (typeof relPath !== 'string' || !relPath.trim()) return false;
    const absolute = path.join(dataRoot, ...relPath.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.'));
    return fs.existsSync(absolute);
  };
  const byId = new Map<string, string>(
    (notebook.sourceImages ?? []).map((image: any) => [String(image?.id ?? ''), String(image?.relPath ?? '')]),
  );
  const byPage = new Map<string, string>(
    (notebook.sourceImages ?? [])
      .filter((image: any) => image?.page !== null && image?.page !== undefined)
      .map((image: any) => [String(image.page), String(image?.relPath ?? '')]),
  );
  let questionImages = 0;
  for (const question of notebook.questions ?? []) {
    if (exists(question?.image)) {
      questionImages += 1;
      continue;
    }
    if (exists(byId.get(String(question?.sourceImageId ?? '')))) {
      questionImages += 1;
      continue;
    }
    if (exists(byPage.get(String(question?.page ?? '')))) questionImages += 1;
  }
  const highlightImages = (notebook.highlights ?? []).filter((highlight: any) => exists(highlight?.image)).length;
  return { total: questionImages + highlightImages, questionImages, highlightImages };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export default async function run(t: TestContext): Promise<void> {
  const notebook = loadNotebookFixture<any>('math-fixture');
  t.ok(Array.isArray(notebook.questions) && notebook.questions.length === 20, 'math-fixture 应包含 20 道题');

  /* ---------------- 1. math-fixture 整份导出 ---------------- */
  t.section('math-fixture 整份导出：OMML 与残留');
  const fixture = await exportFixture(t, notebook, 'math-fixture');
  if (!fixture) return;

  // v1.6.2 起 Word 报告不再包含画书摘录，fixture 中画书里的 4 条公式不再导出。
  t.eq(fixture.math.formulas, 299, `20 类公式 fixture 应为 299 条公式（实际 ${fixture.math.formulas}）`);
  t.eq(fixture.math.rendered + fixture.math.degraded, fixture.math.formulas, 'formulas === rendered + degraded');
  t.eq(fixture.math.degraded, 0, 'math-fixture 不应有降级公式');
  t.eq(fixture.math.issues, 0, 'math-fixture 不应有 MathIssue');
  t.eq(fixture.verification.ok, true, `DOCX 校验应通过：${fixture.verification.issues.join('；')}`);
  t.eq(fixture.verification.oMath, fixture.math.rendered, 'DOCX oMath 数应等于 IR rendered');
  t.eq(fixture.verification.oMathPara, 0, 'docx 9.16.2 不生成 oMathPara；独立公式按「独立段落仅含 Math」判定');
  t.eq(fixture.verification.strayDelimiters, 0, 'Word 文本节点不应残留 $ / \\( / \\[');
  t.eq(fixture.verification.latexLeaks, 0, 'Word 文本节点不应残留 LaTeX 源码');
  t.eq(fixture.verification.unicodeMath, 0, 'Word 文本节点不应残留 Unicode 公式字符');
  t.ok(fixture.verification.display >= 2, `应有独立公式段落（实际 ${fixture.verification.display}）`);
  t.ok(fixture.verification.inline > 0, '应有行内公式');
  t.eq(fixture.verification.display + fixture.verification.inline, fixture.verification.oMath, 'display + inline 应等于 oMath');
  t.eq(fixture.verification.appendixPresent, false, '全部成功转换时不应出现公式异常附录');

  /* ---------------- 2. 图片引用不丢 ---------------- */
  t.section('图片引用不丢');
  const imageRefs = expectedImageRefs(notebook, FIXTURE_DATA_ROOT);
  t.ok(imageRefs.total > 0, 'fixture 中应有可读取的题目/画书图片');
  t.eq(
    fixture.verification.drawings,
    imageRefs.questionImages + 1,
    `Word 正文 <w:drawing> 数应等于题目图片数 ${imageRefs.questionImages} + 封面 Logo 1（页眉 Logo 在 header XML；画书已取消）`,
  );
  t.ok(fixture.verification.media >= 4, `word/media 应有嵌入图片（实际 ${fixture.verification.media}）`);
  t.contains(fixture.visibleText, '【原题】', 'Word 正文应保留【原题】标签');
  t.contains(fixture.visibleText, '【解题步骤】', 'Word 正文应保留【解题步骤】标签');

  /* ---------------- 3. ExportResult.math + math-check.json ---------------- */
  t.section('ExportResult.math 与 math-check.json');
  t.ok(Boolean(fixture.math.reportPath), 'ExportResult.math.reportPath 应存在');
  const reportPath = fixture.math.reportPath as string;
  t.ok(fs.existsSync(reportPath), `<docx>.math-check.json 应写盘：${reportPath}`);
  if (fs.existsSync(reportPath)) {
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    t.eq(report.math.formulas, fixture.math.formulas, 'math-check.json 的 formulas 应与返回值一致');
    t.eq(report.math.rendered, fixture.math.rendered, 'math-check.json 的 rendered 应与返回值一致');
    t.eq(report.verification.ok, true, 'math-check.json 中校验应通过');
    t.eq(report.verification.oMath, report.math.rendered, 'math-check.json 的 oMath 应等于 rendered');
    t.eq(report.math.issues.length, 0, 'math-check.json 不应有 issue 明细');
  }

  /* ---------------- 4. 独立公式真的独立成段 ---------------- */
  t.section('独立公式（$$ / 独占一行）独立成段');
  const displayNotebook = clone(notebook);
  displayNotebook.questions.push({
    id: 'fixture-math-q-display',
    number: 'D1',
    page: null,
    type: '解答题',
    original: '计算该分段函数：\n$$\\begin{cases}x=1\\\\y=2\\end{cases}$$',
    options: [],
    answer: '$$x=2$$',
    steps: [
      {
        id: 'fixture-step-display-1',
        title: '先列方程',
        explanation: '写成独立公式：\n$$a^2-b^2=(a-b)(a+b)$$',
      },
    ],
    knowledgePoints: [
      {
        id: 'fixture-kp-display-1',
        name: '独立公式',
        explanation: 'display 公式应独立成段：\n$$\\int_0^1 x\\,dx=\\frac{1}{2}$$',
        formula: '\\begin{cases}1,&x>0\\\\0,&x\\le 0\\end{cases}',
      },
    ],
    formulas: [
      {
        id: 'fixture-formula-display-1',
        name: '分段定义',
        latex: 'f(x)=\\begin{cases}x,&x\\ge 0\\\\-x,&x<0\\end{cases}',
        plain: 'f(x)={x (x≥0); -x (x<0)}',
        usage: '$$f(1)=1$$',
      },
    ],
    source: '',
    analysis: '结论：$$x=2$$。',
    image: null,
    sourceImageId: null,
    bbox: null,
    confidence: 'high',
    subjectKind: 'stem',
    createdAt: Date.now(),
  });
  const displayFixture = await exportFixture(t, displayNotebook, 'display 公式');
  if (displayFixture) {
    t.eq(displayFixture.math.degraded, 0, 'display 公式不应降级');
    t.eq(displayFixture.verification.strayDelimiters, 0, 'display 公式不应残留 $');
    t.eq(displayFixture.verification.oMath, displayFixture.math.rendered, 'display 场景 oMath 仍应等于 rendered');
    t.ok(
      displayFixture.verification.display > fixture.verification.display,
      `新增独立公式后 display 段数应增加（${fixture.verification.display} → ${displayFixture.verification.display}）`,
    );
    t.eq(displayFixture.verification.appendixPresent, false, 'display 公式不应触发公式异常附录');
  }

  /* ---------------- 5. 非法公式：issue + 降级 + 报告（不再输出附录） ---------------- */
  t.section('非法公式：MathIssue + 降级 + math-check.json');
  const invalidNotebook = clone(notebook);
  invalidNotebook.questions[0].original += ' 非法公式：$\\frac{a}{b 未闭合。';
  invalidNotebook.questions[2].formulas[0].latex = '\\unknownmacro{x+1}';
  invalidNotebook.questions[3].knowledgePoints[0].formula = '\\frac{a}{b';
  invalidNotebook.questions[4].original += ' 病态嵌套 $\\begin{cases}x>0$ 结束。';
  const invalidFixture = await exportFixture(t, invalidNotebook, '非法公式');
  if (invalidFixture) {
    t.ok(invalidFixture.math.degraded > 0, `非法公式应产生降级（实际 degraded=${invalidFixture.math.degraded}）`);
    t.ok(invalidFixture.math.issues > 0, `非法公式应产生 MathIssue（实际 issues=${invalidFixture.math.issues}）`);
    t.eq(invalidFixture.verification.appendixPresent, false, '文档末尾不再输出「公式转换异常」附录');
    t.ok(invalidFixture.verification.degradedMarkers >= invalidFixture.math.degraded, '正文 ⚠ 降级标记数应 >= degraded');
    t.ok(!invalidFixture.visibleText.includes('公式转换异常'), 'Word 正文不应出现附录标题');
    t.ok(!invalidFixture.visibleText.includes('待修复'), 'Word 正文不应出现「待修复」清单');
    t.contains(invalidFixture.visibleText, '⚠', '降级公式应有 ⚠ 前缀标记');
    t.eq(invalidFixture.verification.strayDelimiters, 0, '降级后正文不应残留 $');
    t.eq(invalidFixture.verification.latexLeaks, 0, '降级后正文不应残留 LaTeX 源码（附录除外）');
    t.eq(invalidFixture.verification.oMath, invalidFixture.math.rendered, '非法场景 oMath 应等于 rendered');
    if (invalidFixture.math.reportPath && fs.existsSync(invalidFixture.math.reportPath)) {
      const report = JSON.parse(fs.readFileSync(invalidFixture.math.reportPath, 'utf8'));
      t.ok(Array.isArray(report.math.issues) && report.math.issues.length > 0, 'math-check.json 应记录 issue 明细');
      const stages: string[] = report.math.issues.map((issue: any) => String(issue.stage));
      t.ok(stages.includes('convert'), 'issue 明细应包含 convert 阶段（渲染失败）');
      t.ok(
        report.math.issues.some((issue: any) => issue.owner?.field === 'formulas.latex'),
        'issue 明细应包含公式字段 owner',
      );
    }
  }

  /* ---------------- 5.1 多段公式混合文本：自动拆分，不产生低级错误 ---------------- */
  t.section('多段公式混合文本自动修复');
  const mixedNotebook = clone(notebook);
  mixedNotebook.questions[2].formulas[0].latex = '$\\lim_{n\\to\\infty}\\frac{1}{n}=0$，$\\lim_{n\\to\\infty}n=\\infty$';
  const mixedFixture = await exportFixture(t, mixedNotebook, '多段公式');
  if (mixedFixture) {
    t.eq(mixedFixture.math.degraded, 0, '多段公式不应降级');
    t.eq(mixedFixture.math.issues, 0, '多段公式不应产生 MathIssue');
    t.eq(mixedFixture.verification.appendixPresent, false, '多段公式不应出现异常附录');
    t.eq(mixedFixture.verification.strayDelimiters, 0, '多段公式正文不应残留 $');
    t.eq(mixedFixture.verification.latexLeaks, 0, '多段公式正文不应残留 LaTeX');
  }

  /* ---------------- 6. 长文档性能（240 题 / >200 公式） ---------------- */
  t.section('长文档性能');
  const perfNotebook = clone(notebook);
  const seedQuestions = clone(notebook.questions);
  const perfQuestions: any[] = [];
  for (let copy = 0; copy < 12; copy += 1) {
    for (const question of seedQuestions) {
      perfQuestions.push({
        ...clone(question),
        id: `${question.id}-perf-${copy}`,
        number: `${question.number}-${copy}`,
      });
    }
  }
  perfNotebook.questions = perfQuestions;
  const perfOutDir = makeTempDir('atlas-export-math-perf-');
  const perfStart = Date.now();
  let perfResult;
  try {
    perfResult = await exportNotebookWord(perfNotebook, { dataRoot: FIXTURE_DATA_ROOT, outDir: perfOutDir });
  } catch (error) {
    t.fail(`长文档导出抛错：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }
  const perfMs = Date.now() - perfStart;
  if (perfResult?.math) {
    const verifyPerf = verifyDocxFile(perfResult.path, {
      formulas: perfResult.math.formulas,
      rendered: perfResult.math.rendered,
      degraded: perfResult.math.degraded,
      issues: perfResult.math.issues,
    });
    t.ok(perfResult.math.formulas >= 200, `长文档应有 200+ 条公式（实际 ${perfResult.math.formulas}）`);
    t.ok(perfMs < 10_000, `长文档导出耗时目标 <10s（实际 ${perfMs}ms）`);
    t.eq(verifyPerf.oMath, perfResult.math.rendered, '长文档 oMath 应等于 rendered');
    t.eq(perfResult.math.degraded, 0, '长文档不应降级');
    t.note(`性能：${perfQuestions.length} 题 / ${perfResult.math.formulas} 条公式导出耗时 ${perfMs}ms（目标 <10000ms）`);
  }

  /* ---------------- 7. scripts/verify-docx.mjs CLI ---------------- */
  t.section('verify-docx CLI');
  const cliPath = path.resolve(testRoot(), 'scripts', 'verify-docx.mjs');
  t.ok(fs.existsSync(cliPath), 'scripts/verify-docx.mjs 应存在');
  if (fs.existsSync(cliPath)) {
    // 7.1 合法 docx：退出码 0，JSON 摘要 ok=true
    const goodReportPath = path.join(makeTempDir('atlas-cli-good-'), 'report.json');
    const goodRun = spawnSync(process.execPath, [cliPath, fixture.path, '--json-out', goodReportPath], {
      cwd: testRoot(),
      stdio: 'ignore',
      windowsHide: true,
    });
    t.eq(goodRun.status, 0, '合法 DOCX 的 CLI 退出码应为 0');
    t.ok(fs.existsSync(goodReportPath), 'CLI --json-out 应写出 JSON 报告');
    if (fs.existsSync(goodReportPath)) {
      const cliReport = JSON.parse(fs.readFileSync(goodReportPath, 'utf8'));
      t.eq(cliReport.ok, true, '合法 DOCX 的 CLI 摘要 ok=true');
      t.eq(cliReport.oMath, fixture.math.rendered, 'CLI 摘要 oMath 应与 IR rendered 一致');
      t.eq(cliReport.strayDelimiters, 0, 'CLI 摘要 $ 残留=0');
      t.eq(cliReport.latexLeaks, 0, 'CLI 摘要 LaTeX 残留=0');
    }

    // 7.2 故意带残留的 docx：退出码 1，issues 非空
    const badOutDir = makeTempDir('atlas-cli-bad-');
    const badDocxPath = path.join(badOutDir, 'bad-math.docx');
    const badDocument = new Document({
      sections: [
        {
          children: [new Paragraph({ children: [new TextRun('正文残留 $\\frac{a}{b}$ 与 x^2')] })],
        },
      ],
    });
    fs.writeFileSync(badDocxPath, await Packer.toBuffer(badDocument));
    const badReportPath = path.join(badOutDir, 'report.json');
    const badRun = spawnSync(process.execPath, [cliPath, badDocxPath, '--json-out', badReportPath], {
      cwd: testRoot(),
      stdio: 'ignore',
      windowsHide: true,
    });
    t.eq(badRun.status, 1, '残留 DOCX 的 CLI 退出码应为 1（失败退出码非 0）');
    if (fs.existsSync(badReportPath)) {
      const badReport = JSON.parse(fs.readFileSync(badReportPath, 'utf8'));
      t.eq(badReport.ok, false, '残留 DOCX 的 CLI 摘要 ok=false');
      t.ok(badReport.strayDelimiters > 0, 'CLI 应统计出 $ 残留');
      t.ok(badReport.latexLeaks > 0, 'CLI 应统计出 LaTeX 残留');
      t.ok(Array.isArray(badReport.issues) && badReport.issues.length > 0, 'CLI 应列出 issues');
    }

    // 7.3 文件不存在：参数错误退出码 2
    const missingRun = spawnSync(process.execPath, [cliPath, path.join(badOutDir, 'missing.docx')], {
      cwd: testRoot(),
      stdio: 'ignore',
      windowsHide: true,
    });
    t.eq(missingRun.status, 2, '文件不存在的 CLI 退出码应为 2');
  }

  /* ---------------- 8. docx-verify 抗误报样本 ---------------- */
  t.section('docx-verify 抗误报：英文标识符 / 溯源附录 / Unicode / 货币');
  const sampleOutDir = makeTempDir('atlas-verify-samples-');
  const sampleDocument = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            children: [new TextRun('正文标识符：question_id 与 PENDING_REVIEW 都是字段名，不是 LaTeX 下标。')],
          }),
          new Paragraph({ children: [new TextRun('金额：A. More than $1.2 million. B. More than $3 million.')] }),
          new Paragraph({ children: [new TextRun('正文 Unicode：AC = √(AB²+AD²)')] }),
          new Paragraph({ children: [new TextRun('题目与原图溯源')] }),
          new Paragraph({ children: [new TextRun('ID AB12CD · 截图状态 PENDING_REVIEW · question_id 短码 AB12CD')] }),
        ],
      },
    ],
  });
  const samplePath = path.join(sampleOutDir, 'verify-samples.docx');
  fs.writeFileSync(samplePath, await Packer.toBuffer(sampleDocument));
  const sampleVerify = verifyDocxFile(samplePath);
  t.eq(sampleVerify.ok, true, `标识符/货币/Unicode 警告样本应通过（issues=${sampleVerify.issues.join('；')}）`);
  t.eq(sampleVerify.latexLeaks, 0, 'question_id / PENDING_REVIEW 不应算 LaTeX 泄漏');
  t.eq(sampleVerify.strayDelimiters, 0, '货币 $ 不应算数学定界符残留');
  t.ok(sampleVerify.currencyDollars >= 2, `应识别货币美元（实际 ${sampleVerify.currencyDollars}）`);
  t.ok(sampleVerify.unicodeMath >= 3, `应统计正文 Unicode 数学符号（实际 ${sampleVerify.unicodeMath}）`);
  t.ok(sampleVerify.warnings.some((warning) => warning.includes('Unicode')), 'Unicode 残留应作为 warning 单列');
  t.eq(sampleVerify.mathAppendixPresent, false, '样本不应有「公式转换异常」附录');
  t.ok(sampleVerify.traceAppendixPresent, '应识别「题目与原图溯源」附录');
  const strictSample = verifyDocxMath(fs.readFileSync(samplePath), { failOnUnicodeResidue: true });
  t.eq(strictSample.ok, false, 'strict 模式下正文 Unicode 残留应导致 ok=false');
  t.ok(strictSample.issues.some((issue) => issue.includes('Unicode')), 'strict 模式 issues 应说明 Unicode 残留');

  const residueDocument = new Document({
    sections: [
      { children: [new Paragraph({ children: [new TextRun('真正的残留：$x^2$ 与 x_1 + y_2')] })] },
    ],
  });
  const residuePath = path.join(sampleOutDir, 'verify-residue.docx');
  fs.writeFileSync(residuePath, await Packer.toBuffer(residueDocument));
  const residueVerify = verifyDocxFile(residuePath);
  t.eq(residueVerify.ok, false, '真正的 $ / LaTeX 残留应导致校验失败');
  t.ok(residueVerify.strayDelimiters >= 2, `应统计 $ 定界符残留（实际 ${residueVerify.strayDelimiters}）`);
  t.ok(residueVerify.latexLeaks >= 2, `x_1 / y_2 应算 LaTeX 下标残留（实际 ${residueVerify.latexLeaks}）`);

  t.section('溯源附录标识符抗误报');
  // v1.6.3 起 Word 导出不再追加溯源附录；这里用手工 docx 验证校验器仍能识别旧附录标识符。
  const traceDir = makeTempDir('atlas-trace-verify-');
  const tracePath = path.join(traceDir, 'trace-appendix.docx');
  const traceDocument = new Document({
    sections: [
      {
        children: [
          new Paragraph({ children: [new TextRun('题目与原图溯源')] }),
          new Paragraph({ children: [new TextRun('question_id 2B53AA · PAGE_FALLBACK · 第 21 页')] }),
        ],
      },
    ],
  });
  fs.writeFileSync(tracePath, await Packer.toBuffer(traceDocument));
  const traceVerify = verifyDocxFile(tracePath);
  t.eq(traceVerify.ok, true, `溯源附录中的 question_id 不应导致校验失败（issues=${traceVerify.issues.join('；')}）`);
  t.eq(traceVerify.latexLeaks, 0, '溯源附录标识符不应算 LaTeX 泄漏');
  t.ok(traceVerify.traceAppendixPresent, '应识别「题目与原图溯源」附录');
  t.eq(traceVerify.mathAppendixPresent, false, 'trace-fixture 不应出现「公式转换异常」附录');

  /* ---------------- 9. 真实数据回归（只读） ---------------- */
  t.section('真实数据回归：微积分 / 英语阅读 / 英语听力 / 管理学');
  const REAL_ROOT = 'E:\\ATLAS\\03-数据\\notebooks';
  const realCases = [
    { id: '6cbed091-1698-42d8-b776-5898d818d64a', name: '微积分', expectFormulas: 2040 },
    { id: 'b058d3bc-98fb-4232-90fb-5752f434b481', name: '英语阅读', expectFormulas: 0 },
    { id: 'b627b9d5-4c67-4ea8-8c78-33f4a977ef47', name: '我的英语听力', expectFormulas: 0 },
    { id: 'd4f99d42-db83-40a9-9df5-17d109d25d71', name: '管理学', expectFormulas: 0 },
  ];
  for (const realCase of realCases) {
    const notebookPath = path.join(REAL_ROOT, realCase.id, 'notebook.json');
    if (!fs.existsSync(notebookPath)) {
      t.note(`未找到真实笔记「${realCase.name}」，跳过该真实数据回归`);
      continue;
    }
    const dataRoot = path.resolve(path.dirname(notebookPath), '..', '..', '..');
    const realNotebook = JSON.parse(fs.readFileSync(notebookPath, 'utf8').replace(/^\uFEFF/, ''));
    const realStart = Date.now();
    let realResult;
    try {
      realResult = await exportNotebookWord(realNotebook, { dataRoot, outDir: makeTempDir('atlas-real-') });
    } catch (error) {
      t.fail(`真实笔记「${realCase.name}」导出抛错：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      continue;
    }
    const realMs = Date.now() - realStart;
    if (!realResult.math) {
      t.fail(`真实笔记「${realCase.name}」缺少 ExportResult.math`);
      continue;
    }
    const realVerify = verifyDocxFile(realResult.path, {
      formulas: realResult.math.formulas,
      rendered: realResult.math.rendered,
      degraded: realResult.math.degraded,
      issues: realResult.math.issues,
    });
    const visibleText = docxVisibleText(readDocxXml(fs.readFileSync(realResult.path)));
    t.eq(realResult.math.formulas, realCase.expectFormulas, `「${realCase.name}」formulas 应为 ${realCase.expectFormulas}`);
    t.eq(realResult.math.degraded, 0, `「${realCase.name}」不应有降级公式`);
    t.eq(realResult.math.issues, 0, `「${realCase.name}」不应有 MathIssue`);
    t.eq(realVerify.ok, true, `「${realCase.name}」DOCX 校验应通过（issues=${realVerify.issues.join('；')}）`);
    t.eq(realVerify.oMath, realResult.math.rendered, `「${realCase.name}」oMath 应等于 rendered`);
    t.eq(realVerify.strayDelimiters, 0, `「${realCase.name}」不应残留 $ 定界符`);
    t.eq(realVerify.latexLeaks, 0, `「${realCase.name}」不应残留 LaTeX 源码`);
    if (realCase.expectFormulas === 0) {
      t.eq(realResult.math.rendered, 0, `「${realCase.name}」应为纯文本导出（oMath=0）`);
      t.eq(realVerify.mathAppendixPresent, false, `「${realCase.name}」不应出现「公式转换异常」附录`);
    }
    if (realCase.name === '微积分') {
      t.eq(realResult.math.formulas, 2040, '微积分公式数应保持 2040（本次修复不回归）');
      t.eq(realVerify.oMath, 2040, '微积分 oMath 应保持 2040');
      t.eq(realVerify.unicodeMath, 0, '微积分正文不应残留 Unicode 公式字符');
      t.ok(realVerify.media > 0, `微积分 Word 应嵌入截图（实际 ${realVerify.media} 张）`);
    }
    if (realCase.name === '英语阅读') {
      t.ok(visibleText.includes('______'), '英语阅读正文应保留填空线 ______');
      t.ok(!visibleText.includes('公式转换异常'), '英语阅读不应出现公式转换异常附录');
    }
    if (realCase.name === '我的英语听力') {
      t.ok(visibleText.includes('$1.2 million'), '听力正文应保留货币金额 $1.2 million');
      t.ok(visibleText.includes('Unit 2 · CONVERSATION 2'), '听力章节标题应保持正文');
      t.ok(realVerify.currencyDollars >= 5, `应识别至少 5 个货币美元（实际 ${realVerify.currencyDollars}）`);
    }
    t.note(
      `真实数据「${realCase.name}」：formulas=${realResult.math.formulas} oMath=${realVerify.oMath} degraded=${realResult.math.degraded} ` +
        `stray=${realVerify.strayDelimiters} latex=${realVerify.latexLeaks} currency=${realVerify.currencyDollars} ` +
        `unicode=${realVerify.unicodeMath} ok=${realVerify.ok} 耗时 ${realMs}ms`,
    );
  }

  t.note('export-math：math-fixture 整份导出校验通过（OMML 数对齐、$ / LaTeX / Unicode 残留 0）');
}
