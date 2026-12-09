/**
 * v1.6.3 · 题目识别码与跨笔记检索
 */
import type { TestContext } from './helpers';
import { normalizeQuestionCode, questionCode } from '../shared/question-code';
import { findQuestionByCode } from '../electron/lib/question-lookup';

function notebook(id: string, name: string, questionIds: string[]): any {
  return {
    id,
    name,
    createdAt: 1,
    updatedAt: 2,
    sourceImages: [],
    questions: questionIds.map((questionId, index) => ({
      id: questionId,
      number: String(index + 1),
      original: `题目 ${questionId}`,
    })),
  };
}

export default async function run(t: TestContext): Promise<void> {
  t.section('识别码生成');
  const code = questionCode('8f3a2c19-b7d4-4c8e-9a10-abcdef123456');
  t.eq(code, 'ATL-8F3A2C19B7D4', '按 UUID 前 12 位稳定生成');
  t.eq(questionCode('8f3a2c19-b7d4-4c8e-9a10-abcdef123456'), code, '同一 UUID 重复生成一致');
  t.eq(normalizeQuestionCode('atl 8f3a2c19b7d4'), code, '用户输入大小写/空格/前缀均归一化');
  t.eq(normalizeQuestionCode('8F3A2C19B7D4'), code, '无前缀也可检索');

  t.section('跨笔记检索');
  const books = [
    notebook('nb-1', '微积分', ['8f3a2c19-b7d4-4c8e-9a10-abcdef123456', '11111111-1111-1111-1111-111111111111']),
    notebook('nb-2', '英语阅读', ['22222222-2222-2222-2222-222222222222']),
  ];
  const found = findQuestionByCode('ATL-8F3A2C19B7D4', books);
  t.eq(found?.notebook.id, 'nb-1', '应命中所属笔记');
  t.eq(found?.question.id, '8f3a2c19-b7d4-4c8e-9a10-abcdef123456', '应命中题目');
  t.eq(findQuestionByCode('ATL-FFFFFFFFFFFF', books), null, '不存在识别码返回 null');
  t.eq(findQuestionByCode('', books), null, '空识别码返回 null');
}
