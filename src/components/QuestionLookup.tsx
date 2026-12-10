import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Copy,
  Crop,
  FileSearch,
  History,
  Image as ImageIcon,
  LoaderCircle,
  Pencil,
  ScanLine,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { useApp } from '../state/AppStore';
import { mediaUrl } from '../lib/format';
import { InlineRichText } from './Formula';
import type { QuestionLookupResult } from '../../shared/types';
import { normalizeQuestionCode } from '../../shared/question-code';

function firstFormula(result: QuestionLookupResult): string[] {
  const rows: string[] = [];
  for (const formula of result.question.formulas ?? []) {
    const value = formula?.latex || formula?.plain || formula?.name;
    if (value) rows.push(value);
  }
  for (const point of result.question.knowledgePoints ?? []) {
    if (point?.formula) rows.push(point.formula);
  }
  return rows;
}

export function QuestionLookup() {
  const { lookupOpen, closeLookup, openNotebook, focusQuestion, toast } = useApp();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [solving, setSolving] = useState(false);
  const [result, setResult] = useState<QuestionLookupResult | null>(null);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!lookupOpen) return;
    setValue('');
    setResult(null);
    setError('');
    const timer = window.setTimeout(() => inputRef.current?.focus(), 80);
    return () => window.clearTimeout(timer);
  }, [lookupOpen]);

  const codePreview = useMemo(() => normalizeQuestionCode(value), [value]);
  const images = useMemo(() => {
    if (!result) return [];
    const list: Array<{ src: string; label: string }> = [];
    const seen = new Set<string>();
    const add = (relPath: string | null | undefined, label: string) => {
      if (!relPath || seen.has(relPath)) return;
      seen.add(relPath);
      list.push({ src: mediaUrl(relPath), label });
    };
    add(result.question.image, '题目截图');
    add(result.question.sourceImage, '答案出处');
    const pageImage = result.sourceImages.find((image) => image.page === result.question.page);
    add(pageImage?.relPath, `原图 P.${result.question.page ?? '?'}`);
    return list;
  }, [result]);

  if (!lookupOpen) return null;

  const search = async () => {
    const code = normalizeQuestionCode(value);
    if (!code) {
      setError('请输入 ATL-… 识别码');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const found = await window.atlas.questions.lookup(code);
      setResult(found);
      if (!found) setError(`没有找到 ${code}，请核对 Word 报告中的识别码`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const open = (edit: boolean) => {
    if (!result) return;
    focusQuestion(result.question.id, edit);
    openNotebook(result.notebookId);
    closeLookup();
    toast('info', edit ? '已定位到题目，可直接修改' : '已定位到题目', `${result.question.number || '题目'} · ${result.code}`);
  };

  const openCropSolve = () => {
    if (!result) return;
    focusQuestion(result.question.id, false, true);
    openNotebook(result.notebookId);
    closeLookup();
    toast('info', '已打开重新框选', '保存框选后，将重新解这一页的全部题目');
  };

  const copy = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.code);
      toast('success', '识别码已复制', result.code);
    } catch {
      toast('error', '复制失败', result.code);
    }
  };

  const solve = async () => {
    if (!result || solving) return;
    setSolving(true);
    setError('');
    try {
      const updated = await window.atlas.questions.solve(result.notebookId, [result.question.id]);
      const question = updated.questions.find((row) => row.id === result.question.id);
      if (!question) throw new Error('重新解题后没有找到该题，可能已被删除或重新生成');
      setResult({ ...result, question, updatedAt: updated.updatedAt });
      toast('success', '已重新解题', `第 ${question.number || '当前'} 题已更新答案、步骤、知识点与公式`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSolving(false);
    }
  };

  return (
    <div className="lookup-overlay" role="dialog" aria-modal="true" aria-label="题目识别码检索" onMouseDown={closeLookup}>
      <div className="lookup-card" onMouseDown={(event) => event.stopPropagation()}>
        <header className="lookup-head">
          <div className="lookup-title">
            <ScanLine />
            <div>
              <strong>题目识别码检索</strong>
              <span>输入 Word 报告题目旁的 ATL 识别码，找回原图、题目、公式与识别时间</span>
            </div>
          </div>
          <button className="icon-btn" onClick={closeLookup} aria-label="关闭">
            <X />
          </button>
        </header>

        <form
          className="lookup-form"
          onSubmit={(event) => {
            event.preventDefault();
            void search();
          }}
        >
          <div className="lookup-input">
            <Search />
            <input
              ref={inputRef}
              value={value}
              onChange={(event) => setValue(event.target.value.toUpperCase())}
              placeholder="例如 ATL-8F3A2C19B7D4"
              spellCheck={false}
              autoComplete="off"
            />
            {value && (
              <button type="button" className="icon-btn" onClick={() => setValue('')} aria-label="清空">
                <X />
              </button>
            )}
          </div>
          <button type="submit" className="btn btn--primary" disabled={busy || !codePreview}>
            {busy ? '检索中…' : '查找'}
          </button>
        </form>

        {error && <div className="lookup-error">{error}</div>}

        {!result && !error && (
          <div className="lookup-empty">
            <FileSearch />
            <p>每道题在 Word 报告里都有一个固定识别码。</p>
            <span>识别码来自题目 UUID，重新识别或移动题目后仍然可用。</span>
          </div>
        )}

        {result && (
          <div className="lookup-result">
            <div className="lookup-result__top">
              <div>
                <div className="lookup-code">
                  <span>{result.code}</span>
                  <button className="icon-btn" onClick={() => void copy()} aria-label="复制识别码">
                    <Copy />
                  </button>
                </div>
                <div className="lookup-notebook">{result.notebookName} · {result.question.number || '未编号题目'}</div>
              </div>
              <span className="lookup-time">
                <History />
                {new Date(result.question.createdAt || result.createdAt).toLocaleString('zh-CN')}
              </span>
            </div>

            <div className="lookup-meta">
              <span>第 {result.question.page ?? '—'} 页</span>
              <span>{result.question.type || '题目'}</span>
              <span>{result.question.answerMissing ? '缺答案' : result.question.answer ? '有答案' : '无答案'}</span>
              <span>{result.question.screenshotStatus || result.question.cropStatus || '截图状态未知'}</span>
            </div>

            <div className="lookup-grid">
              <section>
                <h4>原题</h4>
                <p>{result.question.original || '（无题干文本）'}</p>
                {result.question.options?.length > 0 && (
                  <ul className="lookup-options">
                    {result.question.options.map((option, index) => (
                      <li key={index}>{option}</li>
                    ))}
                  </ul>
                )}
                <h4>答案</h4>
                <p>{result.question.answer || (result.question.answerMissing ? '页面未写答案' : '—')}</p>
                {result.question.analysis && (
                  <>
                    <h4>解析</h4>
                    <p className="lookup-analysis">{result.question.analysis}</p>
                  </>
                )}
              </section>
              <section>
                <h4>公式</h4>
                {firstFormula(result).length > 0 ? (
                  <ul className="lookup-formulas">
                    {firstFormula(result).map((formula, index) => (
                      <li key={index}>
                        <InlineRichText text={formula} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="lookup-muted">没有公式字段</p>
                )}
                <h4>图片</h4>
                {images.length > 0 ? (
                  <div className="lookup-images">
                    {images.map((image) => (
                      <figure key={image.src}>
                        <img src={image.src} alt={image.label} draggable={false} />
                        <figcaption>{image.label}</figcaption>
                      </figure>
                    ))}
                  </div>
                ) : (
                  <p className="lookup-muted">没有可展示的原图路径</p>
                )}
              </section>
            </div>

            <div className="lookup-actions">
              <button className="btn btn--primary" onClick={() => open(true)}>
                <Pencil /> 打开题目并编辑
              </button>
              <button className="btn btn--soft" onClick={() => void solve()} disabled={solving}>
                {solving ? <LoaderCircle className="spinner" /> : <Sparkles />}
                {solving ? '正在重新解题…' : '重新解题'}
              </button>
              <button className="btn btn--ghost" onClick={openCropSolve}>
                <Crop /> 重新框选并解这一页
              </button>
              <button className="btn btn--ghost" onClick={() => open(false)}>
                <ImageIcon /> 打开题目
              </button>
              <span className="lookup-hint">
                「重新解题」只更新单题答案/步骤/知识点；「重新框选并解这一页」会先打开框选，保存后重解这一页全部题目。
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
