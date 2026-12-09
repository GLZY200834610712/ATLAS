import type { Notebook } from '../../shared/types';
import { normalizeQuestionCode, questionCode } from '../../shared/question-code';

export interface QuestionCodeMatch {
  notebook: Notebook;
  question: Notebook['questions'][number];
}

/** 跨笔记按识别码查找题目；识别码由题目 UUID 稳定派生。 */
export function findQuestionByCode(codeInput: string, notebooks: Notebook[]): QuestionCodeMatch | null {
  const code = normalizeQuestionCode(codeInput);
  if (!code) return null;
  for (const notebook of notebooks) {
    for (const question of notebook.questions ?? []) {
      if (questionCode(question.id) === code) return { notebook, question };
    }
  }
  return null;
}
