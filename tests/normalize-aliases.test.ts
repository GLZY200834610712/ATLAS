/**
 * v1.6.3 · 解题响应中文键名兼容
 */
import type { TestContext } from './helpers';
import type { Notebook } from '../shared/types';
import { normalizeAnalysis } from '../electron/lib/normalize';

export default async function run(t: TestContext): Promise<void> {
  t.section('中文键名：题号/题目/选项/答案/解析');
  const notebook = {
    id: 'nb',
    name: '微积分',
    kind: 'stem',
    subject: 'math',
    bookName: '微积分',
    analysisNote: '',
    sourceImages: [],
    questions: [],
  } as unknown as Notebook;
  const normalized = normalizeAnalysis(
    {
      questions: [
        {
          题号: '5',
          题目: '幂级数 $\\sum_{n=1}^{\\infty} nx^n$ 的收敛区间为（ ）',
          选项: {
            a: '$(-1,1)$',
            b: '$(-1,1]$',
            c: '$[-1,1)$',
            d: '$[-1,1]$',
          },
          answer: '(a) $(-1,1)$',
          steps: [
            { title: '设通项系数', explanation: '幂级数可写为 $\\sum a_n x^n$。' },
            { title: '求收敛半径', explanation: '比值法得 $R=1$。' },
          ],
          知识点: ['幂级数的收敛半径', '比值判别法'],
          公式: ['$R=1$'],
          解析: '端点均发散，因此收敛区间为 $(-1,1)$。',
        },
      ],
    },
    { notebook, sourceImageId: 'img-1', suggestedPage: 220 },
  );

  t.eq(normalized.questions.length, 1, '应解析出 1 道题');
  const question = normalized.questions[0];
  t.eq(question.number, '5', '题号');
  t.ok(question.original.includes('幂级数'), '题干');
  t.eq(question.options.length, 4, '选项对象应转成 4 个选项');
  t.ok(question.options[0].includes('A.'), '选项应带字母标签');
  t.eq(question.answer, '(a) $(-1,1)$', '答案');
  t.eq(question.steps.length, 2, '步骤');
  t.eq(question.steps[0].title, '设通项系数', '步骤标题');
  t.eq(question.knowledgePoints.length, 2, '知识点');
  t.eq(question.formulas.length, 1, '公式');
  t.ok(question.analysis.includes('收敛区间'), '解析');

  /* ------------------------------------------------------------------ */
  t.section('v1.7 题型分类：question_type / questionType / 题型分类 / category');
  const categoryNormalized = normalizeAnalysis(
    {
      questions: [
        { 题号: '1', 题目: '题目一', 题型分类: '选择题' },
        { 题号: '2', 题目: '题目二', question_type: 'calc', question_type_confidence: 'high' },
        { 题号: '3', 题目: '题目三', questionType: '填空题' },
        { 题号: '4', 题目: '题目四', category: 'solution' },
        // 模型未给分类时，用既有 type 文字做规则兜底（精确标签 high）。
        { 题号: '5', 题目: '题目五', type: '解答题' },
        // 包含式匹配的题型文字给 medium。
        { 题号: '6', 题目: '题目六', type: '解答题（附加）' },
        // 既无分类也没有可判定的题型文字：不写字段（不猜测）。
        { 题号: '7', 题目: '题目七' },
        // 模型分类优先于既有 type 文字。
        { 题号: '8', 题目: '题目八', type: '解答题', question_type: '填空题' },
      ],
    },
    { notebook, sourceImageId: 'img-1', suggestedPage: 10 },
  );
  const byNumber = new Map(categoryNormalized.questions.map((item) => [item.number, item]));
  t.eq(categoryNormalized.questions.length, 8, '题型分类用例应解析出 8 道题');

  const choice = byNumber.get('1');
  t.eq(choice?.questionType, 'choice', '「题型分类」中文键 → choice');
  t.eq(choice?.questionTypeSource, 'model', '模型给出的分类来源为 model');
  t.eq(choice?.questionTypeConfidence, 'medium', '模型未给分类置信度时用 medium');
  t.eq(choice?.type, '题目', '原有 type 文字不被分类覆盖');

  const calc = byNumber.get('2');
  t.eq(calc?.questionType, 'calc', 'question_type → calc');
  t.eq(calc?.questionTypeConfidence, 'high', '模型给出的分类置信度应保留');

  t.eq(byNumber.get('3')?.questionType, 'fill', 'questionType 驼峰别名 → fill');
  t.eq(byNumber.get('4')?.questionType, 'solution', 'category 别名 → solution');

  const fromExactType = byNumber.get('5');
  t.eq(fromExactType?.questionType, 'solution', 'type 文字精确标签应兜底推导分类');
  t.eq(fromExactType?.questionTypeSource, 'rule', '规则兜底来源为 rule');
  t.eq(fromExactType?.questionTypeConfidence, 'high', '精确标签兜底给 high');

  const fromFuzzyType = byNumber.get('6');
  t.eq(fromFuzzyType?.questionType, 'solution', '包含式题型文字也能兜底推导');
  t.eq(fromFuzzyType?.questionTypeConfidence, 'medium', '包含式匹配兜底给 medium');

  const unknown = byNumber.get('7');
  t.eq(unknown?.questionType, undefined, '无法判断时不写 questionType');
  t.eq(unknown?.questionTypeSource, undefined, '无法判断时不写 questionTypeSource');
  t.eq(unknown?.questionTypeConfidence, undefined, '无法判断时不写 questionTypeConfidence');

  const modelWins = byNumber.get('8');
  t.eq(modelWins?.questionType, 'fill', '模型分类优先于既有 type 文字');
  t.eq(modelWins?.type, '解答题', '原有 type 文字保持不变');
}
