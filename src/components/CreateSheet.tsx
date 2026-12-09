import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Brain,
  Check,
  CircleCheck,
  CircleX,
  FileImage,
  FolderOpen,
  ImagePlus,
  Info,
  LoaderCircle,
  Plus,
  Sparkles,
  WandSparkles,
  X,
} from 'lucide-react';
import type {
  JobEvent,
  Notebook,
  SourceImage,
  SubjectId,
  SubjectKind,
} from '@shared/types';
import { defaultKindFor, KIND_DESC, KIND_LABEL, subjectMeta, SUBJECTS } from '@shared/subjects';
import { useApp } from '../state/AppStore';
import { cleanError, formatDate } from '../lib/format';
import { Switch } from './Controls';
import { ImageThumb } from './ImageThumb';
import { RegionEditor } from './RegionEditor';
import { AtlasLoading } from './AtlasLoading';
import { useImageViewer } from './ImageViewer';
import { isTaskActive, taskPercent, taskStageLabel } from '@shared/task';

const KIND_OPTIONS: SubjectKind[] = ['notes', 'stem', 'english'];

interface FormState {
  name: string;
  subject: SubjectId;
  customSubject: string;
  kind: SubjectKind;
  bookName: string;
  startPage: string;
  pageStep: string;
  questionHint: string;
}

export function CreateSheet() {
  const {
    closeCreate,
    refreshLibrary,
    openNotebook,
    settings,
    navigate,
    toast,
    activeJob,
    taskOfNotebook,
    beginLocalTask,
    dismissTask,
  } = useApp();
  const [step, setStep] = useState(1);
  const [form, setForm] = useState<FormState>({
    name: '',
    subject: 'math',
    customSubject: '',
    kind: 'stem',
    bookName: '',
    startPage: '',
    pageStep: '1',
    questionHint: '',
  });
  const [notebook, setNotebook] = useState<Notebook | null>(null);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [editorImage, setEditorImage] = useState<SourceImage | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [generateMindmap, setGenerateMindmap] = useState(true);
  const [includeNotes, setIncludeNotes] = useState(true);
  const [recognizeHandwriting, setRecognizeHandwriting] = useState(true);
  const [analysisNote, setAnalysisNote] = useState('');
  const [starting, setStarting] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [progress, setProgress] = useState<JobEvent | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dropCounter = useRef(0);
  const { openImage } = useImageViewer();

  const images = notebook?.sourceImages ?? [];
  const title = step === 1 ? '新建笔记' : step === 2 ? '放入照片' : '开始识别';
  /** v1.5：全局任务中心里的同一任务（新建弹窗与进度页共享）。 */
  const notebookTask = notebook ? taskOfNotebook(notebook.id) : null;
  const activeImageIds = useMemo(() => {
    if (!notebookTask || !isTaskActive(notebookTask)) return new Set<string>();
    const ids = notebookTask.activeImageIds?.length
      ? notebookTask.activeImageIds
      : notebookTask.currentImageId
        ? [notebookTask.currentImageId]
        : [];
    return new Set(ids);
  }, [notebookTask]);

  useEffect(() => {
    if (!form.name) {
      setForm((prev) => ({ ...prev, name: `我的${subjectMeta(prev.subject).name}笔记` }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!activeJob || !notebook) return;
    if (activeJob.notebookId !== notebook.id) return;
    setProgress(activeJob);
    if (activeJob.notebook) setNotebook(activeJob.notebook);
    if (activeJob.stage === 'done') {
      setJobId(null);
      void refreshLibrary();
    }
    if (activeJob.stage === 'error' || activeJob.stage === 'cancelled') setJobId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeJob, notebook?.id]);

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, jobId, notebook?.id]);

  const selectSubject = (subject: SubjectId) => {
    setForm((prev) => ({
      ...prev,
      subject,
      customSubject: '',
      kind: defaultKindFor(subject),
      name:
        !prev.name || prev.name.startsWith('我的')
          ? `我的${subjectMeta(subject).name}笔记`
          : prev.name,
    }));
  };

  const create = async () => {
    if (creating) return;
    if (!form.name.trim()) {
      toast('info', '先给笔记起一个名字');
      return;
    }
    setCreating(true);
    try {
      const created = await window.atlas.notebooks.create({
        name: form.name.trim(),
        subject: form.subject,
        customSubject: form.customSubject.trim(),
        kind: form.kind,
        bookName: form.bookName.trim(),
        startPage: form.startPage ? Number(form.startPage) : null,
        pageStep: form.pageStep ? Number(form.pageStep) : 1,
        questionHint: form.questionHint.trim(),
      });
      setNotebook(created);
      setStep(2);
      void refreshLibrary();
    } catch (error) {
      toast('error', '创建笔记失败', cleanError(error));
    } finally {
      setCreating(false);
    }
  };

  const importFiles = async (paths: string[]) => {
    if (!notebook || !paths.length || importing) return;
    setImporting(true);
    try {
      const result = await window.atlas.images.add(notebook.id, paths);
      setNotebook(result.notebook);
      if (result.errors?.length) {
        toast('info', `有 ${result.errors.length} 张图片未能导入`, result.errors[0]);
      }
      void refreshLibrary();
    } catch (error) {
      toast('error', '导入图片失败', cleanError(error));
    } finally {
      setImporting(false);
    }
  };

  const pickImages = async () => {
    try {
      const paths = await window.atlas.app.pickImages();
      await importFiles(paths);
    } catch (error) {
      toast('error', '选择图片失败', cleanError(error));
    }
  };

  const handleDrop = async (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    dropCounter.current = 0;
    setDragOver(false);
    const files = Array.from(event.dataTransfer.files);
    const paths = files
      .map((file) => window.atlas.app.getPathForFile(file))
      .filter((path): path is string => Boolean(path));
    await importFiles(paths);
  };

  const removeImage = async (image: SourceImage) => {
    if (!notebook) return;
    try {
      const updated = await window.atlas.images.remove(notebook.id, image.id);
      setNotebook(updated);
    } catch (error) {
      toast('error', '移除图片失败', cleanError(error));
    }
  };

  const updatePage = async (image: SourceImage, page: number | null) => {
    if (!notebook) return;
    setNotebook((prev) =>
      prev
        ? {
            ...prev,
            sourceImages: prev.sourceImages.map((row) => (row.id === image.id ? { ...row, page } : row)),
          }
        : prev,
    );
    try {
      const updated = await window.atlas.images.setPage(notebook.id, image.id, page);
      setNotebook(updated);
    } catch {
      /* 忽略页码即时保存失败 */
    }
  };

  const start = async () => {
    if (!notebook || starting) return;
    if (!settings?.hasApiKey) {
      toast('info', '需要先连接大模型', '在设置里填入 API Key 后就可以开始识别');
      return;
    }
    if (!images.length) {
      toast('info', '还没有图片', '先回到上一步放入至少一张照片');
      return;
    }
    setStarting(true);
    setProgress(null);
    // v1.5：点击开始就登记本地任务并显示动画；主进程随后用同 ID 广播真实状态。
    const localTaskId = beginLocalTask('analyze', notebook.id, images.length, '正在准备识别…');
    setJobId(localTaskId);
    setProgress({
      jobId: localTaskId,
      notebookId: notebook.id,
      stage: 'start',
      total: images.length,
      done: 0,
      message: '正在准备识别…',
    });
    try {
      // 备注与识别选项在开始识别前落盘：主进程会把它们拼进每一张图片的提示词，
      // includeNotes 也会被记住，之后在这本笔记里重新生成时默认沿用。
      if (
        notebook.analysisNote !== analysisNote.trim() ||
        notebook.recognizeHandwriting !== recognizeHandwriting ||
        notebook.includeNotes !== includeNotes
      ) {
        const saved = await window.atlas.notebooks.update({
          ...notebook,
          analysisNote: analysisNote.trim(),
          recognizeHandwriting,
          includeNotes,
        });
        setNotebook(saved);
      }
      const result = await window.atlas.jobs.analyze(notebook.id, {
        generateMindmap,
        includeNotes,
        clientTaskId: localTaskId,
      });
      setJobId(result.jobId);
      setProgress({
        jobId: result.jobId,
        notebookId: notebook.id,
        stage: 'start',
        total: result.total,
        done: 0,
        message: '正在准备识别…',
      });
    } catch (error) {
      setJobId(null);
      setProgress(null);
      void dismissTask(localTaskId);
      toast('error', '无法开始识别', cleanError(error));
    } finally {
      setStarting(false);
    }
  };

  const cancel = async () => {
    if (!jobId) return;
    try {
      await window.atlas.jobs.cancel(jobId);
      toast('info', '已请求取消', '当前这张图片处理完后会停止');
    } catch (error) {
      toast('error', '取消失败', cleanError(error));
    }
  };

  const close = () => {
    if (notebook) {
      void refreshLibrary();
      if (jobId) toast('info', '识别会在后台继续', '可以从笔记库回到这本笔记查看进度');
    }
    closeCreate();
  };

  const goSettings = () => {
    if (notebook) {
      void refreshLibrary();
      toast('info', '笔记已保存为草稿', '配置好 API 后可在笔记里点「开始识别」继续');
    }
    navigate({ name: 'settings' });
  };

  const progressPercent = progress && progress.total ? Math.min(1, progress.done / progress.total) : 0;
  const running = Boolean(jobId) && progress?.stage !== 'done' && progress?.stage !== 'error' && progress?.stage !== 'cancelled';
  const finished = progress?.stage === 'done';
  const failed = progress?.stage === 'error';
  const cancelled = progress?.stage === 'cancelled';
  const stepReady = step === 1 ? form.name.trim().length > 0 : step === 2 ? images.length > 0 : true;

  const stepItems = useMemo(
    () => [
      { index: 1, label: '基本信息', desc: '名称、学科、教材' },
      { index: 2, label: '放入照片', desc: `${images.length} 张已就绪` },
      { index: 3, label: '开始识别', desc: settings?.hasApiKey ? '模型已连接' : '需要配置 API' },
    ],
    [images.length, settings?.hasApiKey],
  );

  return (
    <div className="overlay" onMouseDown={(event) => event.target === event.currentTarget && !running && close()}>
      <div className="sheet create-sheet">
        <div className="sheet__head">
          <div>
            <div className="eyebrow" style={{ marginBottom: 7 }}>
              <span className="eyebrow__dot" />
              NEW NOTEBOOK
            </div>
            <h2 className="sheet__title">{title}</h2>
            <p className="sheet__sub">
              {step === 1
                ? '先告诉 ATLAS 这是什么学科、哪一本书。页码与题号都可以先不填。'
                : step === 2
                  ? '整叠照片一起放进来。识别前可在单张图片上框选范围，只处理框内内容。'
                  : '确认设置后开始。识别过程中可以收起窗口，任务会在后台继续。'}
            </p>
          </div>
          <button className="icon-btn" onClick={close} aria-label="关闭">
            <X />
          </button>
        </div>

        <div className="sheet__body create-body">
          <aside className="steps-rail">
            {stepItems.map((item) => {
              const done = step > item.index || (item.index === 2 && step === 3);
              return (
                <div
                  key={item.index}
                  className={`step-item${step === item.index ? ' is-active' : ''}${done ? ' is-done' : ''}`}
                >
                  <span className="step-item__dot">
                    {done ? <Check /> : <span className="step-item__num">{item.index}</span>}
                  </span>
                  <div>
                    <strong>{item.label}</strong>
                    <span className="step-item__desc">{item.desc}</span>
                  </div>
                </div>
              );
            })}
            <div className="steps-rail__note">
              <Sparkles />
              <p>一本笔记只放一个学科。不同学科会自动套用不同的整理模板。</p>
            </div>
          </aside>

          <div className="create-pane">
            {step === 1 && (
              <div className="step-pane" key="step1">
                <div className="field">
                  <label className="field__label">笔记名称</label>
                  <input
                    className="input input--lg"
                    autoFocus
                    value={form.name}
                    maxLength={60}
                    onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
                    placeholder="例如：高等数学 · 导数与极值"
                  />
                  <span className="field__hint">每个学科一本，名称随时可以改。</span>
                </div>

                <div className="field" style={{ marginTop: 18 }}>
                  <label className="field__label">学科</label>
                  <div className="subject-grid">
                    {SUBJECTS.filter((meta) => meta.id !== 'other').map((meta) => (
                      <button
                        key={meta.id}
                        className={`subject-option${form.subject === meta.id ? ' is-active' : ''}`}
                        onClick={() => selectSubject(meta.id)}
                        type="button"
                        style={{ ['--subject-color' as string]: meta.color }}
                      >
                        <span className="subject-option__badge" style={{ background: `linear-gradient(135deg, ${meta.gradient[0]}, ${meta.gradient[1]})` }}>
                          {meta.short}
                        </span>
                        <span>{meta.name}</span>
                        {form.subject === meta.id && <Check className="subject-option__check" />}
                      </button>
                    ))}
                    <button
                      className={`subject-option${form.customSubject ? ' is-active' : ''}`}
                      onClick={() => {
                        setForm((prev) => ({
                          ...prev,
                          subject: 'other',
                          kind: prev.kind,
                          name:
                            !prev.name || prev.name.startsWith('我的')
                              ? '我的自定义学科笔记'
                              : prev.name,
                          customSubject: prev.customSubject || '',
                        }));
                      }}
                      type="button"
                      style={{ ['--subject-color' as string]: '#8b8b93' }}
                    >
                      <span className="subject-option__badge" style={{ background: 'linear-gradient(135deg, #a1a1aa, #71717a)' }}>
                        +
                      </span>
                      <span>自定义</span>
                      {form.subject === 'other' && <Check className="subject-option__check" />}
                    </button>
                  </div>
                  {form.subject === 'other' && (
                    <div className="field" style={{ marginTop: 10 }}>
                      <input
                        className="input"
                        value={form.customSubject}
                        maxLength={24}
                        placeholder="输入学科名称，例如：地理 / 信息技术 / 竞赛数学"
                        onChange={(event) =>
                          setForm((prev) => ({ ...prev, customSubject: event.target.value }))
                        }
                      />
                    </div>
                  )}
                </div>

                <div className="field" style={{ marginTop: 18 }}>
                  <label className="field__label">整理方式</label>
                  <div className="kind-grid">
                    {KIND_OPTIONS.map((kind) => (
                      <button
                        key={kind}
                        className={`kind-option${form.kind === kind ? ' is-active' : ''}`}
                        onClick={() => setForm((prev) => ({ ...prev, kind }))}
                        type="button"
                      >
                        <strong>{KIND_LABEL[kind]}</strong>
                        <span>{KIND_DESC[kind]}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="form-grid two" style={{ marginTop: 18 }}>
                  <div className="field">
                    <label className="field__label">教材 / 书名 <span className="muted" style={{ fontWeight: 400 }}>可选</span></label>
                    <input
                      className="input"
                      value={form.bookName}
                      maxLength={80}
                      onChange={(event) => setForm((prev) => ({ ...prev, bookName: event.target.value }))}
                      placeholder="例如：人教版必修一 / 高等数学（上）"
                    />
                  </div>
                  <div className="field">
                    <label className="field__label">题目位置提示 <span className="muted" style={{ fontWeight: 400 }}>可选</span></label>
                    <input
                      className="input"
                      value={form.questionHint}
                      maxLength={120}
                      onChange={(event) => setForm((prev) => ({ ...prev, questionHint: event.target.value }))}
                      placeholder="例如：第 36 页第 7 题"
                    />
                  </div>
                </div>

                <div className="form-grid two" style={{ marginTop: 18 }}>
                  <div className="field">
                    <label className="field__label">起始页码 <span className="muted" style={{ fontWeight: 400 }}>可选</span></label>
                    <input
                      className="input"
                      type="number"
                      min={1}
                      value={form.startPage}
                      onChange={(event) => setForm((prev) => ({ ...prev, startPage: event.target.value }))}
                      placeholder="例如：46"
                    />
                    <span className="field__hint">画书摘录会优先使用书上印刷的页码。</span>
                  </div>
                  <div className="field">
                    <label className="field__label">每张图片递增</label>
                    <div className="row">
                      <input
                        className="input"
                        type="number"
                        min={1}
                        max={5}
                        value={form.pageStep}
                        onChange={(event) => setForm((prev) => ({ ...prev, pageStep: event.target.value }))}
                      />
                      <span className="field__hint" style={{ whiteSpace: 'nowrap' }}>页 / 张</span>
                    </div>
                    <span className="field__hint">没有印刷页码时，按这个规则推断。</span>
                  </div>
                </div>
              </div>
            )}

            {step === 2 && notebook && (
              <div className="step-pane" key="step2">
                <div
                  className={`dropzone${dragOver ? ' is-over' : ''}${importing ? ' is-loading' : ''}`}
                  onClick={() => fileInputRef.current?.click()}
                  onDragEnter={(event) => {
                    event.preventDefault();
                    dropCounter.current += 1;
                    setDragOver(true);
                  }}
                  onDragOver={(event) => event.preventDefault()}
                  onDragLeave={(event) => {
                    event.preventDefault();
                    dropCounter.current -= 1;
                    if (dropCounter.current <= 0) setDragOver(false);
                  }}
                  onDrop={handleDrop}
                >
                  {importing ? <LoaderCircle className="spinner" /> : <ImagePlus />}
                  <strong>{importing ? '正在导入照片…' : '把照片拖到这里，或点击选择'}</strong>
                  <span>支持 JPG / PNG / WebP，一次可以选很多张，最多 200 张；默认 3 张并发识别</span>
                  <div className="dropzone__meta">
                    <span className="chip">
                      <FileImage />
                      已放入 {images.length} 张
                    </span>
                    <span className="chip">
                      <Brain />
                      {KIND_LABEL[form.kind]}
                    </span>
                  </div>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/bmp,image/gif"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    const paths = files
                      .map((file) => window.atlas.app.getPathForFile(file))
                      .filter((item): item is string => Boolean(item));
                    event.target.value = '';
                    void importFiles(paths);
                  }}
                />

                <div className="hint-strip">
                  <CropHint />
                  <span>小提示：识别前点图片上的「框选」，只让 ATLAS 处理某一道题或某一段画书，结果会更准。</span>
                </div>

                {images.length > 0 && (
                  <div className="thumb-grid">
                    {images.map((image, index) => (
                      <ImageThumb
                        key={image.id}
                        image={image}
                        index={index}
                        onPage={(page) => void updatePage(image, page)}
                        onRegions={() => setEditorImage(image)}
                        onPreview={() =>
                          openImage({
                            src: image.relPath,
                            originalSrc: image.originalRelPath ?? null,
                            title: image.fileName,
                            caption: `第 ${image.page ?? '?'} 页`,
                          })
                        }
                        onRemove={() => void removeImage(image)}
                      />
                    ))}
                  </div>
                )}

                <div className="mapping-note">
                  <span className="chip chip--accent">页码映射</span>
                  {notebook.startPage ? (
                    <span>
                      第 1 张 → 第 {notebook.startPage} 页，每张递增 {notebook.pageStep} 页；可以逐张改。
                    </span>
                  ) : (
                    <span>未填写起始页码。模型会优先读取图片上的印刷页码，读不到时页码留空。</span>
                  )}
                </div>
              </div>
            )}

            {step === 3 && notebook && (
              <div className="step-pane" key="step3">
                {!progress && (
                  <>
                    {!settings?.hasApiKey && (
                      <div className="api-banner" style={{ marginBottom: 18 }}>
                        <div className="api-banner__icon">
                          <Sparkles />
                        </div>
                        <div className="api-banner__text">
                          <strong>还没有连接大模型</strong>
                          <span>识别和解题需要你的 API。先保存草稿，配置好后回来继续。</span>
                        </div>
                        <button className="btn btn--soft" onClick={goSettings}>
                          去设置
                        </button>
                      </div>
                    )}

                    <div className="ready-card">
                      <div className="ready-card__badge">
                        <FileImage />
                      </div>
                      <div className="grow">
                        <div className="ready-card__title">{notebook.name}</div>
                        <div className="ready-card__meta">
                          {subjectMeta(notebook.subject).name} · {KIND_LABEL[notebook.kind]}
                          {notebook.bookName ? ` · ${notebook.bookName}` : ''}
                        </div>
                      </div>
                      <div className="ready-card__stats">
                        <div>
                          <strong>{images.length}</strong>
                          <span>张照片</span>
                        </div>
                        <div>
                          <strong>{images.filter((image) => image.regions.length > 0).length}</strong>
                          <span>张已框选</span>
                        </div>
                        <div>
                          <strong>{settings?.api.visionModel || settings?.api.model || '—'}</strong>
                          <span>视觉模型</span>
                        </div>
                      </div>
                    </div>

                    <div className="switch-row" style={{ marginTop: 10 }}>
                      <div className="switch-row__text">
                        <strong>识别完成后生成思维导图</strong>
                        <span>把整理好的笔记二次压缩成更易懂的知识脉络。</span>
                      </div>
                      <Switch checked={generateMindmap} onChange={setGenerateMindmap} label="生成思维导图" />
                    </div>
                    {notebook.kind === 'notes' ? (
                      <div className="kind-note" style={{ marginTop: 12 }}>
                        <Info />
                        <span>普通笔记会照常整理书页与手写内容，并生成笔记小节，不需要选择题型识别选项。</span>
                      </div>
                    ) : (
                      <>
                        <div className="switch-row" style={{ marginTop: 10 }}>
                          <div className="switch-row__text">
                            <strong>识别手写答案</strong>
                            <span>关闭后不读手写答案/批注，只按印刷题目独立求解；手写内容仍会作为画书。</span>
                          </div>
                          <Switch checked={recognizeHandwriting} onChange={setRecognizeHandwriting} label="识别手写答案" />
                        </div>
                        <div className="switch-row" style={{ marginTop: 10 }}>
                          <div className="switch-row__text">
                            <strong>只生成题目与解析</strong>
                            <span>不生成「笔记」小节，只保留题目、步骤、知识点与画书摘录。</span>
                          </div>
                          <Switch checked={!includeNotes} onChange={(value) => setIncludeNotes(!value)} label="只生成题目与解析" />
                        </div>
                      </>
                    )}

                    <div className="field" style={{ marginTop: 14 }}>
                      <label className="field__label">
                        给模型的备注
                        <span className="muted" style={{ fontWeight: 400 }}>可选，会参与识别</span>
                      </label>
                      <textarea
                        className="textarea"
                        rows={3}
                        maxLength={1200}
                        value={analysisNote}
                        onChange={(event) => setAnalysisNote(event.target.value)}
                        onBlur={() => {
                          if (!notebook || notebook.analysisNote === analysisNote.trim()) return;
                          void window.atlas.notebooks
                            .update({ ...notebook, analysisNote: analysisNote.trim() })
                            .then((saved) => {
                              setNotebook(saved);
                            })
                            .catch(() => undefined);
                        }}
                        placeholder="例如：这是高数上册极限章节，圈住的题是错题；手写数字是答案；第 2 页题目在右栏。"
                      />
                      <span className="field__hint">
                        备注会随每张图片一起发给模型，适合补充题目范围、手写习惯、答案位置；只写图片里确实存在的信息。
                      </span>
                    </div>

                    <div className="ready-notes">
                      <div>
                        <Check />
                        <span>每道理科题都会写入原题、分步解析、知识点与运用公式。</span>
                      </div>
                      <div>
                        <Check />
                        <span>英语题会保留原题图片，并给出答案与答案出处。</span>
                      </div>
                      <div>
                        <Check />
                        <span>画书内容会附上页码和局部截图，导出到 Word。</span>
                      </div>
                      <div>
                        <Check />
                        <span>会优先只解被圈画 / 荧光笔标记的题；整页没有标记时解析全部题目。</span>
                      </div>
                    </div>
                  </>
                )}

                {progress && (
                  <div className="job-panel">
                    <div className="job-panel__head">
                      <div className="job-panel__ring">
                        <AtlasLoading
                          state={finished ? 'done' : failed || cancelled ? 'error' : notebookTask?.state === 'waiting' ? 'waiting' : 'running'}
                          percent={finished ? 1 : notebookTask ? taskPercent(notebookTask) : progressPercent}
                          size={58}
                          compact
                        />
                      </div>
                      <div className="grow">
                        <div className="job-panel__title">
                          {finished
                            ? '整理完成'
                            : failed
                              ? '识别遇到问题'
                              : cancelled
                                ? '已取消'
                                : notebookTask && isTaskActive(notebookTask)
                                  ? taskStageLabel(notebookTask)
                                  : progress.stage === 'mindmap-start' || progress.stage === 'mindmap-done'
                                    ? '正在生成思维导图'
                                    : '正在识别照片'}
                        </div>
                        <div className="job-panel__sub">
                          {progress.message || notebookTask?.message || `已完成 ${progress.done} / ${progress.total}`}
                        </div>
                      </div>
                      {(running || (notebookTask && isTaskActive(notebookTask))) && (
                        <button className="btn btn--sm btn--ghost" onClick={() => void cancel()}>
                          取消
                        </button>
                      )}
                    </div>

                    <div className="progress-bar" style={{ margin: '16px 0 18px' }}>
                      <div
                        className="progress-bar__fill"
                        style={{
                          width: `${Math.round(
                            (notebookTask ? taskPercent(notebookTask) ?? progressPercent : progressPercent) * 100,
                          )}%`,
                        }}
                      />
                    </div>

                    <div className="job-images">
                      {images.map((image, index) => {
                        const isActive = activeImageIds.has(image.id);
                        const rowState = isActive ? 'processing' : image.status;
                        return (
                          <div className="job-image-row" key={image.id}>
                            <span className="job-image-row__index">{index + 1}</span>
                            <span className="job-image-row__name truncate">{image.fileName}</span>
                            {image.regions.length > 0 && (
                              <span className="chip">框选 {image.regions.length}</span>
                            )}
                            <span className={`job-image-row__state is-${rowState}`}>
                              {isActive ? (
                                <>
                                  <LoaderCircle className="spinner" />
                                  {notebookTask?.state === 'waiting' ? '限流等待' : '识别中'}
                                </>
                              ) : image.status === 'done' ? (
                                <>
                                  <CircleCheck /> 已整理
                                </>
                              ) : image.status === 'processing' ? (
                                <>
                                  <LoaderCircle className="spinner" /> 识别中
                                </>
                              ) : image.status === 'error' ? (
                                <>
                                  <CircleX /> 失败
                                </>
                              ) : (
                                '等待'
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>

                    {finished && (
                      <div className="job-done">
                        <div>
                          <strong>笔记已准备好</strong>
                          <span>
                            {notebook.questions.length} 道题 · {notebook.highlights.length} 处画书 ·{' '}
                            {notebook.mindmap ? '思维导图已生成' : '可稍后生成思维导图'}
                          </span>
                        </div>
                        <button className="btn btn--primary" onClick={() => openNotebook(notebook.id)}>
                          打开笔记
                          <ArrowRight />
                        </button>
                      </div>
                    )}

                    {(failed || cancelled) && (
                      <div className="job-done">
                        <div>
                          <strong>{failed ? '部分内容未能识别' : '识别已取消'}</strong>
                          <span>已完成的图片不会丢失，可以稍后重试未完成的图片。</span>
                        </div>
                        <button className="btn btn--soft" onClick={() => void start()}>
                          重试
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="sheet__foot">
          <button className="btn btn--ghost" onClick={close}>
            {notebook ? '保存并关闭' : '取消'}
          </button>
          <div className="sheet__foot-actions">
            {step === 2 && (
              <button className="btn" onClick={() => void pickImages()} disabled={importing}>
                <Plus />
                添加照片
              </button>
            )}
            {step > 1 && !running && !finished && (
              <button className="btn" onClick={() => setStep(step - 1)}>
                <ArrowLeft />
                上一步
              </button>
            )}
            {step === 1 && (
              <button className="btn btn--primary" onClick={() => void create()} disabled={!stepReady || creating}>
                {creating ? <LoaderCircle className="spinner" /> : null}
                下一步
                <ArrowRight />
              </button>
            )}
            {step === 2 && (
              <button className="btn btn--primary" onClick={() => setStep(3)} disabled={!images.length}>
                下一步
                <ArrowRight />
              </button>
            )}
            {step === 3 && !progress && (
              <button className="btn btn--primary" onClick={() => void start()} disabled={starting || !settings?.hasApiKey}>
                {starting ? <LoaderCircle className="spinner" /> : <WandSparkles />}
                开始识别
              </button>
            )}
            {step === 3 && finished && (
              <button className="btn" onClick={close}>
                完成
              </button>
            )}
          </div>
        </div>
      </div>

      {editorImage && notebook && (
        <RegionEditor
          notebookId={notebook.id}
          image={editorImage}
          onClose={() => setEditorImage(null)}
          onSaved={(updated) => {
            setNotebook(updated);
            setEditorImage(null);
          }}
          onUpdated={(updated) => setNotebook(updated)}
        />
      )}
    </div>
  );
}

function ProgressCircle({ value }: { value: number }) {
  const circumference = 2 * Math.PI * 26;
  return (
    <div className="progress-ring" style={{ ['--size' as string]: '58px' }}>
      <svg viewBox="0 0 64 64">
        <circle className="progress-ring__track" cx="32" cy="32" r="26" />
        <circle
          className="progress-ring__fill"
          cx="32"
          cy="32"
          r="26"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - Math.max(0, Math.min(1, value)))}
        />
      </svg>
      <span className="progress-ring__label">{Math.round(value * 100)}%</span>
    </div>
  );
}

function CropHint() {
  return (
    <span className="hint-strip__icon">
      <ImagePlus />
    </span>
  );
}
