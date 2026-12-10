import { useEffect, useState } from 'react';
import {
  BookMarked,
  Brain,
  CircleCheck,
  CircleAlert,
  Crop,
  Highlighter,
  ImageOff,
  LoaderCircle,
  Quote,
  ScanSearch,
  Sigma,
  Sparkles,
  TriangleAlert,
  Trash2,
} from 'lucide-react';
import type {
  HighlightItem,
  NoteItem,
  NoteSection,
  QuestionItem,
  ScreenshotStatus,
} from '@shared/types';
import { mediaUrl } from '../lib/format';
import {
  chipToneClass,
  screenshotStatusMeta,
  screenshotStatusOf,
  screenshotStatusTitle,
} from '../lib/v14';
import { Formula, InlineRichText } from './Formula';

export function EditableText({
  value,
  editing,
  multiline,
  className,
  placeholder,
  onSave,
}: {
  value: string;
  editing: boolean;
  multiline?: boolean;
  className?: string;
  placeholder?: string;
  onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => setDraft(value), [value]);

  if (!editing) {
    return (
      <span className={`${className ?? ''}${!value ? ' is-empty' : ''}`} style={{ whiteSpace: 'pre-wrap' }}>
        {value ? <InlineRichText text={value} /> : placeholder || ''}
      </span>
    );
  }

  if (multiline) {
    return (
      <textarea
        className={`inline-edit inline-edit--area${className ? ` ${className}` : ''}`}
        value={draft}
        rows={Math.min(10, Math.max(2, Math.ceil((draft.length || 20) / 44)))}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (draft !== value) onSave(draft);
        }}
        placeholder={placeholder}
      />
    );
  }

  return (
    <input
      className={`inline-edit${className ? ` ${className}` : ''}`}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== value) onSave(draft);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          (event.currentTarget as HTMLInputElement).blur();
        }
      }}
      placeholder={placeholder}
    />
  );
}

function pageChip(page: number | null, prefix = 'P.') {
  if (!page) return null;
  return <span className="chip chip--accent">{prefix}{page}</span>;
}

/** 截图状态 chip 的图标。 */
function ScreenshotStatusIcon({ status }: { status: ScreenshotStatus }) {
  switch (status) {
    case 'MATCHED':
      return <CircleCheck />;
    case 'RECOVERED':
      return <ScanSearch />;
    case 'PAGE_FALLBACK':
      return <TriangleAlert />;
    case 'PENDING_REVIEW':
      return <CircleAlert />;
    case 'NOT_FOUND':
    default:
      return <ImageOff />;
  }
}

function NoteItemRow({
  item,
  editing,
  onSave,
  onDelete,
}: {
  item: NoteItem;
  editing: boolean;
  onSave: (content: string) => void;
  onDelete: () => void;
}) {
  if (item.type === 'formula') {
    return (
      <div className="note-item note-item--formula">
        <Formula latex={item.latex} plain={item.plain || item.content} block />
        {editing && (
          <button className="icon-btn is-danger" onClick={onDelete} title="删除公式">
            <Trash2 />
          </button>
        )}
      </div>
    );
  }
  if (item.type === 'bullet') {
    return (
      <div className="note-item note-item--bullet">
        <span className="note-bullet" />
        <EditableText
          value={item.content}
          editing={editing}
          multiline
          onSave={onSave}
          className="note-text"
        />
        {editing && (
          <button className="icon-btn is-danger" onClick={onDelete} title="删除">
            <Trash2 />
          </button>
        )}
      </div>
    );
  }
  if (item.type === 'callout') {
    return (
      <div className="note-callout">
        <Sparkles />
        <EditableText
          value={item.content}
          editing={editing}
          multiline
          onSave={onSave}
          className="note-text"
        />
        {editing && (
          <button className="icon-btn is-danger" onClick={onDelete} title="删除">
            <Trash2 />
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="note-item note-item--text">
      <EditableText
        value={item.content}
        editing={editing}
        multiline
        onSave={onSave}
        className="note-text"
      />
      {editing && (
        <button className="icon-btn is-danger" onClick={onDelete} title="删除">
          <Trash2 />
        </button>
      )}
    </div>
  );
}

export function NoteSections({
  sections,
  editing,
  onChange,
  onDeleteSection,
}: {
  sections: NoteSection[];
  editing: boolean;
  onChange: (section: NoteSection) => void;
  onDeleteSection: (id: string) => void;
}) {
  return (
    <div className="note-sections">
      {sections.map((section) => (
        <article className="note-card card" key={section.id}>
          <header className="note-card__head">
            <span className={`note-level note-level--${section.level}`} />
            <EditableText
              value={section.heading}
              editing={editing}
              onSave={(heading) => onChange({ ...section, heading })}
              className={`note-heading note-heading--${section.level}`}
            />
            {pageChip(section.page)}
            {editing && (
              <button className="icon-btn is-danger" onClick={() => onDeleteSection(section.id)} title="删除这一段">
                <Trash2 />
              </button>
            )}
          </header>
          <div className="note-card__body">
            {section.items.map((item) => (
              <NoteItemRow
                key={item.id}
                item={item}
                editing={editing}
                onSave={(content) =>
                  onChange({
                    ...section,
                    items: section.items.map((row) => (row.id === item.id ? { ...row, content } : row)),
                  })
                }
                onDelete={() =>
                  onChange({ ...section, items: section.items.filter((row) => row.id !== item.id) })
                }
              />
            ))}
            {!section.items.length && <p className="note-empty">这一节没有内容</p>}
          </div>
        </article>
      ))}
    </div>
  );
}

export function QuestionCard({
  question,
  index,
  editing,
  onChange,
  onDelete,
  onPreviewImage,
  onRecrop,
  recropping = false,
  onSolve,
  solving = false,
  onSolvePage,
  pageSolving = false,
  onEditScreenshot,
  busy = false,
  busyHint,
}: {
  question: QuestionItem;
  index: number;
  editing: boolean;
  onChange: (question: QuestionItem) => void;
  onDelete: () => void;
  onPreviewImage: (src: string) => void;
  /** v1.4：重新执行这道题的截图恢复（只重截，不重新解题） */
  onRecrop?: (question: QuestionItem) => void;
  /** 这道题正在重新获取原题截图 */
  recropping?: boolean;
  /** v1.6.3：只重新解题，不改截图 */
  onSolve?: (question: QuestionItem) => void;
  /** 这道题正在重新解题 */
  solving?: boolean;
  /** v1.6.3：按这道题的来源页重新解整页（使用当前已保存的框选） */
  onSolvePage?: (question: QuestionItem) => void;
  pageSolving?: boolean;
  /** v1.5：打开人工截图编辑器（原图框选并绑定本题） */
  onEditScreenshot?: (question: QuestionItem) => void;
  /** v1.5.1：笔记本仍在识别时禁用会改数据的截图操作 */
  busy?: boolean;
  busyHint?: string | null;
}) {
  const patch = (part: Partial<QuestionItem>) => onChange({ ...question, ...part });
  const english = question.subjectKind === 'english';
  const numericNumber = /^\d/.test(question.number.trim());
  const optionsInline = /[A-D][.．、]/.test(question.original);
  const confidenceLabel =
    question.confidence === 'low' ? '识别把握较低' : question.confidence === 'medium' ? '识别把握中等' : '';
  const shotStatus = screenshotStatusOf(question);
  const shotMeta = shotStatus ? screenshotStatusMeta(shotStatus) : null;

  return (
    <article
      id={`question-${question.id}`}
      className={`question-card card${english ? ' question-card--english' : ''}`}
    >
      <header className="q-head">
        <span className="q-index">{index + 1}</span>
        <div className="q-head__text">
          <div className="q-title">
            {numericNumber ? (
              <>
                第 <strong>{question.number || index + 1}</strong> 题
              </>
            ) : (
              <strong>{question.number || `第 ${index + 1} 题`}</strong>
            )}
            {question.type && <span className="q-type">{question.type}</span>}
            {question.page ? <span className="chip chip--accent">P.{question.page}</span> : null}
            {shotStatus && shotMeta && (
              <span
                className={`chip ${chipToneClass(shotMeta.tone)} v14-shot-chip`}
                title={screenshotStatusTitle(question)}
              >
                <ScreenshotStatusIcon status={shotStatus} />
                {shotMeta.label}
              </span>
            )}
            {question.screenshotManual && (
              <span className="chip chip--green" title="这张截图来自人工框选/人工确认，优先级高于自动识别结果">
                人工确认截图
              </span>
            )}
            {question.selectedByMark && (
              <span className="chip chip--orange" title={question.selectionEvidence || '由页面上的圈画/荧光笔选中'}>
                标记题
              </span>
            )}
            {confidenceLabel && (
              <span className="chip chip--orange" title={confidenceLabel}>
                <CircleAlert />
                {confidenceLabel}
              </span>
            )}
          </div>
          <div className="q-created">{english ? '保留原题图片 · 答案与出处' : '原题 + 分步解析 + 知识点与公式'}</div>
        </div>
        {editing && (
          <button className="icon-btn is-danger" onClick={onDelete} title="删除这道题">
            <Trash2 />
          </button>
        )}
      </header>

      {english && question.image && (
        <button
          className="q-image q-image--large"
          onClick={() => onPreviewImage(question.image!)}
          title="查看原题图片"
        >
          <img src={mediaUrl(question.image)} alt={`第 ${question.number} 题原图`} draggable={false} />
          <span className="q-image__zoom">查看原图</span>
        </button>
      )}

      <div className="q-block q-block--original">
        <div className="q-block__label">
          <Quote />
          {english ? '原题' : '题目'}
        </div>
        <EditableText
          value={question.original}
          editing={editing}
          multiline
          onSave={(original) => patch({ original })}
          className="q-original"
        />
        {question.options.length > 0 && !optionsInline && (
          <div className="q-options">
            {question.options.map((option, optionIndex) => (
              <div className="q-option" key={optionIndex}>
                {option}
              </div>
            ))}
          </div>
        )}
      </div>

      {!english && question.image && (
        <button
          className="q-image q-image--compact"
          onClick={() => onPreviewImage(question.image!)}
          title="查看原题截图"
        >
          <img src={mediaUrl(question.image)} alt={`第 ${question.number} 题原图`} draggable={false} />
          <span className="q-image__zoom">查看原题截图</span>
        </button>
      )}

      {question.cropWarning && (
        <div className="crop-warning">
          <TriangleAlert />
          <span>{question.cropWarning}</span>
        </div>
      )}

      {shotStatus === 'PAGE_FALLBACK' && (
        <div className="v14-notice v14-notice--warn">
          <TriangleAlert />
          <span>
            <strong>整页兜底截图，非精准裁剪。</strong>
            自动恢复未能可靠确定这道题的精确区域，已退回来源页整页截图；导出时不会当作精准裁剪使用。
          </span>
        </div>
      )}

      {shotStatus === 'PENDING_REVIEW' && (
        <div className="v14-notice v14-notice--warn">
          <CircleAlert />
          <span>
            <strong>截图待核对。</strong>
            校验没有完全通过，可能存在空白、截断或串题风险，请对照原题确认后再使用。
            {question.trace?.screenshot?.note ? ` ${question.trace.screenshot.note}` : ''}
          </span>
        </div>
      )}

      {shotStatus === 'NOT_FOUND' && (
        <div className="v14-notice v14-notice--danger">
          <ImageOff />
          <span>
            <strong>未找到来源截图，禁止伪造。</strong>
            系统不会为这道题生成或猜测图片，导出时请以原题文字为准。
            {question.sourceImageId ? '可以点下方「重新获取原题截图」重试一次。' : '这道题缺少来源图 ID，无法重截。'}
          </span>
        </div>
      )}

      {question.sourceImageId && onRecrop && (
        <div className="v14-recrop-row">
          <button
            className="btn btn--sm btn--ghost"
            onClick={() => onRecrop(question)}
            disabled={recropping || busy}
            title={busy ? busyHint ?? '识别进行中，完成后再操作' : '按六阶段恢复引擎重新获取这道题的截图，不会重新解题'}
          >
            {recropping ? <LoaderCircle className="spinner" /> : <ScanSearch />}
            {recropping ? '正在重新获取原题截图…' : '重新获取原题截图'}
          </button>
          <span className="v14-recrop-hint">只重截这道题，不重新解题</span>
        </div>
      )}

      {onSolve && (question.sourceImageId || question.trace?.sourceImageId) && (
        <div className="v14-recrop-row">
          <button
            className="btn btn--sm btn--soft"
            onClick={() => onSolve(question)}
            disabled={solving || busy}
            title={busy ? busyHint ?? '识别进行中，完成后再操作' : '先打开无框选原图，重新框选后解这一页的题'}
          >
            {solving ? <LoaderCircle className="spinner" /> : <Sparkles />}
            {solving ? '正在重新解题…' : '重新解题'}
          </button>
          <span className="v14-recrop-hint">先重新框选原图，保存后再解题；不会直接拿旧框硬解</span>
        </div>
      )}

      {onSolvePage && (question.sourceImageId || question.trace?.sourceImageId) && (
        <div className="v14-recrop-row">
          <button
            className="btn btn--sm btn--ghost"
            onClick={() => onSolvePage(question)}
            disabled={pageSolving || busy}
            title="用当前已保存的框选，重新解这一页的全部题目"
          >
            {pageSolving ? <LoaderCircle className="spinner" /> : <Sparkles />}
            {pageSolving ? '正在解这一页…' : '重新解这一页'}
          </button>
          <span className="v14-recrop-hint">使用当前框选与来源页，重新生成答案</span>
        </div>
      )}

      {question.sourceImageId && onEditScreenshot && (
        <div className="v14-recrop-row">
          <button
            className="btn btn--sm btn--soft"
            onClick={() => onEditScreenshot(question)}
            disabled={busy}
            title={busy ? busyHint ?? '识别进行中，完成后再操作' : '打开来源原图，自己框选这道题的截图；人工结果优先于自动识别'}
          >
            <Crop />
            人工框选截图
          </button>
          <span className="v14-recrop-hint">原图框选，可缩放/拖动，支持多个区域</span>
        </div>
      )}

      {(question.trace?.screenshot.manual?.images.length ?? 0) > 1 && (
        <div className="q-manual-shots">
          <div className="q-manual-shots__title">人工截图的其它区域（同一道题）</div>
          <div className="q-manual-shots__grid">
            {question.trace!.screenshot.manual!.images.slice(1).map((rel, index) => (
              <button
                key={`${rel}-${index}`}
                className="q-manual-shots__item"
                onClick={() => onPreviewImage(rel)}
                title="查看这张人工截图"
              >
                <img src={mediaUrl(rel)} alt={`人工截图 ${index + 2}`} draggable={false} />
                <span>{index + 2}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {english ? (
        <>
          <div className="q-block q-answer">
            <div className="q-block__label">
              <CircleCheck />
              答案
            </div>
            {question.answerMissing && (
              <div className="crop-warning" style={{ marginTop: 0, marginBottom: 10 }}>
                <TriangleAlert />
                <span>页面没有写答案，听力原文也不在图片里；已按“缺答案”处理，不猜测。</span>
              </div>
            )}
            <EditableText
              value={question.answer}
              editing={editing}
              multiline
              onSave={(answer) => patch({ answer })}
              className="q-answer__text"
              placeholder="尚未给出答案"
            />
          </div>
          <div className="q-block q-source">
            <div className="q-block__label">
              <BookMarked />
              答案出处
            </div>
            <EditableText
              value={question.source}
              editing={editing}
              multiline
              onSave={(source) => patch({ source })}
              className="q-source__text"
              placeholder="模型没有标注出处，可手动补充"
            />
            {question.sourceImage && (
              <button
                className="q-image q-image--compact"
                onClick={() => onPreviewImage(question.sourceImage!)}
                title="查看出处截图"
              >
                <img src={mediaUrl(question.sourceImage)} alt={`第 ${question.number} 题出处截图`} draggable={false} />
                <span className="q-image__zoom">出处截图</span>
              </button>
            )}
          </div>
          {question.analysis && (
            <div className="q-block">
              <div className="q-block__label">
                <Brain />
                解析
              </div>
              <EditableText
                value={question.analysis}
                editing={editing}
                multiline
                onSave={(analysis) => patch({ analysis })}
                className="q-analysis"
              />
            </div>
          )}
        </>
      ) : (
        <>
          {question.steps.length > 0 && (
            <div className="q-block">
              <div className="q-block__label">
                <span className="q-label-index">1</span>
                解题步骤
              </div>
              <ol className="step-list">
                {question.steps.map((step, stepIndex) => (
                  <li className="step" key={step.id}>
                    <span className="step__num">{stepIndex + 1}</span>
                    <div className="step__body">
                      <EditableText
                        value={step.title}
                        editing={editing}
                        onSave={(title) =>
                          patch({
                            steps: question.steps.map((row) =>
                              row.id === step.id ? { ...row, title } : row,
                            ),
                          })
                        }
                        className="step__title"
                        placeholder="步骤"
                      />
                      <EditableText
                        value={step.explanation}
                        editing={editing}
                        multiline
                        onSave={(explanation) =>
                          patch({
                            steps: question.steps.map((row) =>
                              row.id === step.id ? { ...row, explanation } : row,
                            ),
                          })
                        }
                        className="step__text"
                      />
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          )}

          <div className="q-block q-answer">
            <div className="q-block__label">
              <CircleCheck />
              答案
            </div>
            <EditableText
              value={question.answer}
              editing={editing}
              multiline
              onSave={(answer) => patch({ answer })}
              className="q-answer__text"
              placeholder="尚未给出答案"
            />
          </div>

          {question.knowledgePoints.length > 0 && (
            <div className="q-block">
              <div className="q-block__label">
                <span className="q-label-index">2</span>
                强相关知识点
              </div>
              <div className="knowledge-grid">
                {question.knowledgePoints.map((point) => (
                  <div className="knowledge-item" key={point.id}>
                    <div className="knowledge-item__name">
                      <Sparkles />
                      <EditableText
                        value={point.name}
                        editing={editing}
                        onSave={(name) =>
                          patch({
                            knowledgePoints: question.knowledgePoints.map((row) =>
                              row.id === point.id ? { ...row, name } : row,
                            ),
                          })
                        }
                      />
                    </div>
                    <EditableText
                      value={point.explanation}
                      editing={editing}
                      multiline
                      onSave={(explanation) =>
                        patch({
                          knowledgePoints: question.knowledgePoints.map((row) =>
                            row.id === point.id ? { ...row, explanation } : row,
                          ),
                        })
                      }
                      className="knowledge-item__text"
                    />
                    {point.formula && <div className="knowledge-item__formula">公式：{point.formula}</div>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {question.formulas.length > 0 && (
            <div className="q-block">
              <div className="q-block__label">
                <span className="q-label-index">3</span>
                运用公式
              </div>
              <div className="formula-list">
                {question.formulas.map((formula) => (
                  <div className="formula-item" key={formula.id}>
                    <div className="formula-item__head">
                      <Sigma />
                      <span>{formula.name}</span>
                      <span className="formula-item__plain">{formula.plain}</span>
                    </div>
                    {formula.latex && (
                      <div className="formula-item__render">
                        <Formula latex={formula.latex} plain={formula.plain} block />
                      </div>
                    )}
                    {formula.usage && <p className="formula-item__usage">{formula.usage}</p>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {question.analysis && (
            <div className="q-block">
              <div className="q-block__label">
                <Brain />
                补充解析
              </div>
              <EditableText
                value={question.analysis}
                editing={editing}
                multiline
                onSave={(analysis) => patch({ analysis })}
                className="q-analysis"
              />
            </div>
          )}
          {question.source && (
            <div className="q-block q-source">
              <div className="q-block__label">
                <BookMarked />
                来源
              </div>
              <EditableText
                value={question.source}
                editing={editing}
                multiline
                onSave={(source) => patch({ source })}
                className="q-source__text"
              />
            </div>
          )}
        </>
      )}
    </article>
  );
}

export function HighlightCard({
  highlight,
  editing,
  onChange,
  onDelete,
  onPreviewImage,
}: {
  highlight: HighlightItem;
  editing: boolean;
  onChange: (highlight: HighlightItem) => void;
  onDelete: () => void;
  onPreviewImage: (src: string) => void;
}) {
  return (
    <article className="highlight-card card">
      {highlight.image ? (
        <button className="highlight-card__image" onClick={() => onPreviewImage(highlight.image!)}>
          <img src={mediaUrl(highlight.image)} alt="画书截图" draggable={false} />
          <span className="highlight-card__shade" />
          <span className="highlight-card__page">P.{highlight.page ?? '?'}</span>
        </button>
      ) : (
        <div className="highlight-card__image highlight-card__image--placeholder">
          <Highlighter />
          <span>P.{highlight.page ?? '?'}</span>
        </div>
      )}
      <div className="highlight-card__body">
        <div className="highlight-card__meta">
          {highlight.book && <span className="chip">{highlight.book}</span>}
          {!highlight.image && highlight.page && <span className="chip chip--accent">第 {highlight.page} 页</span>}
          {editing && (
            <button className="icon-btn is-danger" onClick={onDelete} title="删除摘录">
              <Trash2 />
            </button>
          )}
        </div>
        <EditableText
          value={highlight.text}
          editing={editing}
          multiline
          onSave={(text) => onChange({ ...highlight, text })}
          className="highlight-card__text"
        />
        {(highlight.note || editing) && (
          <div className="highlight-card__note">
            <Highlighter />
            <EditableText
              value={highlight.note}
              editing={editing}
              multiline
              onSave={(note) => onChange({ ...highlight, note })}
              placeholder="批注 / 标记方式"
            />
          </div>
        )}
      </div>
    </article>
  );
}
