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
}
