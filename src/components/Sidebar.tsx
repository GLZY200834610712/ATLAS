import { LibraryBig, Moon, Plus, ScanLine, Settings2, Sun, X, Minus, Maximize } from 'lucide-react';
import { useApp } from '../state/AppStore';
import appIcon from '../assets/atlas-icon-256.png';

export function Sidebar() {
  const {
    summaries,
    view,
    navigate,
    openCreate,
    openLookup,
    settings,
    appInfo,
    resolvedTheme,
    toggleTheme,
  } = useApp();
  const libraryActive = view.name === 'library' || view.name === 'notebook';
  const settingsActive = view.name === 'settings';

  return (
    <aside className="sidebar">
      <div className="sidebar-top drag">
        <div className="traffic no-drag">
          <button className="traffic__dot traffic__dot--close" onClick={() => void window.atlas?.app.close()} aria-label="关闭">
            <X strokeWidth={3} />
          </button>
          <button className="traffic__dot traffic__dot--min" onClick={() => void window.atlas?.app.minimize()} aria-label="最小化">
            <Minus strokeWidth={3} />
          </button>
          <button className="traffic__dot traffic__dot--max" onClick={() => void window.atlas?.app.toggleMaximize()} aria-label="最大化">
            <Maximize strokeWidth={3} />
          </button>
        </div>
        <div className="brand">
          <img className="brand__mark" src={appIcon} alt="ATLAS" draggable={false} />
          <div className="brand__text">
            <span className="brand__name">ATLAS</span>
            <span className="brand__sub">学习笔记</span>
          </div>
        </div>
      </div>

      <button className="new-note-btn" onClick={openCreate}>
        <Plus strokeWidth={2.4} />
        新建笔记
      </button>

      <div className="sidebar-scroll">
        <div className="sidebar-label">工作台</div>
        <button className={`nav-item${libraryActive ? ' is-active' : ''}`} onClick={() => navigate({ name: 'library' })}>
          <LibraryBig />
          <span>笔记库</span>
          <span className="nav-item__count">{summaries.length || ''}</span>
        </button>
        <button className="nav-item" onClick={openCreate}>
          <Plus />
          <span>导入照片</span>
        </button>
        <button className="nav-item" onClick={openLookup} title="输入 Word 报告中的题目识别码">
          <ScanLine />
          <span>识别码检索</span>
        </button>

        <div className="sidebar-label">应用</div>
        <button className={`nav-item${settingsActive ? ' is-active' : ''}`} onClick={() => navigate({ name: 'settings' })}>
          <Settings2 />
          <span>设置</span>
        </button>
      </div>

      <button className="api-mini" onClick={() => navigate({ name: 'settings' })}>
        <div className="api-mini__row">
          <span className={`api-mini__dot${settings?.hasApiKey ? ' is-on' : ''}`} />
          {settings?.hasApiKey ? '模型已就绪' : '大模型未配置'}
        </div>
        <div className="api-mini__model">
          {settings?.hasApiKey
            ? `${settings.api.visionModel || settings.api.model || '未选择模型'}`
            : '点击连接你的 API'}
        </div>
      </button>

      <div className="sidebar-foot">
        <button className="nav-item" onClick={() => navigate({ name: 'library' })}>
          <span className="status-dot is-ready" style={{ marginLeft: 3, marginRight: 3 }} />
          <span style={{ fontSize: 11.5 }}>ATLAS v{appInfo?.version ?? '1.1.0'}</span>
        </button>
        <button className="icon-btn theme-btn" onClick={() => void toggleTheme()} aria-label="切换深浅色">
          {resolvedTheme === 'dark' ? <Sun /> : <Moon />}
        </button>
      </div>
    </aside>
  );
}
