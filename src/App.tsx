import { useCallback, useState } from 'react';
import { AppProvider, useApp } from './state/AppStore';
import { Sidebar } from './components/Sidebar';
import { Splash } from './components/Splash';
import { ViewSwitch } from './components/ViewSwitch';
import { LibraryView } from './views/LibraryView';
import { NotebookView } from './views/NotebookView';
import { SettingsView } from './views/SettingsView';
import { CreateSheet } from './components/CreateSheet';
import { QuestionLookup } from './components/QuestionLookup';
import { useTaskIndicator } from './components/TaskIndicator';
import { ImageViewerProvider } from './components/ImageViewer';

function Shell({ entering }: { entering?: boolean }) {
  const { view, createOpen } = useApp();
  const push = view.name === 'notebook';
  const viewKey = view.name === 'notebook' ? `notebook:${view.id}` : view.name;
  const node =
    view.name === 'library' ? (
      <LibraryView />
    ) : view.name === 'settings' ? (
      <SettingsView />
    ) : (
      <NotebookView id={view.id} />
    );

  return (
    <div className={`app${entering ? ' is-revealing' : ''}`}>
      <Sidebar />
      <main className="workspace">
        <div className="drag-strip" />
        <ViewSwitch viewKey={viewKey} push={push}>
          {node}
        </ViewSwitch>
        <TaskIndicator />
      </main>
      {createOpen && <CreateSheet />}
      <QuestionLookup />
    </div>
  );
}

function TaskIndicator() {
  return useTaskIndicator();
}

export default function App() {
  const [showSplash, setShowSplash] = useState(true);
  const [shellReady, setShellReady] = useState(false);
  const revealShell = useCallback(() => setShellReady(true), []);
  const finishSplash = useCallback(() => setShowSplash(false), []);
  /** 开屏退场期间：主界面从模糊/低透明度渐入，同时保留一层渐变接缝。 */
  const transitioning = shellReady && showSplash;

  return (
    <AppProvider>
      <ImageViewerProvider>
        {/* 主界面在开屏开始淡出时才首次渲染，避免和图标动画抢帧 */}
        {shellReady && <Shell entering={transitioning} />}
        {transitioning && <div className="splash-seam" aria-hidden="true" />}
        {showSplash && <Splash onReveal={revealShell} onDone={finishSplash} />}
      </ImageViewerProvider>
    </AppProvider>
  );
}
