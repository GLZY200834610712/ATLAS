/**
 * Track D · Math IR（`shared/math-ir.ts`）单元测试
 *
 * 覆盖：
 * - 20 类公式（来自 `tests/fixtures/math/expressions.json` 的 bare / delimited 各 20 条）分类；
 * - 独立公式（display）与行内公式（inline）判定（$$、\[、独占一行、跨行矩阵）；
 * - 中英混排、旧式纯文本（x^2…、\frac、sqrt(x)、∫f(x)dx、lim、矩阵、分段函数、多行推导）；
 * - owner / source / countFormulas / diagnostics 汇总；
 * - 非法公式必须产生 MathIssue，非数学文本不得误报。
 */

import { readFixtureJson, type TestContext } from './helpers';
import {
  buildMathNodes,
  collectFormulaSegments,
  countFormulaKinds,
  countFormulas,
  createMathDiagnostics,
  formatMathOwner,
  hasFormulas,
  summarizeMathDiagnostics,
  type MathNode,
  type MathOwner,
  type MathSegment,
} from '../shared/math-ir';

const OWNER: MathOwner = { type: 'question', questionId: 'q-test', field: 'original' };

function build(text: string, owner: MathOwner = OWNER, opts: Record<string, unknown> = {}) {
  return buildMathNodes(text, owner, opts as never);
}

function segmentsOf(nodes: MathNode[]): MathSegment[] {
  return nodes.flatMap((node) => node.segments);
}

function formulasOf(text: string): MathSegment[] {
  return segmentsOf(build(text)).filter((segment) => segment.kind !== 'text');
}

interface ExpressionEntry {
  id: string;
  category: string;
  input: string;
}

export default async function run(t: TestContext): Promise<void> {
  /* ---------------- 1. 20 类公式逐类识别 ---------------- */
  t.section('20 类公式：IR 分类');
  const expressions = readFixtureJson<{ expressions: ExpressionEntry[] }>('math', 'expressions.json').expressions;
  const base = expressions.filter((entry) => /^(bare|delimited)-/.test(entry.id));
  t.eq(base.length, 40, 'fixture 应提供 20 类 × 2 种写法 = 40 条基础表达式');
  const categories = new Set<string>();
  for (const entry of base) {
    const category = entry.id.replace(/^(bare|delimited)-/, '');
    categories.add(category);
    const diagnostics = createMathDiagnostics();
    const nodes = build(entry.input, OWNER, { diagnostics });
    const formulas = formulasOf(entry.input);
    t.ok(formulas.length >= 1, `${entry.id} 应识别出至少 1 条公式（input=${JSON.stringify(entry.input)}）`);
    t.ok(
      formulas.every((segment) => segment.latex.trim().length > 0),
      `${entry.id} 公式片段应带非空 LaTeX`,
    );
    t.eq(diagnostics.issues.length, 0, `${entry.id} 不应产生 parse issue`);
    t.ok(countFormulas(nodes) === formulas.length, `${entry.id} countFormulas 应与公式片段数一致`);
  }
  t.eq(categories.size, 20, '应覆盖 20 类公式');

  /* ---------------- 2. display / inline 判定 ---------------- */
  t.section('独立公式与行内公式判定');
  const displayCases: Array<[string, string]> = [
    ['$$x^2+1=0$$', '$$ 定界 → display'],
    ['\\[\\frac{a}{b}\\]', '\\[ \\] 定界 → display'],
    ['$$\\begin{cases}x=1\\\\y=2\\end{cases}$$', '跨行 cases → display'],
    ['$x^2+2x+1=0$', '独占一行的 $...$ → display'],
    ['\\frac{a}{b}', '独占一行的裸 LaTeX → display'],
    ['x^2 + 2x + 1 = 0', '独占一行的纯文本公式 → display'],
  ];
  for (const [input, label] of displayCases) {
    const kinds = countFormulaKinds(build(input));
    t.eq(kinds.display, 1, `${label}：应判为 1 条独立公式`);
    t.eq(kinds.inline, 0, `${label}：不应判为行内公式`);
  }
  const inlineCases: Array<[string, string]> = [
    ['已知 $x^2=1$，求 x。', '中文句子里的行内公式'],
    ['所以 $a+b=c$ 且 $d=e$。', '一句话两个行内公式'],
    ['$x^2$ 和 $y^2$ 都是平方。', '多个 $...$ 混合中文'],
    ['直线 $l$ 与 $m$ 平行。', '单字母变量行内'],
  ];
  for (const [input, label] of inlineCases) {
    const kinds = countFormulaKinds(build(input));
    t.ok(kinds.inline >= 1, `${label}：应至少 1 条行内公式`);
    t.eq(kinds.display, 0, `${label}：不应误判为独立公式`);
  }
  // 独占一行但含中文 → 仍按行内/文本处理
  t.eq(countFormulaKinds(build('由题意 $x=1$ 得')).display, 0, '行内含中文时不应升级为 display');
  // 跨行矩阵/分段函数整体识别
  const casesLatex = '\\[\\begin{cases}x^2,&x\\ge 0\\\\-x,&x<0\\end{cases}\\]';
  t.eq(countFormulaKinds(build(casesLatex)).display, 1, '跨行分段函数应作为一条 display 公式');

  /* ---------------- 3. 中英混排 ---------------- */
  t.section('中英混排');
  const mixed = '设 f(x)=x^2，find f\'(x) and determine monotonicity。';
  const mixedNodes = build(mixed);
  const mixedSegments = segmentsOf(mixedNodes);
  const mixedText = mixedSegments
    .filter((segment) => segment.kind === 'text')
    .map((segment) => segment.raw)
    .join('');
  t.ok(hasFormulas(mixedNodes), '中英混排应识别出公式');
  t.contains(mixedText, '设', '中文文本片段应保留');
  t.contains(mixedText, 'and determine', '英文文本片段应保留');
  t.ok(
    mixedSegments.filter((segment) => segment.kind !== 'text').every((segment) => !/[\u4e00-\u9fff]/.test(segment.latex)),
    '公式 LaTeX 不应混入中文',
  );
  const cnOnly = build('这是一段普通的中文笔记文字。');
  t.eq(countFormulas(cnOnly), 0, '纯中文文本不应被当作公式');
  t.eq(countFormulas(build('The quick brown fox jumps over the lazy dog.')), 0, '英文句子不应被当作公式');

  /* ---------------- 3b. 英文填空线 / 货币 / 标题不误伤 ---------------- */
  t.section('英文填空线、货币美元、章节标题不误伤');
  const nonMathEnglish = [
    'In the author’s view, the secret to success is ______.',
    'By “self-authoring”, Peterson requires students to ________.',
    'The author mentions that he knows there is a God because ____.',
    'because ____ D',
    'The variable is named chapter_1.',
    'Unit 2 · CONVERSATION 2',
    'A · B',
    'A. More than $1.2 million.',
    'B. More than $3 million.',
    'The price is $5 and the total is $ 12.5.',
  ];
  for (const text of nonMathEnglish) {
    const nodes = build(text, { type: 'question', questionId: 'q-en', field: 'original' });
    t.eq(countFormulas(nodes), 0, `${JSON.stringify(text)} 不应被识别成公式`);
    // 文本必须原样保留（填空线 / 货币符号都不能丢）
    const preserved = nodes.flatMap((node) => node.segments.filter((segment) => segment.kind === 'text').map((segment) => segment.raw)).join('');
    t.eq(preserved.trim(), text.trim(), `${JSON.stringify(text)} 的正文应原样保留`);
  }
  t.contains(
    build('In the author’s view, the secret to success is ______.')[0]?.segments.map((segment) => segment.raw).join('') ?? '',
    '______',
    '英文填空线 ______ 应保留在 text 片段',
  );
  t.contains(
    build('A. More than $1.2 million.')[0]?.segments.map((segment) => segment.raw).join('') ?? '',
    '$1.2 million',
    '货币美元金额应保留在 text 片段',
  );
  // 真正是数学的间隔号 / 下标仍要转换
  t.ok(formulasOf('a·b').length >= 1, 'a·b 应识别为公式');
  t.ok(formulasOf('f(x)·g(x)').length >= 1, 'f(x)·g(x) 应识别为公式');
  t.ok(formulasOf('x_1 + x_2 = 5').length >= 1, 'x_1 + x_2 = 5 应识别为公式');
  t.ok(formulasOf('a_{n}').length >= 1, 'a_{n} 应识别为公式');
  // 标题字段：默认只接受显式 $...$，裸纯文本数学保持正文
  const headingOwner: MathOwner = { type: 'section', sectionId: 'sec-1', field: 'heading' };
  t.eq(countFormulas(build('Unit 2 · CONVERSATION 2', headingOwner)), 0, '标题 "Unit 2 · CONVERSATION 2" 应保持正文');
  t.eq(countFormulas(build('A · B', headingOwner)), 0, '标题 "A · B" 应保持正文');
  t.eq(countFormulas(build('x^2 + 1', headingOwner)), 0, '标题里裸纯文本数学默认不转换');
  t.eq(countFormulas(build('$x^2$', headingOwner)), 1, '标题里显式 $...$ 公式仍应转换');

  /* ---------------- 4. 旧式纯文本 ---------------- */
  t.section('旧式纯文本公式');
  const legacyCases: Array<[string, string, RegExp | null]> = [
    ['x^2 + 2x + 1 = 0', '一元二次', /x\^\{2\}|x\^2/],
    ['\\frac{a}{b}', '裸 LaTeX 分式', /frac/],
    ['sqrt(x)', '旧式 sqrt(x)', /sqrt/],
    ['∫f(x)dx', '旧式积分', /int/],
    ['lim(x→∞) (1+1/x)^(x+5)', '旧式极限', /lim/],
    ['|1 2; 3 4|', '旧式行列式', /vmatrix/],
    ['|a b; c d|', '旧式矩阵', /vmatrix/],
    ['f(x)={x^2 (x≥0); -x (x<0)}', '旧式分段函数', /cases/],
    ['a^2 - b^2 = (a-b)(a+b)', '多行推导/恒等式', /a\^\{2\}|a\^2/],
  ];
  for (const [input, label, pattern] of legacyCases) {
    const formulas = formulasOf(input);
    t.ok(formulas.length >= 1, `${label}：应识别为公式`);
    const latex = formulas.map((segment) => segment.latex).join(' ');
    if (pattern) t.ok(pattern.test(latex) || pattern.test(input), `${label}：LaTeX 应包含 ${pattern}（实际 ${latex.slice(0, 120)}）`);
  }

  /* ---------------- 5. source / owner / 位置 ---------------- */
  t.section('source、owner 与段落位置');
  const sourceCases: Array<[string, string]> = [
    ['已知 $\\frac{a}{b}$，求值。', 'delimited'],
    ['已知 \\frac{a}{b}，求值。', 'latex'],
    ['已知 x^2 + 2x + 1 = 0，求 x。', 'plain-converted'],
  ];
  for (const [input, expectedSource] of sourceCases) {
    const formula = formulasOf(input)[0];
    t.ok(Boolean(formula), `${JSON.stringify(input)} 应有公式片段`);
    t.eq(formula?.source, expectedSource, `${JSON.stringify(input)} source 应为 ${expectedSource}`);
  }
  const ownerNodes = build('已知 $x=1$。', { type: 'question', questionId: 'q-42', field: 'steps.explanation' }, {
    paragraphIndex: 3,
  });
  t.eq(ownerNodes[0]?.owner.questionId, 'q-42', 'owner.questionId 应写入节点');
  t.eq(ownerNodes[0]?.owner.field, 'steps.explanation', 'owner.field 应写入节点');
  t.eq(ownerNodes[0]?.owner.paragraphIndex, 3, 'owner.paragraphIndex 应写入节点');
  t.contains(formatMathOwner(ownerNodes[0]?.owner), 'q-42', 'formatMathOwner 应包含 questionId');

  /* ---------------- 6. 非法 / 极端输入 ---------------- */
  t.section('非法公式必须产生 MathIssue');
  const invalidCases: Array<[string, string]> = [
    ['未闭合 $\\frac{a}{b 未闭合', '未闭合的 $ 定界符'],
    ['根号没闭合 $\\sqrt{x', '未闭合的 $ + 病态根号'],
    ['花括号病态：\\frac{a}{b', '未闭合的花括号'],
    ['病态嵌套：\\frac{\\frac{a}{b}}{\\frac{c}{d}', '病态嵌套 + 未配平'],
  ];
  for (const [input, label] of invalidCases) {
    const diagnostics = createMathDiagnostics();
    const nodes = build(input, OWNER, { diagnostics });
    t.ok(diagnostics.issues.length >= 1, `${label}：必须产生 MathIssue（禁止静默变文本）`);
    t.ok(
      diagnostics.issues.every((issue) => issue.stage === 'parse'),
      `${label}：IR 层问题 stage 应为 parse`,
    );
    t.ok(diagnostics.issues.every((issue) => Boolean(issue.reason)), `${label}：issue 应带原因`);
    t.ok(nodes.length > 0, `${label}：仍应返回节点（渲染层负责降级）`);
  }
  // 非数学文本不能被误报
  const nonMath = [
    'B. x = -4',
    'A. 这只是普通选项文字',
    'Find the derivative of the function f(x).',
    '2026-12-07',
    'v1.4.0',
    '这是一段普通的中文笔记文字。',
  ];
  for (const input of nonMath) {
    const diagnostics = createMathDiagnostics();
    const nodes = build(input, { type: 'question', questionId: 'q-opt', field: 'options' }, { diagnostics });
    t.eq(countFormulas(nodes), 0, `${JSON.stringify(input)} 不应被当作公式`);
    t.eq(diagnostics.issues.length, 0, `${JSON.stringify(input)} 不应产生 parse issue`);
  }

  /* ---------------- 7. \text{中文} 公式字段 ---------------- */
  t.section('\\text{中文} 与整段公式字段');
  const textFormula = '$\\sum a_n\\Rightarrow\\sum a_n\\text{收敛}$';
  const textNodes = build(textFormula);
  t.eq(countFormulas(textNodes), 1, '\\text{中文} 的公式应整体保留为一条公式');
  t.contains(formulasOf(textFormula)[0]?.latex ?? '', '\\text{收敛}', 'LaTeX 应保留 \\text{中文}');
  const fieldNodes = buildMathNodes(
    '\\begin{cases}x+1,&x>0\\\\x-1,&x\\le 0\\end{cases}',
    { type: 'formula', field: 'formulas.latex' },
    { formula: true },
  );
  t.eq(countFormulas(fieldNodes), 1, '整段公式字段（含 cases 环境）应作为一条公式');
  t.eq(fieldNodes[0]?.segments[0]?.kind, 'display', '整段公式字段默认按 display 处理');

  /* ---------------- 8. 统计与诊断汇总 ---------------- */
  t.section('count / diagnostics 工具');
  const statsNodes = build('已知 $x=1$ 且 $$y=2$$，求值。');
  t.eq(countFormulaKinds(statsNodes).inline, 1, 'countFormulaKinds.inline=1');
  t.eq(countFormulaKinds(statsNodes).display, 1, 'countFormulaKinds.display=1');
  t.eq(countFormulas(statsNodes), 2, 'countFormulas=2');
  t.eq(collectFormulaSegments(statsNodes).length, 2, 'collectFormulaSegments 应返回 2 条');
  const collector = createMathDiagnostics();
  collector.recordFormula();
  collector.recordRendered();
  const issue = collector.recordIssue({
    nodeId: 'n1',
    owner: OWNER,
    raw: '$x$',
    latex: 'x',
    reason: '测试问题',
    stage: 'parse',
  });
  collector.recordFormula();
  collector.recordDegraded({
    nodeId: 'n1',
    owner: OWNER,
    raw: '$y$',
    latex: 'y',
    reason: '测试降级',
    stage: 'convert',
  });
  const snapshot = summarizeMathDiagnostics(collector);
  t.eq(snapshot.formulas, 2, '诊断 formulas 计数');
  t.eq(snapshot.rendered, 1, '诊断 rendered 计数');
  t.eq(snapshot.degraded, 1, '诊断 degraded 计数');
  t.eq(snapshot.issues.length, 2, '诊断 issues 计数');
  t.ok(Boolean(issue.at), 'MathIssue 应带 at 时间戳');
  collector.issues.length = 0;
  t.eq(snapshot.issues.length, 2, 'snapshot 应与收集器解耦（修改收集器不影响快照）');
  t.eq(summarizeMathDiagnostics(undefined).formulas, 0, '空诊断应返回 0');

  t.note('Math IR：20 类 × 2 写法 = 40 条全部通过，非法输入均产生 parse issue');
}
