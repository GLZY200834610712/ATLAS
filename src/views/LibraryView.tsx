import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Brain,
  Download,
  FileText,
  Highlighter,
  LibraryBig,
  Plus,
  Search,
  Sparkles,
  Trash2,
  WandSparkles,
  Image as ImageIcon,
  LoaderCircle,
} from 'lucide-react';
import type { NotebookSummary } from '@shared/types';
import { subjectMeta, subjectLabel } from '@shared/subjects';
import { useApp } from '../state/AppStore';
import { isTaskActive, taskStageLabel } from '@shared/task';
import {
  cleanError,
  formatCount,
  greeting,
  KIND_LABEL,
  mediaUrl,
  relativeTime,
  todayLabel,
} from '../lib/format';

function statusLabel(status: NotebookSummary['status']): string {
  if (status === 'processing') return '识别中';
  if (status === 'ready') return '已整理';
  if (status === 'partial') return '部分完成';
  if (status === 'error') return '需处理';
  return '待识别';
}

export function LibraryView() {
  const {
    summaries,
    libraryLoading,
    settings,
    openCreate,
    openNotebook,
    navigate,
    refreshLibrary,
    toast,
    confirm,
    activeJob,
    tasks,
    beginLocalTask,
    dismissTask,
  } = useApp();
  const [search, setSearch] = useState('');
  const [subject, setSubject] = useState<string>('all');
  const [demoLoading, setDemoLoading] = useState(false);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchRef.current?.focus();
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        openCreate();
      }
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [openCreate]);

  const totals = useMemo(() => {
    const images = summaries.reduce((sum, item) => sum + item.stats.images, 0);
    const questions = summaries.reduce((sum, item) => sum + item.stats.questions, 0);
    const highlights = summaries.reduce((sum, item) => sum + item.stats.highlights, 0);
    return { notebooks: summaries.length, images, questions, highlights };
  }, [summaries]);

  const usedSubjects = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of summaries) {
      const label = subjectLabel(row.subject, row.customSubject);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return Array.from(counts.entries()).map(([label, count]) => ({ label, count }));
  }, [summaries]);

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return summaries.filter((row) => {
      if (subject !== 'all' && subjectLabel(row.subject, row.customSubject) !== subject) return false;
      if (!keyword) return true;
      return [row.name, row.bookName, subjectLabel(row.subject, row.customSubject), KIND_LABEL[row.kind]]
        .join(' ')
        .toLowerCase()
        .includes(keyword);
    });
  }, [search, subject, summaries]);

  const loadDemo = async () => {
    if (demoLoading) return;
    setDemoLoading(true);
    try {
      const notebook = await window.atlas.notebooks.importDemo();
      await refreshLibrary();
      if (notebook) {
        toast('success', '示例笔记本已就绪', '可以在里面看到完整的题目解析与画书摘录');
        openNotebook(notebook.id);
      }
    } catch (error) {
      toast('error', '载入示例失败', cleanError(error));
    } finally {
      setDemoLoading(false);
    }
  };

  const exportWord = async (notebook: NotebookSummary) => {
    // v1.7.1：数学笔记必须先进入笔记页选择「生成报告」（递进 / 题型分类）或「试卷模式」，
    // 不允许从笔记库卡片绕过报告方式选择；卡片上的快捷导出仅保留给非数学笔记。
    if (notebook.subject === 'math') {
      toast('info', '请在笔记内生成文档', '打开数学笔记后，用「生成报告」选择递进/题型分类报告，或用「试卷模式」生成练习试卷。');
      return;
    }
    if (exportingId) return;
    setExportingId(notebook.id);
    const localTaskId = beginLocalTask('export', notebook.id, 0, `正在生成 Word 文档：${notebook.name}`);
    try {
      const result = await window.atlas.exporter.word(notebook.id, localTaskId);
      toast('success', 'Word 笔记已导出', result.filename, {
        label: '在文件夹中显示',
        onClick: () => void window.atlas.app.showItemInFolder(result.path),
      });
    } catch (error) {
      void dismissTask(localTaskId);
      toast('error', '导出失败', cleanError(error));
    } finally {
      setExportingId(null);
    }
  };

  const removeNotebook = async (notebook: NotebookSummary) => {
    const accepted = await confirm({
      title: `删除「${notebook.name}」？`,
      message: '笔记、原图和已生成的导出文件记录会一起移除。此操作无法撤销。',
      confirmLabel: '删除',
      danger: true,
    });
    if (!accepted) return;
    try {
      await window.atlas.notebooks.remove(notebook.id);
      await refreshLibrary();
      toast('success', '已删除', notebook.name);
    } catch (error) {
      toast('error', '删除失败', cleanError(error));
    }
  };

  const hasAny = summaries.length > 0;
  /** v1.5：优先用统一任务状态；旧 activeJob 仅作兼容兜底。 */
  const activeTasks = tasks.filter((task) => isTaskActive(task));
  const primaryTask = activeTasks[0] ?? null;
  const runningJobForLibrary =
    Boolean(primaryTask) || Boolean(activeJob && !['done', 'error', 'cancelled'].includes(activeJob.stage));

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <div className="eyebrow">
            <span className="eyebrow__dot" />
            {greeting()} · {todayLabel()}
          </div>
          <h1 className="page-title">笔记库</h1>
          <p className="page-sub">把拍下来的纸，变成可以复习的脉络。一次放入整叠照片，ATLAS 会整理成 Word 笔记，并为理解画出思维导图。</p>
        </div>
        <div className="page-actions">
          <div className="search">
            <Search />
            <input
              ref={searchRef}
              className="input"
              placeholder="搜索笔记 / 书名"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <button className="btn btn--primary btn--lg" onClick={openCreate}>
            <Plus strokeWidth={2.4} />
            新建笔记
          </button>
        </div>
      </header>

      {!settings?.hasApiKey && (
        <div className="api-banner">
          <div className="api-banner__icon">
            <Sparkles />
          </div>
          <div className="api-banner__text">
            <strong>{settings?.apiKeyError ? 'API Key 需要重新填写' : '还差一步：连接你的大模型'}</strong>
            <span>
              {settings?.apiKeyError
                ? '已保存的密钥无法解密（可能来自旧的运行环境）。重新输入一次即可恢复识别。'
                : '填入任意 OpenAI 兼容接口的 API Key，ATLAS 就能识别手写和题目，并生成解析。'}
            </span>
          </div>
          <button className="btn btn--soft" onClick={() => navigate({ name: 'settings' })}>
            {settings?.apiKeyError ? '重新填写' : '去设置'}
          </button>
        </div>
      )}

      {runningJobForLibrary && (
        <div className="api-banner" style={{ borderColor: 'color-mix(in srgb, var(--accent) 20%, transparent)' }}>
          <div className="api-banner__icon">
            <LoaderCircle className="spinner" />
          </div>
          <div className="api-banner__text">
            <strong>{primaryTask ? '正在整理照片' : '正在整理照片'}</strong>
            <span>
              {primaryTask
                ? `${taskStageLabel(primaryTask)}${primaryTask.message ? ` · ${primaryTask.message}` : ''}`
                : activeJob?.message || '识别中…'}
              {activeTasks.length > 1 ? ` · 共 ${activeTasks.length} 个任务` : ''}
              {' · 点击“查看进度”进入笔记'}
            </span>
          </div>
          <button
            className="btn btn--soft"
            onClick={() => {
              if (primaryTask) openNotebook(primaryTask.notebookId);
              else if (activeJob) openNotebook(activeJob.notebookId);
            }}
          >
            查看进度
          </button>
        </div>
      )}

      {hasAny && (
        <div className="stats-row">
          {[
            { icon: LibraryBig, num: totals.notebooks, label: '本笔记本' },
            { icon: ImageIcon, num: totals.images, label: '页照片' },
            { icon: Brain, num: totals.questions, label: '道题目解析' },
            { icon: Highlighter, num: totals.highlights, label: '处画书摘录' },
          ].map((stat) => (
            <div className="card stat-card" key={stat.label}>
              <span className="stat-card__icon">
                <stat.icon />
              </span>
              <div>
                <div className="stat-card__num">{formatCount(stat.num)}</div>
                <div className="stat-card__label">{stat.label}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {hasAny && (
        <div className="toolbar-row">
          <div className="filter-row">
            <button
              className={`filter-pill${subject === 'all' ? ' is-active' : ''}`}
              onClick={() => setSubject('all')}
            >
              全部
            </button>
            {usedSubjects.map((item) => (
              <button
                key={item.label}
                className={`filter-pill${subject === item.label ? ' is-active' : ''}`}
                onClick={() => setSubject(item.label)}
              >
                {item.label}
                <span style={{ marginLeft: 5, color: 'var(--ink-3)', fontWeight: 500 }}>{item.count}</span>
              </button>
            ))}
          </div>
          <div className="row" style={{ gap: 8 }}>
            {usedSubjects.length === 0 && (
              <span className="muted tiny">{filtered.length} 本笔记</span>
            )}
            <button className="btn btn--ghost btn--sm" onClick={loadDemo} disabled={demoLoading}>
              {demoLoading ? <LoaderCircle className="spinner" /> : <WandSparkles />}
              载入示例
            </button>
          </div>
        </div>
      )}

      {libraryLoading ? (
        <div className="loading-block">
          <LoaderCircle className="spinner" />
          正在读取笔记…
        </div>
      ) : !hasAny ? (
        <EmptyLibrary onCreate={openCreate} onDemo={loadDemo} demoLoading={demoLoading} />
      ) : filtered.length === 0 ? (
        <div className="empty-state" style={{ padding: '48px 32px' }}>
          <h3>没有找到匹配的笔记</h3>
          <p>换一个关键词，或者切换到「全部」学科看看。</p>
        </div>
      ) : (
        <div className="notebook-grid">
          {filtered.map((notebook, index) => (
            <NotebookCard
              key={notebook.id}
              notebook={notebook}
              index={index}
              exporting={exportingId === notebook.id}
              onOpen={() => openNotebook(notebook.id)}
              onExport={() => void exportWord(notebook)}
              onDelete={() => void removeNotebook(notebook)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function EmptyLibrary({
  onCreate,
  onDemo,
  demoLoading,
}: {
  onCreate: () => void;
  onDemo: () => void;
  demoLoading: boolean;
}) {
  return (
    <div className="empty-state">
      <div className="empty-art">
        <span className="empty-art__sheet" />
        <span className="empty-art__sheet" />
        <span className="empty-art__sheet" />
        <span className="empty-art__lines">
          <i />
          <i />
          <i />
          <i />
        </span>
        <span className="empty-art__badge">
          <BookOpen />
        </span>
      </div>
      <h3>从一堆照片开始</h3>
      <p>把笔记、数学题或英语阅读一次放进 ATLAS。填好书名和页码，剩下的识别、解题、画书摘录和思维导图，都交给我。</p>
      <div className="empty-state__actions">
        <button className="btn btn--primary btn--lg" onClick={onCreate}>
          <Plus />
          新建第一本笔记
        </button>
        <button className="btn btn--lg" onClick={onDemo} disabled={demoLoading}>
          {demoLoading ? <LoaderCircle className="spinner" /> : <WandSparkles />}
          载入示例看看
        </button>
      </div>
    </div>
  );
}

function NotebookCard({
  notebook,
  index,
  exporting,
  onOpen,
  onExport,
  onDelete,
}: {
  notebook: NotebookSummary;
  index: number;
  exporting: boolean;
  onOpen: () => void;
  onExport: () => void;
  onDelete: () => void;
}) {
  const meta = subjectMeta(notebook.subject);
  const cover = mediaUrl(notebook.coverRelPath);
  return (
    <button
      className="notebook-card"
      onClick={onOpen}
      style={{ animationDelay: `${Math.min(index, 8) * 40}ms` }}
    >
      <div
        className="notebook-card__cover"
        style={
          {
            '--cover-a': meta.gradient[0],
            '--cover-b': meta.gradient[1],
          } as React.CSSProperties
        }
      >
        <div className="notebook-card__cover-top">
          <span className="covertag">
            <FileText />
            {KIND_LABEL[notebook.kind]}
          </span>
          <span className="covertag">
            <span className={`status-dot is-${notebook.status}`} />
            {statusLabel(notebook.status)}
          </span>
        </div>
        <span className="notebook-card__subject-icon">{meta.short}</span>
      </div>
      <div className="notebook-card__body">
        <h3 className="notebook-card__name">{notebook.name}</h3>
        <div className="notebook-card__meta">
          <span>{subjectLabel(notebook.subject, notebook.customSubject)}</span>
          <span className="dot" />
          <span>{notebook.bookName || '未填写教材'}</span>
        </div>
        <div className="notebook-card__foot">
          <span className="notebook-card__counts">
            <span>
              图 <em>{notebook.stats.images}</em>
            </span>
            <span>
              题 <em>{notebook.stats.questions}</em>
            </span>
            <span>
              画 <em>{notebook.stats.highlights}</em>
            </span>
          </span>
          <span>{relativeTime(notebook.updatedAt)}</span>
        </div>
      </div>
      <div className="notebook-card__actions">
        {notebook.subject !== 'math' && (
          <span
            className="cover-action"
            role="button"
            title="导出 Word"
            onClick={(event) => {
              event.stopPropagation();
              onExport();
            }}
          >
            {exporting ? <LoaderCircle className="spinner" /> : <Download />}
          </span>
        )}
        <span
          className="cover-action"
          role="button"
          title="删除"
          onClick={(event) => {
            event.stopPropagation();
            onDelete();
          }}
        >
          <Trash2 />
        </span>
      </div>
    </button>
  );
}
