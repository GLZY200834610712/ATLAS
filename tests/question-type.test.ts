/**
 * v1.7 · 统一数学题型分类（shared/question-type.ts）回归测试
 *
 * 覆盖契约 §4 / task-1 列出的断言：
 * - 四种题型文字映射（选择题 / 填空题 / 计算题 / 解答题）；
 * - options / 填空 / 证明 / 计算 内容兜底；无法判断必须 null（不猜测）；
 * - 人工 override 与已存 questionType 的优先级；
 * - 题组分组：parentQuestionId、同页 parentNumber、结构化父题号跨相邻页、
 *   同页同号重复题不合并、组内混合题型 → uncertain；
 * - planCategorySelection 过滤 / 按题组计数 / 空题型 / uncertainGroups；
 * - groupQuestions 保持源顺序；planCategorySelection 按原页码→题号→子题号排序（v1.7.2）；applyCategoryOverrides 写入字段；
 * - 识别码不因分组/排序变化（对比 shared/question-code）。
 */

import type { TestContext } from './helpers';
import type { QuestionCategory, QuestionItem } from '../shared/types';
import { questionCode } from '../shared/question-code';
import {
  QUESTION_CATEGORIES,
  QUESTION_CATEGORY_EN,
  QUESTION_CATEGORY_LABEL,
  applyCategoryOverrides,
  categoryFromTypeText,
  classifyQuestion,
  countQuestionsByCategory,
  describeCategories,
  groupQuestions,
  isQuestionCategory,
  naturalCompare,
  normalizeCategory,
  normalizeCategoryList,
  planCategorySelection,
  questionCategoryOf,
} from '../shared/question-type';

/** 构造最小 QuestionItem，旧字段齐全，测试只关心题型相关字段。 */
function q(overrides: Partial<QuestionItem> & Pick<QuestionItem, 'id'>): QuestionItem {
  return {
    id: overrides.id,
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
    createdAt: 0,
    ...overrides,
  } as QuestionItem;
}

function ids(questions: readonly QuestionItem[]): string[] {
  return questions.map((question) => question.id);
}

/** 「无法确定题型」的题组：父题无分类信号，两个小题分别是填空 / 计算。 */
function uncertainGroup(): QuestionItem[] {
  return [
    q({ id: 'u-stem', number: '7', parentNumber: '7', page: 9, type: '题目', original: '第 7 题 请完成下列各小题。' }),
    q({ id: 'u-sub-1', number: '7 (1)', parentNumber: '7', subpart: '1', page: 9, type: '题目', original: '填空：函数定义域是 ______。' }),
    q({ id: 'u-sub-2', number: '7 (2)', parentNumber: '7', subpart: '2', page: 9, type: '题目', original: '计算 1+1 的值。' }),
  ];
}

/** 用于 planCategorySelection：四题型齐全，其中解答题含一个 2 题题组。 */
function selectionQuestions(): QuestionItem[] {
  return [
    q({ id: 'sel-choice', number: '1', page: 1, original: '选出正确选项。', options: ['A. 1', 'B. 2'] }),
    q({ id: 'sel-fill', number: '2', page: 1, original: '填入横线：______' }),
    q({ id: 'sel-calc', number: '3', page: 2, original: '计算 2+3 的值。' }),
    q({ id: 'sel-solution', number: '4', page: 2, type: '解答题', original: '第 4 题' }),
    q({ id: 'sel-solution-2', number: '5', page: 3, original: '证明该命题成立。' }),
    q({ id: 'sel-group-stem', number: '9', parentNumber: '9', page: 5, type: '解答题', original: '第 9 题' }),
    q({ id: 'sel-group-sub', number: '9 (1)', parentNumber: '9', subpart: '1', page: 5, type: '题目', original: '求极限。' }),
  ];
}

export default async function run(t: TestContext): Promise<void> {
  /* ------------------------------------------------------------------ */
  t.section('四种题型文字映射');
  const mappings: Array<[string, QuestionCategory]> = [
    ['选择题', 'choice'],
    ['单选题', 'choice'],
    ['单项选择题', 'choice'],
    ['多项选择题', 'choice'],
    ['判断题', 'choice'],
    ['填空题', 'fill'],
    ['计算题', 'calc'],
    ['解答题', 'solution'],
    ['证明题', 'solution'],
    ['综合题', 'solution'],
  ];
  for (const [text, category] of mappings) {
    t.eq(categoryFromTypeText(text), category, `题型文字「${text}」应映射为 ${category}`);
    t.eq(normalizeCategory(text), category, `normalizeCategory(「${text}」) 应映射为 ${category}`);
  }
  t.eq(normalizeCategory('choice'), 'choice', '规范值 choice 原样返回');
  t.eq(normalizeCategory('fill'), 'fill', '规范值 fill 原样返回');
  t.eq(normalizeCategory('calc'), 'calc', '规范值 calc 原样返回');
  t.eq(normalizeCategory('solution'), 'solution', '规范值 solution 原样返回');
  t.eq(categoryFromTypeText(''), null, '空题型文字无法映射');
  t.eq(normalizeCategory('完全未知的题型'), null, '未知题型文字返回 null（不猜测）');
  t.eq(normalizeCategory(''), null, '空字符串返回 null');
  t.eq(normalizeCategory(null), null, 'null 返回 null');
  t.eq(normalizeCategory(123), null, '非字符串返回 null');
  t.eq(QUESTION_CATEGORIES, ['choice', 'fill', 'calc', 'solution'], '题型统一顺序固定');
  t.eq(QUESTION_CATEGORY_LABEL.solution, '解答题', '中文题型名');
  t.eq(QUESTION_CATEGORY_EN.choice, 'MULTIPLE CHOICE', '英文题型标识');
  t.ok(isQuestionCategory('calc') && !isQuestionCategory('bogus'), 'isQuestionCategory 只接受四种规范值');

  /* ------------------------------------------------------------------ */
  t.section('内容特征兜底：选项 / 填空 / 证明 / 计算');
  const byOptions = classifyQuestion(
    q({ id: 'c-options', original: '选出正确的一项。', options: ['A. 1', 'B. 2', 'C. 3'] }),
  );
  t.eq(byOptions.category, 'choice', '含 2 个以上选项 → 选择题');
  t.eq(byOptions.source, 'options', '来源为选项特征');

  const byFill = classifyQuestion(q({ id: 'c-fill', original: '函数 f(x)=1/x 的定义域是 ______。' }));
  t.eq(byFill.category, 'fill', '题干含填空横线 → 填空题');
  t.eq(byFill.source, 'content', '来源为内容特征');

  const byProof = classifyQuestion(q({ id: 'c-proof', original: '证明：连续函数在闭区间上有界。' }));
  t.eq(byProof.category, 'solution', '题干含证明要求 → 解答题');

  const byCalc = classifyQuestion(q({ id: 'c-calc', original: '计算极限 $\\lim_{x\\to 0}\\frac{\\sin x}{x}$。' }));
  t.eq(byCalc.category, 'calc', '题干以计算要求为主 → 计算题');

  // 题型文字优先于内容特征：type 已明确时不能被题干内容覆盖。
  const typeFirst = classifyQuestion(
    q({ id: 'c-type-first', type: '填空题', original: '证明该命题成立。' }),
  );
  t.eq(typeFirst.category, 'fill', '既有 type 文字优先于内容特征');
  t.eq(typeFirst.source, 'type-text', '来源为题型文字');
  t.eq(typeFirst.confidence, 'high', '精确标签类型文字给 high');
  t.eq(classifyQuestion({ type: '解答题（附加）' }).confidence, 'medium', '包含式匹配的题型文字给 medium');

  /* ------------------------------------------------------------------ */
  t.section('无法判断必须返回 null（禁止猜测）');
  const unknownCases: QuestionItem[] = [
    q({ id: 'u1', original: '阅读下面材料，谈谈你的看法。' }),
    q({ id: 'u2', original: '请回答问题。', type: '未知题型' }),
    q({ id: 'u3', original: '', type: '' }),
    q({ id: 'u4', original: '选出正确的一项。', options: ['A. 1'] }),
  ];
  for (const question of unknownCases) {
    const info = classifyQuestion(question);
    t.eq(info.category, null, `题干「${question.original.slice(0, 12)}」不足以判断时必须返回 null`);
    t.eq(info.source, 'unknown', '无法判断时来源标记为 unknown');
    t.eq(questionCategoryOf(question), null, 'questionCategoryOf 同样返回 null');
  }

  /* ------------------------------------------------------------------ */
  t.section('优先级：人工 override > 已存 questionType > type 文字 > 内容');
  const storedUser = q({
    id: 'p-user',
    type: '解答题',
    original: '第 1 题',
    questionType: 'choice',
    questionTypeSource: 'user',
  });
  t.eq(classifyQuestion(storedUser), {
    category: 'choice',
    source: 'user',
    confidence: 'high',
    reason: '已保存的人工确认题型',
  }, '已存人工确认题型优先级高于 type 文字');

  const overrideWins = classifyQuestion(storedUser, { overrides: { 'p-user': 'solution' } });
  t.eq(overrideWins.category, 'solution', 'override 覆盖已存 questionType');
  t.eq(overrideWins.source, 'user', 'override 来源为人工确认');

  const storedModel = q({
    id: 'p-model',
    type: '填空题',
    original: '第 2 题',
    questionType: 'calc',
    questionTypeSource: 'model',
  });
  const modelInfo = classifyQuestion(storedModel);
  t.eq(modelInfo.category, 'calc', '已存模型分类优先于 type 文字');
  t.eq(modelInfo.source, 'model', '来源为模型');
  t.eq(modelInfo.confidence, 'medium', '模型未给置信度时默认 medium');
  t.eq(
    classifyQuestion({ ...storedModel, questionTypeConfidence: 'high' }).confidence,
    'high',
    '模型给出的置信度应保留',
  );
  const storedGeneric = classifyQuestion({ ...storedModel, questionTypeSource: undefined, questionTypeConfidence: 'low' });
  t.eq(storedGeneric.source, 'stored', '没有来源标记的已存分类视为 stored');
  t.eq(storedGeneric.confidence, 'low', 'stored 分类保留置信度');
  t.eq(classifyQuestion({ id: 'p-override-none', questionType: 'fill' }, { overrides: { other: 'calc' } }).category, 'fill', '无关 override 不影响本题');

  /* ------------------------------------------------------------------ */
  t.section('题组分组：parentQuestionId 链');
  const chainParent = q({ id: 'chain-p', number: '1', parentNumber: '1', page: 3, type: '解答题', original: '第 1 题' });
  const chainChild1 = q({
    id: 'chain-c1', number: '1 (1)', parentNumber: '1', subpart: '1', parentQuestionId: 'chain-p',
    page: 3, type: '解答题', original: '第 1 题 (1)',
  });
  const chainChild2 = q({
    id: 'chain-c2', number: '1 (2)', parentNumber: '1', subpart: '2', parentQuestionId: 'chain-p',
    page: 4, type: '解答题', original: '第 1 题 (2)',
  });
  const chainGroups = groupQuestions([chainParent, chainChild1, chainChild2]);
  t.eq(chainGroups.length, 1, 'parentQuestionId 应把父子题合并为 1 组');
  t.eq(ids(chainGroups[0].questions), ['chain-p', 'chain-c1', 'chain-c2'], '组内保持原始顺序（含跨页小题）');
  t.eq(chainGroups[0].category, 'solution', '组级分类取父题题型');
  t.eq(chainGroups[0].parentNumber, '1', '组记录父题号');
  t.eq(chainGroups[0].page, 3, '组记录页码');

  /* ------------------------------------------------------------------ */
  t.section('题组分组：同页 parentNumber / 跨相邻页结构化父题号');
  const samePage = groupQuestions([
    q({ id: 'sp-stem', number: '2', parentNumber: '2', page: 5, type: '解答题', original: '第 2 题' }),
    q({ id: 'sp-sub', number: '2 (1)', parentNumber: '2', subpart: '1', page: 5, type: '解答题', original: '第 2 题 (1)' }),
  ]);
  t.eq(samePage.length, 1, '同页 parentNumber + 小题应合并');
  t.eq(samePage[0].questions.length, 2, '同页题组包含父题与小题');

  const crossPage = groupQuestions([
    q({ id: 'cp-1', number: '4.17 (1)', parentNumber: '4.17', subpart: '1', page: 10, type: '解答题', original: '第 4.17 题 (1)' }),
    q({ id: 'cp-2', number: '4.17 (2)', parentNumber: '4.17', subpart: '2', page: 11, type: '解答题', original: '第 4.17 题 (2)' }),
  ]);
  t.eq(crossPage.length, 1, '结构化父题号（4.17）允许跨相邻页合并');
  t.eq(ids(crossPage[0].questions), ['cp-1', 'cp-2'], '跨页题组保持原始顺序');

  const nonAdjacent = groupQuestions([
    q({ id: 'na-1', number: '6.3 (1)', parentNumber: '6.3', subpart: '1', page: 10, type: '解答题', original: '第 6.3 题 (1)' }),
    q({ id: 'na-2', number: '6.3 (2)', parentNumber: '6.3', subpart: '2', page: 12, type: '解答题', original: '第 6.3 题 (2)' }),
  ]);
  t.eq(nonAdjacent.length, 2, '结构化父题号只允许跨相邻页，跨两页以上不合并');

  /* ------------------------------------------------------------------ */
  t.section('题组分组：同页同号重复题不合并（识别错误数据）');
  const duplicate = groupQuestions([
    q({ id: 'dup-1', number: '5', parentNumber: '5', page: 7, type: '解答题', original: '重复题一' }),
    q({ id: 'dup-2', number: '5', parentNumber: '5', page: 7, type: '解答题', original: '重复题二' }),
  ]);
  t.eq(duplicate.length, 2, '同页同号且都无小题的重复题不得强行合并');
  t.eq(duplicate[0].questions.length, 1, '重复题各自成组（1）');
  t.eq(duplicate[1].questions.length, 1, '重复题各自成组（2）');
  t.eq(ids(groupQuestions([q({ id: 'lonely', number: '8', page: 1 })])[0].questions), ['lonely'], '单题自成一组');

  /* ------------------------------------------------------------------ */
  t.section('题组分组：组内混合题型 → uncertain（需人工确认）');
  const mixed = groupQuestions(uncertainGroup());
  t.eq(mixed.length, 1, '同页同父题号 + 小题合并为 1 组');
  t.eq(mixed[0].category, null, '组内小题题型冲突且父题无信号时不得猜测组级题型');
  t.eq(mixed[0].uncertain, true, '冲突题组标记为待人工确认');
  t.eq(mixed[0].mixed, true, '冲突题组标记 mixed');
  t.eq(mixed[0].questions.length, 3, '冲突题组不拆散，保留全部成员');

  /* ------------------------------------------------------------------ */
  t.section('分组与展平顺序稳定');
  const ordered = [
    q({ id: 'o0', number: '1', page: 1, type: '解答题', original: '第 1 题' }),
    q({ id: 'o1', number: '2', parentNumber: '2', page: 1, type: '解答题', original: '第 2 题' }),
    q({ id: 'o2', number: '3', page: 1, type: '填空题', original: '第 3 题 ______' }),
    q({ id: 'o3', number: '2 (1)', parentNumber: '2', subpart: '1', parentQuestionId: 'o1', page: 1, type: '解答题', original: '第 2 题 (1)' }),
  ];
  const orderedGroups = groupQuestions(ordered);
  t.eq(orderedGroups.map((group) => ids(group.questions)), [['o0'], ['o1', 'o3'], ['o2']], '组按首题原始下标排序，组内保持原始顺序');
  t.eq(orderedGroups.map((group) => group.firstIndex), [0, 1, 2], 'firstIndex 反映原始下标');
  t.eq(orderedGroups.map((group) => group.index), [0, 1, 2], 'index 为展示顺序');
  t.eq(
    planCategorySelection(ordered, QUESTION_CATEGORIES).selectedQuestions.map((question) => question.id),
    ['o0', 'o1', 'o3', 'o2'],
    '选中题目展平后仍保持 notebook.questions 原始顺序',
  );

  /* ------------------------------------------------------------------ */
  t.section('文档阅读顺序：planCategorySelection 按原页码 → 题号 → 子题号排序（v1.7.2）');
  t.eq(naturalCompare('2', '10'), -1, '自然排序：2 < 10');
  t.eq(naturalCompare('1.9', '1.17'), -1, '自然排序：1.9 < 1.17');
  t.eq(naturalCompare('1.18 (4)', '1.18 (1)'), 1, '自然排序：1.18 (1) < 1.18 (4)');
  const shuffled = [
    q({ id: 'd-late', number: '5', page: 2, type: '解答题', original: '第 5 题' }),
    q({ id: 'd-b2', number: '2 (2)', parentNumber: '2', subpart: '2', page: 1, type: '解答题', original: '第 2 题 (2)' }),
    q({ id: 'd-a', number: '3', page: 1, type: '填空题', original: '第 3 题 ______' }),
    q({ id: 'd-b1', number: '2 (1)', parentNumber: '2', subpart: '1', page: 1, type: '解答题', original: '第 2 题 (1)' }),
    q({ id: 'd-stem', number: '2', parentNumber: '2', page: 1, type: '解答题', original: '第 2 题题干' }),
    q({ id: 'd-1', number: '1', page: 1, type: '选择题', original: '第 1 题', options: ['A. 1', 'B. 2'] }),
  ];
  const shuffledGroups = groupQuestions(shuffled);
  t.eq(
    shuffledGroups.map((group) => ids(group.questions)),
    [['d-late'], ['d-b2', 'd-b1', 'd-stem'], ['d-a'], ['d-1']],
    'groupQuestions 仍按源顺序输出（组内也保持源顺序，兼容旧调用）',
  );
  const shuffledPlan = planCategorySelection(shuffled, QUESTION_CATEGORIES);
  t.eq(
    ids(shuffledPlan.selectedQuestions),
    ['d-1', 'd-stem', 'd-b1', 'd-b2', 'd-a', 'd-late'],
    'planCategorySelection：按页码→主号→子题号排序，题组整体不拆散（主干题在小题前）',
  );
  t.eq(
    ids(shuffledPlan.selectedGroups[1].questions),
    ['d-stem', 'd-b1', 'd-b2'],
    '题组内小题按子题号自然排序（不再受源数组乱序影响）',
  );
  t.eq(shuffledPlan.selectedGroups.map((group) => group.index), [0, 1, 2, 3], '计划里的 group.index 为文档顺序');

  // 跨页题组：整体归位到 anchor 页；后一页的小题跟随题组提前（题组完整性优先）
  const crossSorted = [
    q({ id: 'cs-42', number: '4.2', parentNumber: '4.2', page: 3, type: '填空题', original: '4.2 ______' }),
    q({ id: 'cs-41b', number: '4.1 (4)', parentNumber: '4.1', subpart: '4', page: 4, type: '解答题', original: '4.1 (4)' }),
    q({ id: 'cs-41a', number: '4.1 (1)', parentNumber: '4.1', subpart: '1', page: 3, type: '解答题', original: '4.1 (1)' }),
    q({ id: 'cs-50', number: '5.0', page: 3, type: '填空题', original: '5.0 ______' }),
  ];
  const crossPlan = planCategorySelection(crossSorted, QUESTION_CATEGORIES);
  t.eq(
    ids(crossPlan.selectedQuestions),
    ['cs-41a', 'cs-41b', 'cs-42', 'cs-50'],
    '跨页题组整体归位：4.1 组（含 p4 的 (4)）在 4.2 之前，题组不拆散',
  );

  // 同页同号重复题（都无小题）保持各自成组，不因排序被合并
  const sameNumber = [
    q({ id: 'sn-1', number: '5', parentNumber: '5', page: 7, type: '单选题', original: '题 A', options: ['A. 1', 'B. 2'] }),
    q({ id: 'sn-2', number: '5', parentNumber: '5', page: 7, type: '单选题', original: '题 B', options: ['A. 1', 'B. 2'] }),
  ];
  const snPlan = planCategorySelection(sameNumber, QUESTION_CATEGORIES);
  t.eq(snPlan.groups.length, 2, '同页同号且都无小题：仍为 2 个独立题组');
  t.eq(ids(snPlan.selectedQuestions), ['sn-1', 'sn-2'], '同号重复题按源顺序稳定输出');

  /* ------------------------------------------------------------------ */
  t.section('planCategorySelection：过滤 / 计数 / 空题型');
  const questions = selectionQuestions();
  const allPlan = planCategorySelection(questions, QUESTION_CATEGORIES);
  t.eq(allPlan.requestedCategories, ['choice', 'fill', 'calc', 'solution'], '全选题型按统一顺序');
  t.eq(allPlan.counts, { choice: 1, fill: 1, calc: 1, solution: 4 }, '按题组归类计数（解答题含 2 题题组）');
  t.eq(allPlan.selectedCounts, allPlan.counts, '全选时命中计数与总计数一致');
  t.eq(allPlan.selectedQuestions.length, 7, '全选时展平题目数 = 文档实际题数');
  t.eq(allPlan.selectedGroups.length, allPlan.groups.length, '全选时所有题组都命中');
  t.eq(allPlan.emptyCategories, [], '全选时没有空题型');
  t.eq(allPlan.uncertainCount, 0, '这些数据没有不确定题组');

  const solutionPlan = planCategorySelection(questions, ['solution']);
  t.eq(solutionPlan.selectedGroups.length, 3, '只选解答题 → 3 个题组（含题组）');
  t.eq(solutionPlan.selectedCounts, { choice: 0, fill: 0, calc: 0, solution: 4 }, '只选解答题命中 4 题');
  t.eq(
    ids(solutionPlan.selectedQuestions),
    ['sel-solution', 'sel-solution-2', 'sel-group-stem', 'sel-group-sub'],
    '只选解答题时按原始顺序输出（题组不拆散）',
  );
  t.eq(solutionPlan.counts, allPlan.counts, '未选中的题型计数仍然完整（供界面显示题数）');
  t.eq(solutionPlan.emptyCategories, [], '选中的题型有题目时不算空题型');

  const normalizedPlan = planCategorySelection(questions, ['fill', 'bogus', 'choice', 'choice']);
  t.eq(normalizedPlan.requestedCategories, ['choice', 'fill'], '非法/重复题型去重并按统一顺序');
  t.eq(ids(normalizedPlan.selectedQuestions), ['sel-choice', 'sel-fill'], '按原始顺序展平');
  t.eq(normalizedPlan.emptyCategories, [], '去重后题型都有题目');

  const emptySelection = planCategorySelection(questions, []);
  t.eq(emptySelection.requestedCategories, [], '不选题型时请求列表为空');
  t.eq(emptySelection.selectedGroups.length, 0, '不选题型时不生成题组');
  t.eq(emptySelection.selectedQuestions.length, 0, '不选题型时没有题目');
  t.eq(emptySelection.emptyCategories, [], '不选题型时没有空题型（用户尚未选择）');

  const withoutCalc = questions.filter((question) => question.id !== 'sel-calc');
  const calcPlan = planCategorySelection(withoutCalc, ['calc']);
  t.eq(calcPlan.selectedGroups.length, 0, '数据里没有计算题时选中计算题不命中任何题组');
  t.eq(calcPlan.emptyCategories, ['calc'], '没有匹配题目的题型进入 emptyCategories（不得生成空章节）');

  const emptyDataPlan = planCategorySelection([], ['choice']);
  t.eq(emptyDataPlan.groups.length, 0, '空题目数组返回空题组');
  t.eq(emptyDataPlan.counts, { choice: 0, fill: 0, calc: 0, solution: 0 }, '空数据计数全为 0');
  t.eq(emptyDataPlan.emptyCategories, ['choice'], '空数据时被选题型全部为空');

  const counts = countQuestionsByCategory(questions);
  t.eq(counts.counts, allPlan.counts, 'countQuestionsByCategory 与选择题计划一致');
  t.eq(counts.total, 7, 'countQuestionsByCategory 总题数');
  t.eq(counts.uncertain, 0, 'countQuestionsByCategory 不确定题数');

  /* ------------------------------------------------------------------ */
  t.section('planCategorySelection：不确定题组必须显式暴露');
  const uncertainPlan = planCategorySelection(uncertainGroup(), QUESTION_CATEGORIES);
  t.eq(uncertainPlan.uncertainGroups.length, 1, '题型冲突题组进入 uncertainGroups');
  t.eq(uncertainPlan.uncertainCount, 3, 'uncertainCount 为该题组全部题目数');
  t.eq(uncertainPlan.counts, { choice: 0, fill: 0, calc: 0, solution: 0 }, '不确定题组不计入任何题型');
  t.eq(uncertainPlan.selectedQuestions.length, 0, '不确定题组不静默进入分类文档');
  t.eq(ids(uncertainPlan.uncertainGroups[0].questions), ['u-stem', 'u-sub-1', 'u-sub-2'], '不确定题组不拆散，保留全部成员');

  const mixedPlan = planCategorySelection([...questions, ...uncertainGroup()], QUESTION_CATEGORIES);
  t.eq(mixedPlan.uncertainCount, 3, '混合数据中不确定题数正确');
  t.eq(
    Object.values(mixedPlan.selectedCounts).reduce((sum, value) => sum + value, 0),
    mixedPlan.selectedQuestions.length,
    '各题型命中题数之和 = 展平题目数（界面题数与文档一致）',
  );

  /* ------------------------------------------------------------------ */
  t.section('applyCategoryOverrides：写入人工确认字段');
  const overrides: QuestionItem[] = [
    q({ id: 'ov-a', number: '1', type: '解答题', original: '第 1 题' }),
    q({ id: 'ov-b', number: '2', type: '填空题', original: '第 2 题' }),
  ];
  const at = 1700000000000;
  const changed = applyCategoryOverrides(
    overrides,
    { 'ov-a': 'choice', 'ov-b': 'solution', missing: 'fill', 'ov-c': 'bogus' } as unknown as Record<string, QuestionCategory>,
    at,
  );
  t.eq(changed, 2, '只写入存在且分类合法的题目');
  t.eq(overrides[0].questionType, 'choice', '写入 questionType');
  t.eq(overrides[0].questionTypeSource, 'user', '写入人工来源');
  t.eq(overrides[0].questionTypeConfidence, 'high', '人工确认置信度 high');
  t.eq(overrides[0].questionTypeUpdatedAt, at, '写入确认时间');
  t.eq(overrides[0].type, '解答题', '不改动原有 type 文字');
  t.eq(overrides[0].id, 'ov-a', '不改动题目 id');
  t.eq(overrides[1].questionType, 'solution', '第二题写入正确分类');
  t.eq(
    applyCategoryOverrides(overrides, { 'ov-a': 'choice', 'ov-b': 'solution' }, at + 1),
    0,
    '已确认相同分类时重复写入不计数',
  );
  t.eq(applyCategoryOverrides(overrides, null), 0, 'overrides 为 null 时不修改');
  t.eq(applyCategoryOverrides(undefined, { 'ov-a': 'fill' }), 0, '题目数组为空时不修改');

  /* ------------------------------------------------------------------ */
  t.section('识别码不因分组 / 排序改变（对比 shared/question-code）');
  const codeById = new Map(questions.map((question) => [question.id, questionCode(question.id)]));
  for (const group of allPlan.groups) {
    for (const question of group.questions) {
      t.eq(questionCode(question.id), codeById.get(question.id), `题组内识别码与原始一致：${question.id}`);
    }
  }
  for (const question of allPlan.selectedQuestions) {
    t.eq(questionCode(question.id), codeById.get(question.id), `展平后识别码不变：${question.id}`);
  }
  const groupedCodes = groupQuestions([...questions].reverse()).flatMap((group) =>
    group.questions.map((question) => questionCode(question.id)),
  );
  t.eq(groupedCodes.sort(), [...codeById.values()].sort(), '倒序输入后同一题目集合的识别码完全一致');
  t.eq(questionCode('8f3a2c19-b7d4-4c8e-9a10-abcdef123456'), 'ATL-8F3A2C19B7D4', '识别码规则仍由 shared/question-code 决定');
  t.neq(questionCode('question-a'), questionCode('question-b'), '不同题目识别码不同');

  /* ------------------------------------------------------------------ */
  t.section('题型列表与文案工具');
  t.eq(normalizeCategoryList(['solution', 'choice', 'choice', 'bogus']), ['choice', 'solution'], '列表去重 + 统一顺序 + 丢弃非法值');
  t.eq(normalizeCategoryList(undefined), [], '非数组输入返回空列表');
  t.eq(describeCategories(['calc', 'choice']), '选择题 · 计算题', '题型文案按统一顺序拼接');
  t.eq(describeCategories(QUESTION_CATEGORIES), '全部题型', '全选题型文案');
  t.eq(describeCategories([]), '', '未选题型时文案为空');
}
