import type { Notebook, QuestionItem, SourceImage } from '../../shared/types';

export interface QuestionSolveDeps {
  /** 只求解，不应修改截图/来源图/人工框选字段。 */
  solve: (
    notebook: Notebook,
    question: QuestionItem,
    image: SourceImage,
  ) => Promise<Partial<QuestionItem> | null>;
}

export interface QuestionSolveResult {
  notebook: Notebook;
  done: string[];
  errors: string[];
}

function imageOfQuestion(notebook: Notebook, question: QuestionItem): SourceImage | null {
  const ids = [question.trace?.sourceImageId, question.sourceImageId].filter(
    (id): id is string => Boolean(id),
  );
  for (const id of ids) {
    const image = notebook.sourceImages.find((item) => item.id === id);
    if (image) return image;
  }
  return null;
}

/**
 * v1.6.3：只重新解题，不改截图。
 *
 * 只更新 answer / steps / knowledgePoints / formulas / analysis / source 等解题字段；
 * 失败时中途不返回部分结果，由调用方决定是否保存。
 */
export async function solveQuestionsInNotebook(
  notebook: Notebook,
  questionIds: string[],
  deps: QuestionSolveDeps,
  options: { continueOnError?: boolean } = {},
): Promise<QuestionSolveResult> {
  const ids = Array.isArray(questionIds)
    ? [...new Set(questionIds.map((id) => String(id ?? '').trim()).filter(Boolean))].slice(0, 20)
    : [];
  if (!ids.length) throw new Error('请选择要重新解题的题目');

  const done: string[] = [];
  const errors: string[] = [];
  for (const id of ids) {
    try {
      const question = notebook.questions.find((item) => item.id === id);
      if (!question) throw new Error('题目不存在，可能已被重新生成，请刷新后重试');
      const image = imageOfQuestion(notebook, question);
      if (!image) {
        throw new Error(`第 ${question.number || id} 题没有来源图片，无法重新解题`);
      }
      const solved = await deps.solve(notebook, question, image);
      if (!solved) throw new Error(`第 ${question.number || id} 题重新解题没有返回结果`);
      Object.assign(question, solved, { answerMissing: false });
      done.push(question.number || id);
    } catch (error) {
      if (!options.continueOnError) throw error;
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { notebook, done, errors };
}

/** v1.6.3：重新框选某页后，解这一页上的全部题目（按来源图归属）。 */
export async function solvePageQuestionsInNotebook(
  notebook: Notebook,
  imageId: string,
  deps: QuestionSolveDeps,
): Promise<QuestionSolveResult> {
  const id = String(imageId ?? '').trim();
  if (!id) throw new Error('缺少来源图片 ID');
  const questionIds = notebook.questions
    .filter((question) => question.trace?.sourceImageId === id || question.sourceImageId === id)
    .map((question) => question.id);
  if (!questionIds.length) throw new Error('这一页还没有可重新解题的题目');
  const result = await solveQuestionsInNotebook(notebook, questionIds, deps, {
    continueOnError: true,
  });
  if (result.done.length === 0) {
    throw new Error(result.errors.join('；') || '这一页没有题目解题成功');
  }
  return result;
}
