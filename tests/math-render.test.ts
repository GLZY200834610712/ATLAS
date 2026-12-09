/**
 * Track D · 统一数学渲染入口（`electron/lib/math-render.ts`）单元测试
 *
 * 覆盖：
 * - 20 类公式逐个渲染成功（输出 docx `Math` 对象），degraded=0、无 issue；
 * - 渲染顺序（normalizeMathSymbols → latexToMath → 原始 latex → plainMathToLatex → strip）；
 * - LRU 缓存（命中/上限 1000/淘汰）；
 * - 非法公式：MathIssue（stage=convert）+ ⚠ 可读文本降级，禁止静默；
 * - 行内 / 独立块切分、中文文本不误伤、`\text{中文}` 支持。
 */

import { Math as DocxMath, TextRun } from 'docx';
import { readFixtureJson, type TestContext } from './helpers';
import {
  clearMathCache,
  convertLatexToMathComponents,
  createDiagnosticsCollector,
  getMathCacheStats,
  latexExpressionToPlainText,
  latexToPlainText,
  renderFormulaField,
  renderMathNode,
  renderRichText,
  renderRichTextBlocks,
  summarizeMathDiagnostics,
  type MathRun,
} from '../electron/lib/math-render';
import { buildMathNodes, type MathOwner } from '../shared/math-ir';

const OWNER: MathOwner = { type: 'formula', questionId: 'q-render', field: 'formulas.latex' };

function isDocxMath(run: MathRun): run is DocxMath {
  return run instanceof DocxMath;
}

function isTextRun(run: MathRun): run is TextRun {
  return run instanceof TextRun;
}

function textOf(runs: MathRun[]): string {
  return runs.filter(isTextRun).map(textOfRun).join('');
}

/** 读取 docx TextRun 的可见文本（docx 没有公开读接口，从 root 结构里取 w:t 的字符串）。 */
function textOfRun(run: MathRun): string {
  const root = (run as unknown as { root?: unknown }).root;
  if (!Array.isArray(root)) return '';
  const chunks: string[] = [];
  for (const child of root) {
    if (child && typeof child === 'object' && (child as { rootKey?: string }).rootKey === 'w:t') {
      const items = (child as { root?: unknown[] }).root;
      if (Array.isArray(items)) {
        for (const item of items) {
          if (typeof item === 'string') chunks.push(item);
        }
      }
    }
  }
  return chunks.join('');
}

interface ExpressionEntry {
  id: string;
  category: string;
  input: string;
}

export default async function run(t: TestContext): Promise<void> {
  clearMathCache();

  /* ---------------- 1. 20 类公式逐个渲染 ---------------- */
  t.section('20 类公式：OMML 渲染');
  const expressions = readFixtureJson<{ expressions: ExpressionEntry[] }>('math', 'expressions.json').expressions;
  const base = expressions.filter((entry) => /^(bare|delimited)-/.test(entry.id));
  t.eq(base.length, 40, 'fixture 应提供 40 条基础表达式');
  let renderedClasses = 0;
  for (const entry of base) {
    const diagnostics = createDiagnosticsCollector();
    const runs = renderFormulaField(entry.input, OWNER, {}, diagnostics);
    const mathRuns = runs.filter(isDocxMath);
    t.ok(mathRuns.length >= 1, `${entry.id} 应渲染出 Word 原生公式（Math）`);
    t.eq(diagnostics.formulas, 1, `${entry.id} 应计 1 条公式`);
    t.eq(diagnostics.rendered, 1, `${entry.id} rendered=1`);
    t.eq(diagnostics.degraded, 0, `${entry.id} 不应降级`);
    t.eq(diagnostics.issues.length, 0, `${entry.id} 不应有 MathIssue`);
    t.ok(!runs.some((item) => isTextRun(item) && textOfRun(item).includes('⚠')), `${entry.id} 不应出现 ⚠ 降级文本`);
    if (mathRuns.length >= 1) renderedClasses += 1;
  }
  t.eq(renderedClasses, 40, '40 条表达式全部渲染为 OMML');

  /* ---------------- 2. 复杂结构公式 ---------------- */
  t.section('复杂结构：矩阵 / 分段函数 / 多行推导');
  const structureCases: Array<[string, string]> = [
    ['\\begin{bmatrix}1&2\\\\3&4\\end{bmatrix}', 'bmatrix 矩阵'],
    ['\\begin{vmatrix}1&2\\\\3&4\\end{vmatrix}', 'vmatrix 行列式'],
    ['\\begin{cases}x+1,&x>0\\\\x-1,&x\\le 0\\end{cases}', 'cases 分段函数'],
    ['f(x)=\\begin{cases}x^2,&x\\ge 0\\\\-x,&x<0\\end{cases}', '带函数名的分段函数'],
    ['\\begin{aligned}x&=1\\\\y&=2\\end{aligned}', 'aligned 多行推导（去 & 后渲染）'],
    ['\\sum_{n=1}^{\\infty}\\frac{1}{n^{2}}', '求和'],
    ['\\lim_{x\\to\\infty}\\left(1+\\frac{1}{x}\\right)^{x}', '极限'],
    ['\\int_{0}^{1}x^{2}\\,dx', '定积分'],
    ['\\frac{\\partial z}{\\partial x}', '偏导数'],
    ['\\text{当 }x>0', '\\text{中文}'],
  ];
  for (const [latex, label] of structureCases) {
    const diagnostics = createDiagnosticsCollector();
    const runs = renderFormulaField(latex, OWNER, {}, diagnostics);
    t.ok(runs.some(isDocxMath), `${label}：应渲染为 Math`);
    t.eq(diagnostics.degraded, 0, `${label}：不应降级`);
    t.eq(diagnostics.issues.length, 0, `${label}：不应有 issue`);
  }

  /* ---------------- 3. 行内混排与块切分 ---------------- */
  t.section('行内混排 / 独立公式块');
  const mixedText = '已知 $x^2=1$，所以 $$y=\\frac{a}{b}$$ 成立。';
  const diagnostics = createDiagnosticsCollector();
  const mixedRuns = renderRichText(mixedText, OWNER, {}, diagnostics);
  t.eq(diagnostics.formulas, 2, '混排文本应计 2 条公式');
  t.eq(diagnostics.rendered, 2, '混排文本 2 条公式均应渲染');
  t.eq(diagnostics.degraded, 0, '混排文本不应降级');
  t.ok(mixedRuns.some(isDocxMath), '混排文本应包含 Math');
  t.ok(mixedRuns.some((item) => isTextRun(item) && textOfRun(item).includes('已知')), '混排文本应保留中文');
  const mixedVisible = textOf(mixedRuns);
  t.ok(!mixedVisible.includes('$'), 'TextRun 里不应残留 $ 定界符');
  t.ok(!/\\\\frac/.test(mixedVisible), 'TextRun 里不应残留 LaTeX 源码');

  const blockDiagnostics = createDiagnosticsCollector();
  const blocks = renderRichTextBlocks(mixedText, OWNER, {}, blockDiagnostics);
  t.ok(blocks.some((block) => block.kind === 'display'), '应切出 display 块');
  t.ok(blocks.some((block) => block.kind === 'text'), '应切出 text 块');
  for (const block of blocks) {
    if (block.kind === 'display') {
      t.ok(block.runs.every(isDocxMath), 'display 块的 runs 应全部是 Math');
    } else {
      t.ok(block.runs.length > 0, 'text 块不应为空');
    }
  }
  t.eq(blockDiagnostics.formulas, 2, '块切分不应重复计数公式');

  /* ---------------- 3b. 英文标题 / 间隔号不误转 ---------------- */
  t.section('英文标题与间隔号不误转');
  const headingOwner: MathOwner = { type: 'section', sectionId: 'sec-1', field: 'heading' };
  const headingCases = ['Unit 2 · CONVERSATION 2', 'A · B', 'In the author’s view, the secret to success is ______.'];
  for (const heading of headingCases) {
    const headingDiagnostics = createDiagnosticsCollector();
    const headingRuns = renderRichText(heading, headingOwner, {}, headingDiagnostics);
    t.eq(headingDiagnostics.formulas, 0, `${JSON.stringify(heading)} 不应渲染成 OMML`);
    t.eq(headingDiagnostics.degraded, 0, `${JSON.stringify(heading)} 不应降级`);
    t.ok(headingRuns.every(isTextRun), `${JSON.stringify(heading)} 应全部是 TextRun`);
    t.eq(textOf(headingRuns).trim(), heading.trim(), `${JSON.stringify(heading)} 文本应原样保留`);
  }
  const mathDotDiagnostics = createDiagnosticsCollector();
  t.ok(
    renderRichText('a·b', OWNER, {}, mathDotDiagnostics).some(isDocxMath),
    'a·b 是数学乘法，应渲染为 OMML',
  );
  t.eq(mathDotDiagnostics.degraded, 0, 'a·b 不应降级');

  /* ---------------- 4. 渲染顺序与兜底 ---------------- */
  t.section('渲染顺序 / stripMathDelimiters 兜底');
  const normalizeCase = createDiagnosticsCollector();
  const normalizeRuns = renderFormulaField('x²+√x=0', OWNER, {}, normalizeCase);
  t.ok(normalizeRuns.some(isDocxMath), 'Unicode 数学应先 normalize 再转 OMML');
  t.eq(normalizeCase.degraded, 0, 'Unicode 数学不应降级');
  const stripCase = createDiagnosticsCollector();
  const stripRuns = renderFormulaField('$\\frac{a}{b}$', OWNER, {}, stripCase);
  t.ok(stripRuns.some(isDocxMath), '带 $ 定界符的字段应去掉定界符后渲染');
  t.eq(stripCase.degraded, 0, '带定界符不应降级');
  const legacySqrt = createDiagnosticsCollector();
  t.ok(renderFormulaField('sqrt(x)', OWNER, {}, legacySqrt).some(isDocxMath), '旧式 sqrt(x) 应渲染');
  t.eq(legacySqrt.degraded, 0, '旧式 sqrt(x) 不应降级');

  /* ---------------- 5. 非法公式：记录 + 降级 ---------------- */
  t.section('非法公式：MathIssue + ⚠ 降级（禁止静默）');
  const invalidCases: Array<[string, string]> = [
    ['\\frac{a}{b', '未配平花括号'],
    ['\\unknownmacro{x}', '未知 LaTeX 命令'],
    ['\\begin{cases}x>0', '缺少 \\end{cases}'],
    ['\\sqrt[3{x}', '方括号/花括号病态'],
  ];
  for (const [input, label] of invalidCases) {
    const invalidDiagnostics = createDiagnosticsCollector();
    const runs = renderFormulaField(input, OWNER, {}, invalidDiagnostics);
    t.eq(invalidDiagnostics.formulas, 1, `${label}：应计 1 条公式`);
    t.eq(invalidDiagnostics.degraded, 1, `${label}：degraded=1`);
    t.eq(invalidDiagnostics.rendered, 0, `${label}：rendered=0`);
    t.ok(invalidDiagnostics.issues.length >= 1, `${label}：必须产生 MathIssue`);
    const issue = invalidDiagnostics.issues[0];
    t.eq(issue?.stage, 'convert', `${label}：issue.stage 应为 convert`);
    t.eq(issue?.owner.field, 'formulas.latex', `${label}：issue 应带 owner`);
    const fallbackRuns = runs.filter(isTextRun);
    t.ok(fallbackRuns.length >= 1, `${label}：应降级为 TextRun`);
    const fallbackXml = textOf(fallbackRuns);
    t.ok(fallbackXml.includes('⚠'), `${label}：降级文本应带 ⚠ 前缀`);
    t.ok(!fallbackXml.includes('\\frac') && !fallbackXml.includes('\\unknownmacro'), `${label}：降级文本不应残留 LaTeX 源码`);
    t.ok(!fallbackXml.includes('$'), `${label}：降级文本不应残留 $`);
    t.ok(
      latexExpressionToPlainText(input).length > 0,
      `${label}：latexExpressionToPlainText 应能给出可读文本`,
    );
  }
  // 不变式：formulas === rendered + degraded
  const invariantDiagnostics = createDiagnosticsCollector();
  for (const input of ['$x^2$', '\\frac{a}{b', '已知 $y=1$。', '\\unknownmacro{x}']) {
    renderRichText(input, OWNER, {}, invariantDiagnostics);
  }
  t.eq(
    invariantDiagnostics.formulas,
    invariantDiagnostics.rendered + invariantDiagnostics.degraded,
    '诊断不变式：formulas === rendered + degraded',
  );

  /* ---------------- 6. 缓存 ---------------- */
  t.section('LRU 缓存（≤1000）');
  clearMathCache();
  const firstDiagnostics = createDiagnosticsCollector();
  renderFormulaField('\\frac{a}{b}', OWNER, {}, firstDiagnostics);
  const secondDiagnostics = createDiagnosticsCollector();
  renderFormulaField('\\frac{a}{b}', OWNER, {}, secondDiagnostics);
  const cacheAfterHit = getMathCacheStats();
  t.ok(cacheAfterHit.hits >= 1, '相同公式第二次应命中缓存');
  t.eq(cacheAfterHit.limit, 1000, '缓存上限应为 1000');
  t.ok(cacheAfterHit.size <= 1000, '缓存条数不应超过上限');
  for (let index = 0; index < 1005; index += 1) {
    convertLatexToMathComponents(`x+${index}+y`);
  }
  const cacheAfterOverflow = getMathCacheStats();
  t.eq(cacheAfterOverflow.size, 1000, '缓存写入超过 1000 条后应淘汰到 1000');
  t.ok(cacheAfterOverflow.evictions >= 5, '应有淘汰记录');
  clearMathCache();
  t.eq(getMathCacheStats().size, 0, 'clearMathCache 应清空缓存');

  /* ---------------- 7. 已构建节点渲染 ---------------- */
  t.section('renderMathNode');
  const nodeDiagnostics = createDiagnosticsCollector();
  const nodes = buildMathNodes('已知 $x^2=1$，求 x。', OWNER, { diagnostics: nodeDiagnostics });
  const nodeBlocks = renderMathNode(nodes[0], {}, nodeDiagnostics);
  t.ok(nodeBlocks.length >= 1, 'renderMathNode 应返回渲染块');
  t.eq(nodeDiagnostics.formulas, 1, 'renderMathNode 应计 1 条公式');
  t.eq(nodeDiagnostics.rendered, 1, 'renderMathNode 应成功渲染');
  t.eq(summarizeMathDiagnostics(nodeDiagnostics).issues.length, 0, 'renderMathNode 不应产生 issue');

  /* ---------------- 8. 可读文本降级 ---------------- */
  t.section('latexToPlainText / latexExpressionToPlainText');
  t.contains(latexToPlainText('$\\frac{a}{b}$'), '/', '分式应转成 a/b 形式');
  t.contains(latexExpressionToPlainText('\\sqrt{x}'), '√', '根号应转成 √');
  t.contains(latexExpressionToPlainText('x^{2}'), '²', '上标应转成 Unicode 上标');
  t.eq(latexToPlainText(''), '', '空输入返回空字符串');

  t.note('math-render：40 条基础表达式 + 10 类复杂结构全部渲染为 OMML，非法公式均记录 issue 并降级');
}
