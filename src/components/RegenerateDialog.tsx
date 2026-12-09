import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Info, LoaderCircle, RefreshCw, TriangleAlert, X } from 'lucide-react';
import type { Notebook } from '@shared/types';
import { Switch } from './Controls';

export interface RegenerateOptions {
  /** 本次重新识别要使用的备注（已 trim） */
  analysisNote: string;
  /** 是否读取手写答案/批注 */
  recognizeHandwriting: boolean;
  /** 是否生成「笔记」小节；false 即只生成题目与解析 */
  includeNotes: boolean;
  /** 是否在识别完成后一并重新生成思维导图 */
  generateMindmap: boolean;
}

/**
 * 重新生成确认弹窗：在清空并重跑之前，让用户确认/调整备注与本次识别选项。
 * 用 createPortal 挂到 body：.view-layer 长期带 transform，普通 fixed 定位会错位。
 */
export function RegenerateDialog({
  notebook,
  onClose,
  onConfirm,
}: {
  notebook: Notebook;
  onClose: () => void;
  onConfirm: (options: RegenerateOptions) => Promise<void>;
}) {
  const [analysisNote, setAnalysisNote] = useState(notebook.analysisNote);
  const [recognizeHandwriting, setRecognizeHandwriting] = useState(notebook.recognizeHandwriting !== false);
  const [includeNotes, setIncludeNotes] = useState(notebook.includeNotes !== false);
  const [generateMindmap, setGenerateMindmap] = useState(false);
  const [busy, setBusy] = useState(false);

  const kindHasQuestionOptions = notebook.kind !== 'notes';
  const hasStoredNote = notebook.analysisNote.trim().length > 0;
  const imageCount = notebook.sourceImages.length;
  const clearItems = [
    notebook.questions.length > 0 ? `${notebook.questions.length} 道题` : '',
    notebook.highlights.length > 0 ? `${notebook.highlights.length} 处画书` : '',
    notebook.sections.length > 0 ? `${notebook.sections.length} 段笔记` : '',
    notebook.mindmap ? '思维导图' : '',
  ].filter((item) => item !== '');

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [busy, onClose]);

  const close = () => {
    if (!busy) onClose();
  };

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onConfirm({
        analysisNote: analysisNote.trim(),
        // 普通笔记没有「题目解析」的概念：手写内容照常整理，笔记小节照常生成
        recognizeHandwriting: kindHasQuestionOptions ? recognizeHandwriting : true,
        includeNotes: kindHasQuestionOptions ? includeNotes : true,
        generateMindmap,
      });
      // 成功后由父组件关闭弹窗，这里保持 busy 直到卸载
    } catch {
      // 失败原因由父组件 toast，这里只恢复按钮状态，允许重试
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="overlay"
      style={{ zIndex: 70 }}
      onMouseDown={(event) => event.target === event.currentTarget && close()}
    >
      <div className="sheet sheet--md" role="dialog" aria-modal="true" aria-labelledby="regenerate-title">
        <div className="sheet__head">
          <div>
            <h2 className="sheet__title" id="regenerate-title">
              重新生成「{notebook.name}」？
            </h2>
            <p className="sheet__sub">
              会重新识别全部 {imageCount} 张原图，并覆盖现有的整理结果。确认前可以调整本次的备注与选项。
            </p>
          </div>
          <button className="icon-btn" onClick={close} disabled={busy} aria-label="关闭">
            <X />
          </button>
        </div>

        <div className="sheet__body">
          <div className="regen-summary">
            <div className="regen-summary__row">
              <span className="regen-summary__label">将清空</span>
              {clearItems.length > 0 ? (
                <div className="regen-summary__chips">
                  {clearItems.map((item) => (
                    <span className="regen-chip" key={item}>
                      {item}
                    </span>
                  ))}
                </div>
              ) : (
                <span className="regen-summary__empty">当前还没有整理内容</span>
              )}
            </div>
            <div className="regen-summary__row">
              <span className="regen-summary__label">保留不变</span>
              <div className="regen-summary__chips">
                <span className="regen-chip regen-chip--keep">{imageCount} 张原图</span>
                <span className="regen-chip regen-chip--keep">框选范围</span>
                <span className="regen-chip regen-chip--keep">备注</span>
              </div>
            </div>
          </div>

          <div className="field" style={{ marginTop: 18 }}>
            <label className="field__label">
              给模型的备注
              <span className={`regen-note-flag${hasStoredNote ? ' is-on' : ''}`}>
                {hasStoredNote ? '检测到已有备注' : '当前没有备注'}
              </span>
            </label>
            <textarea
              className="textarea"
              rows={3}
              maxLength={1200}
              value={analysisNote}
              onChange={(event) => setAnalysisNote(event.target.value)}
              placeholder="例如：圈住的题是错题；手写数字是答案；本页题目在左栏。"
            />
            <span className="field__hint">会随每张图片一起发给模型；这里改过的备注会保存到这本笔记。</span>
          </div>

          {kindHasQuestionOptions ? (
            <>
              <div className="switch-row" style={{ marginTop: 12 }}>
                <div className="switch-row__text">
                  <strong>识别手写答案</strong>
                  <span>关闭后不依赖手写答案/批注，只根据印刷题目独立求解。</span>
                </div>
                <Switch checked={recognizeHandwriting} onChange={setRecognizeHandwriting} label="识别手写答案" />
              </div>
              <div className="switch-row">
                <div className="switch-row__text">
                  <strong>只生成题目与解析</strong>
                  <span>不生成「笔记」小节，只保留题目、步骤、知识点与画书摘录。</span>
                </div>
                <Switch checked={!includeNotes} onChange={(value) => setIncludeNotes(!value)} label="只生成题目与解析" />
              </div>
            </>
          ) : (
            <div className="kind-note">
              <Info />
              <span>普通笔记会照常整理手写内容并生成笔记小节，不需要选择题型识别选项。</span>
            </div>
          )}

          {notebook.mindmap && (
            <div className="switch-row">
              <div className="switch-row__text">
                <strong>同时重新生成思维导图</strong>
                <span>当前已有思维导图；不勾选会清空它，之后可以在「思维导图」页单独生成。</span>
              </div>
              <Switch checked={generateMindmap} onChange={setGenerateMindmap} label="同时重新生成思维导图" />
            </div>
          )}

          {notebook.mindmap && !generateMindmap && (
            <div className="crop-warning" style={{ marginTop: 4 }}>
              <TriangleAlert />
              <span>不勾选「同时重新生成思维导图」时，现有的思维导图会被清空。</span>
            </div>
          )}
        </div>

        <div className="sheet__foot">
          <span className="muted tiny">重新识别会重新调用模型并消耗 tokens</span>
          <div className="sheet__foot-actions">
            <button className="btn" onClick={close} disabled={busy}>
              取消
            </button>
            <button className="btn btn--danger" onClick={() => void submit()} disabled={busy}>
              {busy ? <LoaderCircle className="spinner" /> : <RefreshCw />}
              重新生成
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
