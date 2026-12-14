/**
 * v1.7.2 · 题型分类持久化保护回归测试（electron/lib/notebooks.ts + paths）
 *
 * 独立审查 P2 建议：`updateNotebookFromRenderer` 的分类字段保护没有 Node 单测。
 * 本测试用临时 ATLAS_HOME（隔离数据根，不碰真实 03-数据）验证：
 * - 渲染层旧副本自动保存（不带 questionType / 带 model 新值）不会覆盖人工确认（user）或已存分类；
 * - 非 user 分类可被新的非 user 分类覆盖；
 * - 首次写入的 user / model / rule 字段能正常持久化；
 * - 其它题目字段（id / number / page / original / answer …）不被保护逻辑改动。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from './helpers';
import { makeTempDir, removeTempDir } from './helpers';
import type { Notebook, QuestionItem } from '../shared/types';

function question(overrides: Partial<QuestionItem> & Pick<QuestionItem, 'id'>): QuestionItem {
  return {
    id: overrides.id,
    number: '1',
    page: 1,
    type: '单选题',
    original: '原题',
    options: ['A. 1', 'B. 2'],
    answer: 'A',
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
    createdAt: 1,
    ...overrides,
  };
}

export default async function run(t: TestContext): Promise<void> {
  const tempRoot = makeTempDir('atlas-v17-persist-');
  const previousHome = process.env.ATLAS_HOME;
  process.env.ATLAS_HOME = tempRoot;
  try {
    // 必须在设置 ATLAS_HOME 之后再加载 notebooks/paths（paths 会缓存数据根）。
    const notebooks = await import('../electron/lib/notebooks');
    const created = notebooks.createNotebook({
      name: '持久化测试',
      subject: 'math',
      kind: 'stem',
      bookName: '测试册',
    });
    t.ok(Boolean(created.id), '临时笔记已创建（隔离数据根）');
    const notebookId = created.id;

    /* -------------------- 1. 首次写入：user / model / rule 持久化 -------------------- */
    const firstQuestions: QuestionItem[] = [
      question({ id: 'p-user', number: '1', questionType: 'choice', questionTypeSource: 'user', questionTypeConfidence: 'high', questionTypeUpdatedAt: 100 }),
      question({ id: 'p-model', number: '2', type: '填空题', questionType: 'fill', questionTypeSource: 'model', questionTypeConfidence: 'medium' }),
      question({ id: 'p-rule', number: '3', type: '解答题', questionType: 'solution', questionTypeSource: 'rule', questionTypeConfidence: 'high' }),
      question({ id: 'p-none', number: '4', type: '题目' }),
    ];
    const savedFirst = notebooks.updateNotebookFromRenderer({ ...created, questions: firstQuestions });
    t.eq(savedFirst.questions.length, 4, '首次保存 4 道题');
    const diskFirst = notebooks.loadNotebook(notebookId);
    t.eq(diskFirst?.questions.map((item) => item.questionType), ['choice', 'fill', 'solution', undefined], '首次保存的 user/model/rule/无分类 字段正确落盘');
    t.eq(diskFirst?.questions.map((item) => item.questionTypeSource), ['user', 'model', 'rule', undefined], '来源字段正确落盘');

    /* -------------------- 2. 渲染层旧副本保存：不得覆盖已存分类 -------------------- */
    // 模拟渲染层持有一份旧副本：不含 questionType*（或携带过期的非 user 值）。
    const staleQuestions: QuestionItem[] = [
      question({ id: 'p-user', number: '1', page: 10, original: '用户编辑后的题干' }), // 旧副本无分类；应保留 user=choice
      question({ id: 'p-model', number: '2', type: '填空题', questionType: 'choice', questionTypeSource: 'model' }), // 新 model 值可覆盖旧 model
      question({ id: 'p-rule', number: '3', type: '解答题' }), // 旧副本无分类；保留 rule=solution
      question({ id: 'p-none', number: '4', type: '题目', questionType: 'calc', questionTypeSource: 'model' }), // 首次非 user 分类可写入
    ];
    const savedSecond = notebooks.updateNotebookFromRenderer({ ...created, questions: staleQuestions });
    const byId = new Map(savedSecond.questions.map((item) => [item.id, item]));
    t.eq(byId.get('p-user')?.questionType, 'choice', '旧副本保存后：user 分类保留');
    t.eq(byId.get('p-user')?.questionTypeSource, 'user', '旧副本保存后：user 来源保留');
    t.eq(byId.get('p-user')?.questionTypeUpdatedAt, 100, '旧副本保存后：questionTypeUpdatedAt 保留');
    t.eq(byId.get('p-user')?.page, 10, '保护逻辑不阻止其它字段更新（page）');
    t.eq(byId.get('p-user')?.original, '用户编辑后的题干', '保护逻辑不阻止其它字段更新（original）');
    t.eq(byId.get('p-model')?.questionType, 'choice', '非 user 分类可被新的非 user 值覆盖');
    t.eq(byId.get('p-rule')?.questionType, 'solution', 'rule 分类在旧副本保存后保留');
    t.eq(byId.get('p-none')?.questionType, 'calc', '原本无分类的题可写入新的 model 分类');

    /* -------------------- 3. user 分类不可被新的 model/rule 值覆盖 -------------------- */
    const tryOverride: QuestionItem[] = [
      question({ id: 'p-user', number: '1', questionType: 'fill', questionTypeSource: 'model', questionTypeConfidence: 'high' }),
      question({ id: 'p-model', number: '2', type: '填空题' }),
      question({ id: 'p-rule', number: '3', type: '解答题', questionType: 'choice', questionTypeSource: 'model' }),
      question({ id: 'p-none', number: '4', type: '题目' }),
    ];
    const savedThird = notebooks.updateNotebookFromRenderer({ ...created, questions: tryOverride });
    const third = new Map(savedThird.questions.map((item) => [item.id, item]));
    t.eq(third.get('p-user')?.questionType, 'choice', 'user 分类不会被新的 model 值覆盖');
    t.eq(third.get('p-user')?.questionTypeSource, 'user', 'user 来源不会被 model 覆盖');
    t.eq(third.get('p-model')?.questionType, 'choice', '非 user 分类在旧副本无分类时保留磁盘值（上一轮已为 choice）');
    t.eq(third.get('p-rule')?.questionType, 'choice', 'rule 兜底分类可被更新的 model 值覆盖（规则非人工确认）');
    t.eq(third.get('p-rule')?.questionTypeSource, 'model', '被 model 覆盖后来源更新为 model');

    /* -------------------- 4. 清空人工确认：磁盘字段清空后旧副本不会“复活” -------------------- */
    // 模拟主进程 questions:set-type(null)：直接把磁盘上的 user 字段清掉并保存。
    const loaded = notebooks.loadNotebook(notebookId);
    t.ok(Boolean(loaded), '可从磁盘重新加载笔记');
    if (loaded) {
      const target = loaded.questions.find((item) => item.id === 'p-user');
      if (target) {
        delete target.questionType;
        delete target.questionTypeSource;
        delete target.questionTypeConfidence;
        delete target.questionTypeUpdatedAt;
      }
      notebooks.saveNotebook(loaded);
      // 渲染层随后拿到新数据（已无字段）再保存：不应恢复旧 user 值
      const afterClear = notebooks.loadNotebook(notebookId);
      t.eq(afterClear?.questions.find((item) => item.id === 'p-user')?.questionType, undefined, '清除人工确认后 questionType 不再存在');
      const resaved = notebooks.updateNotebookFromRenderer({
        ...(afterClear as Notebook),
        questions: (afterClear?.questions ?? []).map((item) =>
          item.id === 'p-user' ? { ...item, original: '清空后再编辑' } : item,
        ),
      });
      t.eq(resaved.questions.find((item) => item.id === 'p-user')?.questionType, undefined, '清空后渲染层再保存不会复活旧分类');
    }

    /* -------------------- 5. 不修改源数组对象 -------------------- */
    const before = staleQuestions[0].questionType;
    notebooks.updateNotebookFromRenderer({ ...created, questions: staleQuestions });
    t.eq(staleQuestions[0].questionType, before, 'updateNotebookFromRenderer 不就地改写调用方传入的旧题目对象（无突变）');

    /* -------------------- 6. 文件落盘位置在隔离数据根内 -------------------- */
    const notebookFile = path.join(tempRoot, '03-数据', 'notebooks', notebookId, 'notebook.json');
    t.ok(fs.existsSync(notebookFile), 'notebook.json 写入隔离 ATLAS_HOME（不碰真实 03-数据）');
  } finally {
    if (previousHome === undefined) delete process.env.ATLAS_HOME;
    else process.env.ATLAS_HOME = previousHome;
    removeTempDir(tempRoot);
  }
}
