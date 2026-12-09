/**
 * Track C · 题目层级与阅读顺序测试（PLAN 4.1 / 4.3）
 *
 * 覆盖：
 *  1. 题号解析全类型（全角/半角、括号/圈号/字母/罗马数字、大题号/小题号/复合题号）；
 *  2. 双栏阅读顺序（x 中心聚类 + 同栏水平重叠验证）、跨栏题头；
 *  3. 父题 bbox：子题并集扩展、保留父题自有 bbox、spanBBox；
 *  4. 跨页/跨栏父子关联 + 合成父节点；
 *  5. 使用 tests/fixtures/notebooks/scope-fixture.json 的 1.13 父题 + 4 小题。
 */

import type { TestContext } from './helpers';
import { loadNotebookFixture } from './helpers';
import {
  formatQuestionNumber,
  isSameMainQuestion,
  mainNumberOf,
  normalizeSubpartLabel,
  parseQuestionNumber,
  questionNumbersMatch,
  subNumberOf,
  subpartLabels,
} from '../shared/question-number';
import {
  analyzeReadingOrder,
  buildHierarchy,
  descendantsOf,
  groupBBoxOf,
  readingOrder,
} from '../shared/hierarchy';
import { coverageOf, rectArea, unionRects } from '../shared/coords';
import type { BBox } from '../shared/types';

type Question = {
  id: string;
  number: string;
  bbox?: BBox | null;
  page?: number | null;
  sourceImageId?: string | null;
  parentNumber?: string | null;
  subpart?: string | null;
  parentQuestionId?: string | null;
  original?: string;
};

function questionsFromFixture(doc: { questions: Array<Record<string, unknown>> }): Question[] {
  return doc.questions.map((question) => ({
    id: String(question.id),
    number: String(question.number),
    bbox: (question.bbox as BBox | null) ?? null,
    page: (question.page as number | null) ?? null,
    sourceImageId: (question.sourceImageId as string | null) ?? null,
    parentNumber: (question.parentNumber as string | null) ?? null,
    subpart: (question.subpart as string | null) ?? null,
    parentQuestionId: (question.parentQuestionId as string | null) ?? null,
    original: typeof question.original === 'string' ? question.original : undefined,
  }));
}

export default async function run(t: TestContext): Promise<void> {
  /* ================================================================ */
  t.section('题号解析：全类型');
  /* ================================================================ */
  const parseCases: Array<{
    input: string;
    main: string | null;
    subpart: string | null;
    level: number;
    normalized: string;
    style: string;
  }> = [
    { input: '1.', main: '1', subpart: null, level: 0, normalized: '1', style: 'main' },
    { input: '1.13', main: '1.13', subpart: null, level: 0, normalized: '1.13', style: 'main' },
    { input: '1.13(1)', main: '1.13', subpart: '1', level: 1, normalized: '1.13(1)', style: 'paren-digit' },
    { input: '1.13（1）', main: '1.13', subpart: '1', level: 1, normalized: '1.13(1)', style: 'paren-digit' },
    { input: '1.13 (1)', main: '1.13', subpart: '1', level: 1, normalized: '1.13(1)', style: 'paren-digit' },
    { input: '12(2)', main: '12', subpart: '2', level: 1, normalized: '12(2)', style: 'paren-digit' },
    { input: '（1）', main: null, subpart: '1', level: 1, normalized: '(1)', style: 'paren-digit' },
    { input: '①', main: null, subpart: '1', level: 1, normalized: '(1)', style: 'circled-digit' },
    { input: '④', main: null, subpart: '4', level: 1, normalized: '(4)', style: 'circled-digit' },
    { input: 'a)', main: null, subpart: 'a', level: 1, normalized: '(a)', style: 'letter' },
    { input: 'A.', main: null, subpart: 'a', level: 1, normalized: '(a)', style: 'letter' },
    { input: '(a)', main: null, subpart: 'a', level: 1, normalized: '(a)', style: 'paren-letter' },
    { input: 'i.', main: null, subpart: 'i', level: 2, normalized: '(i)', style: 'roman' },
    { input: 'ii)', main: null, subpart: 'ii', level: 2, normalized: '(ii)', style: 'roman' },
    { input: '(i)', main: null, subpart: 'i', level: 2, normalized: '(i)', style: 'paren-roman' },
    { input: '(iv)', main: null, subpart: 'iv', level: 2, normalized: '(iv)', style: 'paren-roman' },
    { input: '1-1', main: '1-1', subpart: null, level: 0, normalized: '1-1', style: 'main-dash' },
    { input: '1.13.1', main: '1.13', subpart: '1', level: 1, normalized: '1.13(1)', style: 'paren-digit' },
    { input: '１．１３（１）', main: '1.13', subpart: '1', level: 1, normalized: '1.13(1)', style: 'paren-digit' },
    { input: '第 7 题', main: '7', subpart: null, level: 0, normalized: '7', style: 'main' },
    { input: '题号：1.13', main: '1.13', subpart: null, level: 0, normalized: '1.13', style: 'main' },
    { input: 'Q7', main: '7', subpart: null, level: 0, normalized: '7', style: 'main' },
    { input: 'Ｑ１．１３', main: '1.13', subpart: null, level: 0, normalized: '1.13', style: 'main' },
  ];
  for (const item of parseCases) {
    const parsed = parseQuestionNumber(item.input);
    t.eq(parsed.main, item.main, `解析 main：${item.input}`);
    t.eq(parsed.subpart, item.subpart, `解析 subpart：${item.input}`);
    t.eq(parsed.levelHint, item.level, `解析 levelHint：${item.input}`);
    t.eq(parsed.normalized, item.normalized, `解析 normalized：${item.input}`);
    t.eq(parsed.style, item.style, `解析 style：${item.input}`);
    t.eq(parsed.label, item.input, `保留原始 label：${item.input}`);
  }
  t.eq(parseQuestionNumber('').normalized, '', '空字符串解析为空题号');
  t.eq(parseQuestionNumber('这不是题号').normalized, '', '纯正文解析为空题号');

  t.section('题号工具函数：比较/格式化/小题标签提取');
  t.eq(mainNumberOf('1.13 (2)'), '1.13', 'mainNumberOf 取大题号');
  t.eq(subNumberOf('1.13（2）'), '2', 'subNumberOf 取小题号');
  t.eq(normalizeSubpartLabel('（1）'), '1', 'normalizeSubpartLabel 处理全角括号');
  t.eq(normalizeSubpartLabel('1'), '1', 'normalizeSubpartLabel 处理裸数字小题号');
  t.eq(normalizeSubpartLabel('②'), '2', 'normalizeSubpartLabel 处理圈号');
  t.eq(formatQuestionNumber('1.13', '2'), '1.13(2)', 'formatQuestionNumber 紧凑形式');
  t.eq(formatQuestionNumber('1.13', '2', { space: true }), '1.13 (2)', 'formatQuestionNumber 带空格');
  t.ok(questionNumbersMatch('1.13（1）', '1.13 (1)'), '全角/半角/空格不同写法应视为同一题');
  t.ok(!questionNumbersMatch('1.13', '1.13 (1)'), '大题号与小题号不应视为同一题');
  t.ok(isSameMainQuestion('1.13', '1.13 (4)'), '1.13 与 1.13 (4) 属于同一大题');

  const labels = subpartLabels(
    '1.13 已知函数（1）求最小值；（2）求对称轴；③ 画图；(1) 重复；④ 再来一个；⑤ 第五个',
  );
  t.eq(labels, ['1', '2', '3', '4', '5'], 'subpartLabels 按出现顺序去重提取 (1)(2)①④');
  t.eq(subpartLabels('1.13 没有任何小题'), [], '没有小题标签时返回空数组');
  t.eq(
    subpartLabels('见图中 (1)(2) 两个小问', { limit: 1 }),
    ['1'],
    'subpartLabels limit 生效',
  );

  /* ================================================================ */
  t.section('fixture：1.13 父题 + (1)(2)(3)(4) 子题层级');
  /* ================================================================ */
  const doc = loadNotebookFixture<{ questions: Array<Record<string, unknown>> }>('scope-fixture');
  const fixtureQuestions = questionsFromFixture(doc);
  const fixtureHierarchy = buildHierarchy(fixtureQuestions);

  t.eq(fixtureHierarchy.roots, ['fixture-scope-q-113', 'fixture-scope-q-114'], 'fixture 根节点是 1.13 父题与 1.14');
  t.eq(
    fixtureHierarchy.order,
    [
      'fixture-scope-q-113',
      'fixture-scope-q-113-1',
      'fixture-scope-q-113-2',
      'fixture-scope-q-113-3',
      'fixture-scope-q-113-4',
      'fixture-scope-q-114',
    ],
    'fixture 阅读顺序：父题 → 4 小题 → 1.14',
  );
  const parentNode = fixtureHierarchy.byId['fixture-scope-q-113'];
  t.eq(parentNode.childrenIds.length, 4, '1.13 父题有 4 个子题');
  for (let index = 1; index <= 4; index += 1) {
    const child = fixtureHierarchy.byId[`fixture-scope-q-113-${index}`];
    t.eq(child.parentQuestionId, 'fixture-scope-q-113', `1.13 (${index}) 父题 ID 正确`);
    t.eq(child.level, 1, `1.13 (${index}) 层级为 1`);
    t.eq(child.mainNumber, '1.13', `1.13 (${index}) mainNumber 继承父题`);
    t.eq(child.subpart, String(index), `1.13 (${index}) subpart 正确`);
  }
  t.eq(
    fixtureHierarchy.byId['fixture-scope-q-114'].level,
    0,
    '1.14 是顶级题（level 0）',
  );
  t.eq(parentNode.synthetic, false, 'fixture 父题是真实题目，不是合成节点');
  const parentSpan = parentNode.spanBBox;
  t.ok(parentSpan != null, '父题 spanBBox 存在');
  for (const child of descendantsOf(fixtureHierarchy, parentNode.questionId)) {
    t.near(
      coverageOf(child.bbox!, parentSpan!),
      1,
      1e-6,
      `父题 spanBBox 覆盖子题 ${child.subpart} 的 bbox`,
    );
  }

  /* ================================================================ */
  t.section('父题 bbox：子题并集扩展 + 保留自有 bbox');
  /* ================================================================ */
  const unionQuestions: Question[] = [
    { id: 'u-parent', number: '1.20', bbox: null, page: 1, sourceImageId: 'img-1' },
    { id: 'u-1', number: '1.20 (1)', bbox: [0.1, 0.2, 0.8, 0.08], page: 1, sourceImageId: 'img-1' },
    { id: 'u-2', number: '1.20 (2)', bbox: [0.1, 0.32, 0.8, 0.08], page: 1, sourceImageId: 'img-1' },
    { id: 'u-3', number: '1.20 (3)', bbox: [0.1, 0.44, 0.8, 0.08], page: 1, sourceImageId: 'img-1' },
  ];
  const unionHierarchy = buildHierarchy(unionQuestions);
  const unionParent = unionHierarchy.byId['u-parent'];
  t.ok(unionParent.bbox != null, '父题没有 bbox 时应由子题并集生成 bbox');
  const childrenUnion = unionRects([
    [0.1, 0.2, 0.8, 0.08],
    [0.1, 0.32, 0.8, 0.08],
    [0.1, 0.44, 0.8, 0.08],
  ])!;
  t.near(coverageOf(childrenUnion, unionParent.bbox!), 1, 1e-6, '父题 bbox 应完整包住子题并集');
  t.ok(
    rectArea(unionParent.bbox!) >= rectArea(childrenUnion),
    '父题 bbox 面积不小于子题并集（允许 1% 扩展）',
  );
  t.ok(
    rectArea(unionParent.bbox!) <= rectArea(childrenUnion) * 1.2,
    '父题 bbox 不应比子题并集大太多（≤ 20%）',
  );

  // 父题自己有 bbox 时保留原 bbox（不被子题并集覆盖）。
  const keepQuestions: Question[] = [
    { id: 'k-parent', number: '1.21', bbox: [0.05, 0.1, 0.9, 0.3], page: 1, sourceImageId: 'img-1' },
    { id: 'k-1', number: '1.21 (1)', bbox: [0.1, 0.15, 0.8, 0.06], page: 1, sourceImageId: 'img-1' },
  ];
  const keepHierarchy = buildHierarchy(keepQuestions);
  t.eq(keepHierarchy.byId['k-parent'].bbox, [0.05, 0.1, 0.9, 0.3], '父题自有 bbox 应保留');
  t.near(
    coverageOf(keepHierarchy.byId['k-1'].bbox!, keepHierarchy.byId['k-parent'].spanBBox!),
    1,
    1e-6,
    '父题 spanBBox 覆盖子题',
  );
  t.ok(groupBBoxOf(keepHierarchy, 'k-parent') != null, 'groupBBoxOf 返回父题组 bbox');

  /* ================================================================ */
  t.section('双栏阅读顺序：左栏 y 排序 → 右栏 y 排序');
  /* ================================================================ */
  const twoColumn: Question[] = [
    { id: 'L1', number: '2.1', bbox: [0.05, 0.12, 0.42, 0.1], page: 2 },
    { id: 'L2', number: '2.2', bbox: [0.05, 0.28, 0.42, 0.1], page: 2 },
    { id: 'L3', number: '2.3', bbox: [0.05, 0.44, 0.42, 0.1], page: 2 },
    { id: 'R1', number: '2.4', bbox: [0.55, 0.12, 0.42, 0.1], page: 2 },
    { id: 'R2', number: '2.5', bbox: [0.55, 0.28, 0.42, 0.1], page: 2 },
  ];
  t.eq(readingOrder(twoColumn), ['L1', 'L2', 'L3', 'R1', 'R2'], '双栏页面按栏内 y 排序');
  const twoColumnAnalysis = analyzeReadingOrder(twoColumn);
  t.eq(twoColumnAnalysis.groups.length, 1, '同一页归为一组');
  t.eq(twoColumnAnalysis.groups[0].columns, 2, '检测到 2 栏');
  t.ok(
    (twoColumnAnalysis.groups[0].splitX ?? 0) > 0.45 && (twoColumnAnalysis.groups[0].splitX ?? 0) < 0.55,
    `双栏分界 x 应在 0.45~0.55（实际 ${twoColumnAnalysis.groups[0].splitX}）`,
  );
  t.eq(twoColumnAnalysis.columnOf.L2, 0, '左栏题目栏号为 0');
  t.eq(twoColumnAnalysis.columnOf.R1, 1, '右栏题目栏号为 1');

  // 跨栏题头（整页宽）应排在两栏内容之前，且不破坏栏内顺序。
  const crossColumnHeader: Question[] = [
    { id: 'H', number: '2.0', bbox: [0.05, 0.05, 0.9, 0.05], page: 3 },
    { id: 'LA', number: '2.1', bbox: [0.05, 0.14, 0.42, 0.1], page: 3 },
    { id: 'LB', number: '2.1 (1)', bbox: [0.05, 0.28, 0.42, 0.08], page: 3 },
    { id: 'RA', number: '2.2', bbox: [0.55, 0.14, 0.42, 0.1], page: 3 },
    { id: 'RB', number: '2.2 (1)', bbox: [0.55, 0.28, 0.42, 0.08], page: 3 },
  ];
  t.eq(
    readingOrder(crossColumnHeader),
    ['H', 'LA', 'LB', 'RA', 'RB'],
    '跨栏题头排最前，然后左栏从上到下，再到右栏',
  );

  // 单栏页面即使题目缩进不同也不应误判成双栏。
  const singleColumn: Question[] = [
    { id: 'S1', number: '3.1', bbox: [0.1, 0.1, 0.8, 0.08], page: 4 },
    { id: 'S2', number: '3.2', bbox: [0.06, 0.3, 0.88, 0.08], page: 4 },
    { id: 'S3', number: '3.3', bbox: [0.12, 0.5, 0.76, 0.08], page: 4 },
  ];
  const singleAnalysis = analyzeReadingOrder(singleColumn);
  t.eq(singleAnalysis.groups[0].columns, 1, '缩进不同的单栏题目不应误判成双栏');
  t.eq(readingOrder(singleColumn), ['S1', 'S2', 'S3'], '单栏按 y 排序');

  /* ================================================================ */
  t.section('跨页 / 跨栏父子关联');
  /* ================================================================ */
  const crossPage: Question[] = [
    { id: 'cp-parent', number: '3.1', bbox: [0.06, 0.7, 0.88, 0.2], page: 10, sourceImageId: 'img-a' },
    { id: 'cp-child', number: '3.1 (1)', bbox: [0.08, 0.1, 0.8, 0.1], page: 11, sourceImageId: 'img-b' },
  ];
  const crossPageHierarchy = buildHierarchy(crossPage);
  t.eq(
    crossPageHierarchy.byId['cp-child'].parentQuestionId,
    'cp-parent',
    '父题在第 10 页、小题在第 11 页时按编号前缀跨页关联',
  );
  t.eq(readingOrder(crossPage), ['cp-parent', 'cp-child'], '跨页阅读顺序按页码排序');

  const crossColumnChildren: Question[] = [
    { id: 'cc-parent', number: '4.1', bbox: [0.05, 0.05, 0.9, 0.08], page: 12 },
    { id: 'cc-left-1', number: '4.1 (1)', bbox: [0.05, 0.2, 0.42, 0.1], page: 12 },
    { id: 'cc-left-2', number: '4.1 (2)', bbox: [0.05, 0.4, 0.42, 0.1], page: 12 },
    { id: 'cc-right-1', number: '4.1 (3)', bbox: [0.55, 0.2, 0.42, 0.1], page: 12 },
    { id: 'cc-right-2', number: '4.1 (4)', bbox: [0.55, 0.4, 0.42, 0.1], page: 12 },
  ];
  const crossColumnHierarchy = buildHierarchy(crossColumnChildren);
  for (const childId of ['cc-left-1', 'cc-left-2', 'cc-right-1', 'cc-right-2']) {
    t.eq(
      crossColumnHierarchy.byId[childId].parentQuestionId,
      'cc-parent',
      `跨栏子题 ${childId} 应挂到 4.1 父题`,
    );
  }
  t.eq(
    crossColumnHierarchy.order,
    ['cc-parent', 'cc-left-1', 'cc-left-2', 'cc-right-1', 'cc-right-2'],
    '跨栏父题之后先左栏子题、再右栏子题',
  );

  /* ================================================================ */
  t.section('合成父节点：只识别出 (1)(2) 时按大题号补父题');
  /* ================================================================ */
  const syntheticQuestions: Question[] = [
    { id: 's-1', number: '(1)', bbox: [0.1, 0.2, 0.8, 0.06], page: 5, parentNumber: '5.1' },
    { id: 's-2', number: '(2)', bbox: [0.1, 0.3, 0.8, 0.06], page: 5, parentNumber: '5.1' },
  ];
  const syntheticHierarchy = buildHierarchy(syntheticQuestions);
  const syntheticRoots = syntheticHierarchy.roots.filter((id) => syntheticHierarchy.byId[id].synthetic);
  t.eq(syntheticRoots.length, 1, '只给小题号时应合成 1 个父节点');
  const syntheticParent = syntheticHierarchy.byId[syntheticRoots[0]];
  t.eq(syntheticParent.synthetic, true, '合成父节点 synthetic=true');
  t.eq(syntheticParent.mainNumber, '5.1', '合成父节点大题号正确');
  t.eq(syntheticParent.childrenIds.sort(), ['s-1', 's-2'], '两个小题挂到合成父节点');
  t.ok(syntheticParent.bbox != null, '合成父节点 bbox 由子题并集生成');
  t.eq(
    syntheticHierarchy.byId['s-1'].level,
    1,
    '合成父节点下的子题层级为 1',
  );

  // 模型 parent_number = 自身大题号的顶级题不能被误认为子题。
  const topLevelWithSelfParent: Question[] = [
    { id: 'top-1', number: '6.1', bbox: [0.06, 0.1, 0.88, 0.2], page: 6, parentNumber: '6.1' },
    { id: 'top-2', number: '6.2', bbox: [0.06, 0.4, 0.88, 0.2], page: 6, parentNumber: '6.2' },
  ];
  const topHierarchy = buildHierarchy(topLevelWithSelfParent);
  t.eq(topHierarchy.roots.sort(), ['top-1', 'top-2'], '顶级题的 parent_number=自身大题号时仍是根节点');
}
