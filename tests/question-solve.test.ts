/**
 * v1.6.3 · 单题/多题“重新解题”纯逻辑
 */
import type { TestContext } from './helpers';
import type { Notebook, QuestionItem } from '../shared/types';
import {
  solvePageQuestionsInNotebook,
  solveQuestionsInNotebook,
} from '../electron/lib/question-solve';

function makeNotebook(): Notebook {
  const question = {
    id: 'q-1',
    number: '7',
    page: 12,
    type: '解答题',
    original: '已知函数 f(x)=x²，求 f(2)。',
    options: [],
    answer: '旧答案',
    steps: [{ title: '旧步骤', explanation: '旧过程' }],
    knowledgePoints: [],
    formulas: [],
    analysis: '旧解析',
    source: '',
    image: '03-数据/notebooks/nb/q-1.jpg',
    sourceImageId: 'img-1',
    trace: {
      sourceImageId: 'img-1',
      bbox: [0.1, 0.2, 0.5, 0.3],
      screenshot: { status: 'MATCHED', bbox: [0.1, 0.2, 0.5, 0.3] },
    },
    answerMissing: true,
    subjectKind: 'stem',
    createdAt: 1,
    updatedAt: 1,
  } as unknown as QuestionItem;
  return {
    id: 'nb',
    name: '测试笔记',
    subject: 'math',
    kind: 'stem',
    sourceImages: [{ id: 'img-1', relPath: '03-数据/notebooks/nb/page.jpg' }],
    questions: [question],
    usage: { promptTokens: 0, completionTokens: 0, calls: 0 },
  } as unknown as Notebook;
}

export default async function run(t: TestContext): Promise<void> {
  t.section('重新解题：只更新解题字段');
  const notebook = makeNotebook();
  const before = JSON.parse(JSON.stringify(notebook.questions[0]));
  const result = await solveQuestionsInNotebook(notebook, ['q-1'], {
    solve: async (_target, question) => ({
      answer: 'f(2)=4',
      steps: [
        { title: '代入', explanation: '把 x=2 代入' },
        { title: '计算', explanation: '2²=4' },
      ],
      analysis: '新解析',
      knowledgePoints: [{ name: '函数值', explanation: '代入求值', formula: 'f(2)=4' }],
      formulas: [{ id: 'f-1', name: '函数值', latex: 'f(2)=4', plain: 'f(2)=4' }],
      original: question.original,
    }),
  });

  const solved = result.notebook.questions[0];
  t.eq(result.done.length, 1, '应完成 1 道题');
  t.eq(solved.answer, 'f(2)=4', '答案已更新');
  t.eq(solved.steps.length, 2, '步骤已更新');
  t.eq(solved.answerMissing, false, '缺答案标记应清除');
  t.eq(solved.analysis, '新解析', '解析已更新');
  t.eq(solved.image, before.image, '截图路径不应改变');
  t.eq(JSON.stringify(solved.trace), JSON.stringify(before.trace), 'trace/截图框选不应改变');
  t.eq(solved.original, before.original, '题干不应被意外覆盖');

  t.section('重新解题：无来源图时拒绝');
  const noImage = makeNotebook();
  noImage.questions[0].sourceImageId = null;
  noImage.questions[0].trace = null;
  let failed = false;
  try {
    await solveQuestionsInNotebook(noImage, ['q-1'], {
      solve: async () => ({ answer: '不应执行' }),
    });
  } catch (error) {
    failed = String(error).includes('没有来源图片');
  }
  t.eq(failed, true, '无来源图应明确报错');

  t.section('重新解题：失败不产生部分结果');
  const partial = makeNotebook();
  const oldAnswer = partial.questions[0].answer;
  let partialFailed = false;
  try {
    await solveQuestionsInNotebook(partial, ['q-1'], {
      solve: async () => {
        throw new Error('模型失败');
      },
    });
  } catch (error) {
    partialFailed = String(error).includes('模型失败');
  }
  t.eq(partialFailed, true, '模型失败应抛错');
  t.eq(partial.questions[0].answer, oldAnswer, '失败时不应留下部分答案');

  t.section('重新框选后：按来源页批量重新解题');
  const page = makeNotebook();
  const second = JSON.parse(JSON.stringify(page.questions[0]));
  second.id = 'q-2';
  second.number = '8';
  second.sourceImageId = 'img-1';
  second.trace.sourceImageId = 'img-1';
  page.questions.push(second);
  const pageDone = await solvePageQuestionsInNotebook(page, 'img-1', {
    solve: async (_target, question) => ({ answer: `已解 ${question.number}` }),
  });
  t.eq(pageDone.done.length, 2, '应解这一页的 2 道题');
  t.eq(pageDone.notebook.questions[0].answer, '已解 7', '第一题已更新');
  t.eq(pageDone.notebook.questions[1].answer, '已解 8', '第二题已更新');
}
