import { prepareImageReanalysis } from '../electron/lib/image-rerun';

function image(id: string, page: number, regions: any[] = []) {
  return {
    id,
    fileName: `${id}.jpg`,
    relPath: `03-数据/notebooks/nb/images/${id}.jpg`,
    thumbRelPath: null,
    width: 1200,
    height: 1600,
    page,
    status: 'done',
    error: null,
    regions,
    markings: [],
    addedAt: 1,
    analyzedAt: 2,
  };
}

function question(
  id: string,
  sourceImageId: string,
  bbox: [number, number, number, number] | null,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    number: id,
    page: 1,
    type: '解答题',
    original: `题干 ${id}`,
    options: [],
    answer: '',
    steps: [],
    knowledgePoints: [],
    formulas: [],
    source: '',
    analysis: '',
    image: null,
    sourceImageId,
    bbox,
    confidence: 'medium',
    subjectKind: 'stem',
    createdAt: 1,
    ...extra,
  };
}

function makeNotebook(): any {
  const pendingGroup = {
    id: 'group-pending',
    parentQuestionId: 'q-pending',
    parentNumber: '1.13',
    page: 1,
    sourceImageId: 'img-1',
    bbox: [0.1, 0.2, 0.8, 0.5] as [number, number, number, number],
    subparts: [
      { label: '1', state: 'UNCERTAIN', questionId: 'q-pending' },
      { label: '2', state: 'UNCERTAIN', questionId: null },
    ],
    resolution: 'pending',
  };
  return {
    id: 'nb',
    name: '测试笔记',
    subject: 'math',
    customSubject: '',
    kind: 'stem',
    bookName: '',
    startPage: null,
    pageStep: 1,
    questionHint: '',
    analysisNote: '',
    recognizeHandwriting: true,
    includeNotes: true,
    accent: '#0a84ff',
    createdAt: 1,
    updatedAt: 1,
    status: 'ready',
    stats: { images: 2, analyzed: 2, pages: 2, questions: 5, highlights: 3, sections: 0, tokens: 0 },
    usage: { promptTokens: 0, completionTokens: 0, calls: 0 },
    lastError: null,
    sourceImages: [
      image('img-1', 1, [
        { id: 'region-a', x: 0.1, y: 0.1, w: 0.5, h: 0.4, createdAt: 1 },
      ]),
      image('img-2', 2),
    ],
    questions: [
      question('q-pending', 'img-1', null, { scopePending: true }),
      question('q-inside', 'img-1', [0.12, 0.12, 0.3, 0.2]),
      question('q-outside', 'img-1', [0.7, 0.82, 0.2, 0.1]),
      question('q-other-image', 'img-2', [0.1, 0.1, 0.5, 0.3]),
      question('q-child', 'img-1', [0.2, 0.2, 0.2, 0.1], { parentQuestionId: 'q-inside' }),
    ],
    highlights: [
      {
        id: 'h-model-inside',
        text: '模型画书',
        note: '',
        page: 1,
        book: null,
        image: null,
        sourceImageId: 'img-1',
        bbox: [0.12, 0.12, 0.2, 0.05],
        createdAt: 1,
      },
      {
        id: 'h-manual',
        text: '手动画书',
        note: '',
        page: 1,
        book: null,
        image: null,
        sourceImageId: 'img-1',
        bbox: [0.12, 0.12, 0.2, 0.05],
        manual: true,
        createdAt: 1,
      },
    ],
    sections: [],
    mindmap: null,
    mindmapAt: null,
    scope: {
      createdAt: 1,
      questionFilter: 'marked_only',
      groups: [pendingGroup],
      entries: [
        { questionId: 'q-pending', number: '1.13', state: 'UNCERTAIN', reason: 'parent-uncertain' },
        { questionId: 'q-inside', number: '1.13 (1)', state: 'SELECTED', reason: 'sub-mark' },
        { questionId: 'q-other-image', number: '2.1', state: 'SELECTED', reason: 'sub-mark' },
      ],
      unresolvedCount: 1,
      source: 'auto',
    },
  };
}

export default async function run(t: any) {
  t.section('单张重新识别：清理该页待确认与框内旧结果');

  t.section('基础规则');
  {
    const notebook = makeNotebook();
    const plan = prepareImageReanalysis(notebook, 'img-1');
    t.ok(plan.removedQuestionIds.includes('q-pending'), '应删除 scopePending 占位题');
    t.ok(plan.removedQuestionIds.includes('q-inside'), '应删除框内旧题目');
    t.ok(plan.removedQuestionIds.includes('q-child'), '应删除框内旧题目的子题');
    t.ok(!plan.removedQuestionIds.includes('q-outside'), '框外题目应保留');
    t.ok(!plan.removedQuestionIds.includes('q-other-image'), '其它图片的题目应保留');
    t.eq(plan.notebook.questions.length, 2, '清理后应保留 2 道题');
    t.eq(plan.notebook.sourceImages[0].status, 'pending', '目标图片状态应置回 pending');
    t.eq(plan.notebook.sourceImages[0].analyzedAt, null, '目标图片 analyzedAt 应清空');
    t.eq(plan.notebook.sourceImages[1].status, 'done', '其它图片状态不变');
    t.eq(plan.notebook.status, 'partial', '有保留题目时笔记状态应为 partial');
  }

  t.section('scope 清理');
  {
    const plan = prepareImageReanalysis(makeNotebook(), 'img-1');
    t.ok(plan.removedGroupIds.includes('group-pending'), '应移除该页 pending 题组');
    t.eq(plan.notebook.scope.groups.length, 0, '清理后不应残留 pending 组');
    t.ok(
      !plan.notebook.scope.entries.some((entry: any) => entry.questionId === 'q-pending'),
      '应移除已删除题目的 scope entry',
    );
    t.ok(
      !plan.notebook.scope.entries.some((entry: any) => entry.questionId === 'q-inside'),
      '应移除框内旧题目的 scope entry',
    );
    t.ok(
      plan.notebook.scope.entries.some((entry: any) => entry.questionId === 'q-other-image'),
      '其它图片的 scope entry 应保留',
    );
    t.eq(plan.notebook.scope.unresolvedCount, 0, 'unresolvedCount 应按剩余 entry 重新计算');
  }

  t.section('画书清理');
  {
    const plan = prepareImageReanalysis(makeNotebook(), 'img-1');
    t.eq(plan.removedHighlightIds.length, 1, '框内模型画书应被移除');
    t.ok(plan.removedHighlightIds.includes('h-model-inside'), '移除的是模型画书');
    t.ok(
      plan.notebook.highlights.some((highlight: any) => highlight.id === 'h-manual'),
      '用户手动划线生成的画书必须保留',
    );
  }

  t.section('没有画框时只清待确认题');
  {
    const notebook = makeNotebook();
    notebook.sourceImages[0].regions = [];
    const plan = prepareImageReanalysis(notebook, 'img-1');
    t.ok(plan.removedQuestionIds.includes('q-pending'), '仍应删除待确认占位题');
    t.ok(!plan.removedQuestionIds.includes('q-inside'), '无框时不能因为整页重识就删除所有题目（只清待确认）');
    t.ok(!plan.removedQuestionIds.includes('q-child'), '无框时子题也应保留');
    t.eq(plan.notebook.questions.length, 4, '无框时保留 4 道正常题');
    t.eq(plan.notebook.highlights.length, 2, '无框时不删除画书');
  }

  t.section('不可变性与错误处理');
  {
    const notebook = makeNotebook();
    const before = JSON.stringify(notebook);
    prepareImageReanalysis(notebook, 'img-1');
    t.eq(JSON.stringify(notebook), before, '不得修改传入的 notebook 对象');
    let threw = false;
    try {
      prepareImageReanalysis(notebook, 'nope');
    } catch {
      threw = true;
    }
    t.ok(threw, '图片不存在时应抛错');
  }
}
