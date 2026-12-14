import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, CircleAlert, FileText, Info, ListChecks, LoaderCircle, X } from 'lucide-react';
import type { Notebook, QuestionCategory } from '@shared/types';
import {
  QUESTION_CATEGORIES,
  QUESTION_CATEGORY_DESCRIPTION,
  QUESTION_CATEGORY_LABEL,
  describeCategories,
  groupQuestions,
  normalizeCategoryList,
  planCategorySelection,
  type QuestionGroup,
} from '@shared/question-type';
import { cleanError } from '../lib/format';

/** 打开弹窗的入口：report = 生成报告（递进 / 题型分类）；paper = 自主练习试卷。 */
export type ReportDialogMode = 'report' | 'paper';

/** 本次要生成的文档模式。 */
export type ReportExportMode = 'progressive' | 'classified' | 'paper';

/** 提交给父组件的生成请求：界面只负责收集参数，实际导出由主进程完成。 */
export interface ReportGenerateRequest {
  mode: ReportExportMode;
  categories?: QuestionCategory[];
  categoryOverrides?: Record<string, QuestionCategory>;
}

/** 题组内可用于写回人工确认的题目 ID。 */
function groupQuestionIds(group: QuestionGroup): string[] {
  return group.questions
    .map((question) => (typeof question.id === 'string' ? question.id.trim() : ''))
    .filter((id) => id.length > 0);
}

/** 该题组当前人工确认的题型（未确认返回 null）。 */
function chosenCategoryOf(
  group: QuestionGroup,
  overrides: Record<string, QuestionCategory>,
): QuestionCategory | null {
  for (const id of groupQuestionIds(group)) {
    const value = overrides[id];
    if (value) return value;
  }
  return null;
}

/**
 * 数学报告 / 试卷生成弹窗（v1.7）。
 *
 * - 生成报告（initialMode='report'）：先选「递进报告 / 题型分类报告」；
 *   分类报告（以及试卷模式）再勾选题型，题数一律来自 shared/question-type 的
 *   `planCategorySelection`，与主进程导出共用同一套判断，保证界面题数 = 文档题数。
 * - 无法自动判断题型的题组：逐组人工确认，确认结果按组内每个题目 id 写入
 *   `categoryOverrides`，由主进程持久化为 questionType（source=user）；未确认的题组
 *   在生成时排除，导出结果里的 skippedUncategorized 会提示数量。
 * - 生成过程中禁用全部操作；失败在弹窗内展示错误并保留当前选择；成功由父组件关闭。
 *
 * 用 createPortal 挂到 body：.view-layer 长期带 transform，普通 fixed 定位会错位。
 */
export function ReportDialog({
  notebook,
  initialMode,
  onClose,
  onGenerate,
}: {
  notebook: Notebook;
  initialMode: ReportDialogMode;
  onClose: () => void;
  /** 父组件负责 flushSave、beginLocalTask、调用 exporter；失败时 throw，弹窗内展示错误。 */
  onGenerate: (request: ReportGenerateRequest) => Promise<void>;
}) {
  const isPaper = initialMode === 'paper';
  const [reportKind, setReportKind] = useState<'progressive' | 'classified'>('progressive');
  const [categories, setCategories] = useState<QuestionCategory[]>(() => [...QUESTION_CATEGORIES]);
  const [overrides, setOverrides] = useState<Record<string, QuestionCategory>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const showCategories = isPaper || reportKind === 'classified';
  const totalQuestions = notebook.questions.length;

  // 分类选择计划：计数、选中题数、空题型、未确定题组全部来自共享函数（与主进程一致）。
  const plan = useMemo(
    () =>
      planCategorySelection(
        notebook.questions,
        showCategories ? categories : [],
        { overrides },
      ),
    [notebook.questions, showCategories, categories, overrides],
  );

  // 初始无法判断题型的题组（不套用当前人工确认）：用于稳定展示确认列表，
  // 用户确认后仍可回看/改选/取消，而不会从列表中消失。
  const baseUncertainGroups = useMemo(
    () => groupQuestions(notebook.questions).filter((group) => group.uncertain),
    [notebook.questions],
  );

  const allSelected = categories.length === QUESTION_CATEGORIES.length;
  const canGenerate =
    !busy && (!showCategories || (categories.length > 0 && plan.selectedQuestions.length > 0));

  const close = () => {
    if (!busy) onClose();
  };

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [busy, onClose]);

  const toggleCategory = (category: QuestionCategory) => {
    if (busy) return;
    setError(null);
    setCategories((prev) =>
      normalizeCategoryList(
        prev.includes(category) ? prev.filter((item) => item !== category) : [...prev, category],
      ),
    );
  };

  const toggleAllCategories = () => {
    if (busy) return;
    setError(null);
    setCategories(allSelected ? [] : [...QUESTION_CATEGORIES]);
  };

  /** 人工确认某题组的题型：该组每个成员 id 都写入 overrides；再次点击同一题型则取消确认。 */
  const setGroupCategory = (group: QuestionGroup, category: QuestionCategory) => {
    if (busy) return;
    const ids = groupQuestionIds(group);
    if (!ids.length) return;
    setError(null);
    setOverrides((prev) => {
      const next = { ...prev };
      const current = ids.map((id) => next[id]).find((value) => Boolean(value)) ?? null;
      if (current === category) {
        for (const id of ids) delete next[id];
      } else {
        for (const id of ids) next[id] = category;
      }
      return next;
    });
  };

  const submit = async () => {
    if (busy) return;
    if (showCategories) {
      if (!categories.length) {
        setError('请至少选择一种题型');
        return;
      }
      if (!plan.selectedQuestions.length) {
        setError('所选题型没有匹配的题目，请调整题型，或先确认下方无法判断题型的题组');
        return;
      }
    }
    const categoryOverrides = Object.keys(overrides).length > 0 ? overrides : undefined;
    const request: ReportGenerateRequest = isPaper
      ? { mode: 'paper', categories, categoryOverrides }
      : reportKind === 'classified'
        ? { mode: 'classified', categories, categoryOverrides }
        : { mode: 'progressive' };
    setBusy(true);
    setError(null);
    try {
      // 成功后由父组件关闭弹窗，这里保持 busy 直到卸载。
      await onGenerate(request);
    } catch (caught) {
      // 失败原因父组件也会 toast，这里在弹窗内保留可读错误，用户的题型选择不丢失。
      setBusy(false);
      setError(cleanError(caught));
    }
  };

  const footerHint = (() => {
    if (!showCategories) return `递进报告将包含全部 ${totalQuestions} 道题`;
    if (!categories.length) return '请至少选择一种题型';
    if (!plan.selectedQuestions.length) return '所选题型没有匹配的题目';
    const parts = [`已选 ${categories.length} 种题型`, `共 ${plan.selectedQuestions.length} 道题`];
    if (plan.uncertainCount > 0) {
      parts.push(`另有 ${plan.uncertainCount} 道题题型未确定，不会收入文档`);
    }
    return parts.join(' · ');
  })();

  return createPortal(
    <div
      className="overlay"
      style={{ zIndex: 72 }}
      onMouseDown={(event) => event.target === event.currentTarget && close()}
    >
      <div
        className="sheet report-dialog"
        role="dialog"
        aria-modal="true"
        aria-busy={busy}
        aria-labelledby="report-dialog-title"
      >
        <div className="sheet__head">
          <div>
            <h2 className="sheet__title" id="report-dialog-title">
              {isPaper ? '自主练习试卷' : '生成报告'}
            </h2>
            <p className="sheet__sub">
              {isPaper
                ? `从「${notebook.name}」已有的 ${totalQuestions} 道题重新组织一份练习卷：独立排版、按题型分章，不含答案与解析。`
                : `从「${notebook.name}」的 ${totalQuestions} 道已识别题目生成 Word 文档，请先选择报告方式。`}
            </p>
          </div>
          <button className="icon-btn" onClick={close} disabled={busy} aria-label="关闭">
            <X />
          </button>
        </div>

        <div className="sheet__body">
          {isPaper && (
            <section className="report-dialog__section">
              <div className="kind-note">
                <Info />
                <span>
                  试卷只保留题目本身：原图、题干、原始页码、原始题号与唯一识别码；不含答案、步骤、解析与知识点，
                  按题型分章并留出作答空间，适合直接打印练习。
                </span>
              </div>
            </section>
          )}

          {!isPaper && (
            <section className="report-dialog__section">
              <div className="report-dialog__section-head">
                <div>
                  <h3>报告方式</h3>
                  <p>先选择要生成的报告类型，再决定要包含哪些内容。</p>
                </div>
              </div>
              <div className="report-dialog__modes">
                <button
                  type="button"
                  className={`report-dialog__mode${reportKind === 'progressive' ? ' is-active' : ''}`}
                  aria-pressed={reportKind === 'progressive'}
                  disabled={busy}
                  onClick={() => {
                    setReportKind('progressive');
                    setError(null);
                  }}
                >
                  <span className="report-dialog__mode-icon">
                    <FileText />
                  </span>
                  <span className="report-dialog__mode-text">
                    <strong>递进报告</strong>
                    <em>保持现有排版：按原页码与题号递进，包含原题、答案与完整解析。</em>
                  </span>
                  <span className="report-dialog__mode-check" aria-hidden="true">
                    {reportKind === 'progressive' && <Check />}
                  </span>
                </button>
                <button
                  type="button"
                  className={`report-dialog__mode${reportKind === 'classified' ? ' is-active' : ''}`}
                  aria-pressed={reportKind === 'classified'}
                  disabled={busy}
                  onClick={() => {
                    setReportKind('classified');
                    setError(null);
                  }}
                >
                  <span className="report-dialog__mode-icon">
                    <ListChecks />
                  </span>
                  <span className="report-dialog__mode-text">
                    <strong>题型分类报告</strong>
                    <em>只收录勾选的题型，按题型分章集中呈现，保留原题、答案与完整解析。</em>
                  </span>
                  <span className="report-dialog__mode-check" aria-hidden="true">
                    {reportKind === 'classified' && <Check />}
                  </span>
                </button>
              </div>
            </section>
          )}

          {showCategories && (
            <section className="report-dialog__section">
              <div className="report-dialog__section-head">
                <div>
                  <h3>选择题型</h3>
                  <p>
                    {isPaper
                      ? '试卷只包含勾选的题型，按选择题、填空题、计算题、解答题顺序分章。'
                      : '分类报告只包含勾选的题型，各题型内按原页码顺序排列（同一题组内保持原顺序）。'}
                  </p>
                </div>
                <div className="report-dialog__section-side">
                  <span className="report-dialog__selected-total">
                    已选 {plan.selectedQuestions.length} 道
                  </span>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={toggleAllCategories}
                    disabled={busy}
                  >
                    {allSelected ? '取消全选' : '全选'}
                  </button>
                </div>
              </div>
              <div className="report-dialog__types">
                {QUESTION_CATEGORIES.map((category) => {
                  const checked = categories.includes(category);
                  const empty = checked && plan.emptyCategories.includes(category);
                  return (
                    <label
                      key={category}
                      className={`report-dialog__type${checked ? ' is-checked' : ''}${
                        empty ? ' is-empty' : ''
                      }${busy ? ' is-disabled' : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={() => toggleCategory(category)}
                      />
                      <span className="report-dialog__type-main">
                        <span className="report-dialog__type-title">
                          {QUESTION_CATEGORY_LABEL[category]}
                          <span className="report-dialog__count">{plan.counts[category]} 道</span>
                          {empty && <span className="report-dialog__type-empty">无匹配题目</span>}
                        </span>
                        <span className="report-dialog__type-desc">
                          {QUESTION_CATEGORY_DESCRIPTION[category]}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
              {plan.emptyCategories.length > 0 && (
                <p className="report-dialog__hint is-warn">
                  {describeCategories(plan.emptyCategories)}没有匹配的题目，生成时会自动跳过这些章节。
                </p>
              )}
              <p className="report-dialog__hint">
                题型判断与文档导出使用同一套逻辑：这里显示的题数就是文档中的实际题数。
              </p>
            </section>
          )}

          {/* v1.7.1：递进报告不使用题型分类，不显示人工确认区（此前会显示但提交时被忽略）。 */}
          {showCategories && baseUncertainGroups.length > 0 && (
            <section className="report-dialog__section">
              <div className="report-dialog__warn-head">
                <CircleAlert />
                <div>
                  <strong>有 {baseUncertainGroups.length} 组题目无法自动判断题型</strong>
                  <span>
                    这些题目不会被静默丢弃：人工确认后会按所选题型收入文档；不确认则在生成时排除，完成后会提示数量。
                  </span>
                </div>
              </div>
              <div className="report-dialog__uncertain-list">
                {baseUncertainGroups.map((group) => {
                  const chosen = chosenCategoryOf(group, overrides);
                  const ids = groupQuestionIds(group);
                  const number = group.parentNumber || group.questions[0]?.number || '未知';
                  const pageText = group.page ? `来源第 ${group.page} 页` : '来源页码未知';
                  return (
                    <div className="report-dialog__uncertain" key={group.id}>
                      <div className="report-dialog__uncertain-meta">
                        <span>{pageText}</span>
                        <span>
                          原始题号 <strong>{number}</strong>
                        </span>
                        <span>{group.questions.length} 道</span>
                        <span
                          className={`report-dialog__uncertain-flag${chosen ? ' is-on' : ''}`}
                        >
                          {chosen
                            ? `已确认：${QUESTION_CATEGORY_LABEL[chosen]}`
                            : '未确认 · 生成时排除'}
                        </span>
                      </div>
                      <div
                        className="report-dialog__uncertain-actions"
                        role="group"
                        aria-label={`原始题号 ${number} 的题型确认`}
                      >
                        {QUESTION_CATEGORIES.map((category) => (
                          <button
                            type="button"
                            key={category}
                            className={`report-dialog__type-btn${
                              chosen === category ? ' is-active' : ''
                            }`}
                            aria-pressed={chosen === category}
                            disabled={busy || ids.length === 0}
                            title={
                              ids.length === 0
                                ? '这组题目缺少题目 ID，无法保存人工确认'
                                : chosen === category
                                  ? '再次点击取消确认'
                                  : undefined
                            }
                            onClick={() => setGroupCategory(group, category)}
                          >
                            {QUESTION_CATEGORY_LABEL[category]}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
              <p
                className={`report-dialog__hint${plan.uncertainCount > 0 ? ' is-warn' : ''}`}
              >
                {plan.uncertainCount > 0
                  ? `未确认的 ${plan.uncertainGroups.length} 组共 ${plan.uncertainCount} 道题不会收入本次文档；确认后会按所选题型归类。`
                  : '所有无法自动判断的题组都已人工确认；再次点击已选题型可取消确认。'}
              </p>
            </section>
          )}
        </div>

        <div className="sheet__foot">
          <div className={`report-dialog__status${error ? ' is-error' : ''}`}>
            {error ? (
              <>
                <CircleAlert />
                <span>{error}</span>
              </>
            ) : (
              <span>{footerHint}</span>
            )}
          </div>
          <div className="sheet__foot-actions">
            <button className="btn" onClick={close} disabled={busy}>
              取消
            </button>
            <button
              className="btn btn--primary"
              onClick={() => void submit()}
              disabled={!canGenerate}
            >
              {busy ? <LoaderCircle className="spinner" /> : isPaper ? <ListChecks /> : <FileText />}
              {busy ? '正在生成…' : isPaper ? '生成试卷' : '生成报告'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
