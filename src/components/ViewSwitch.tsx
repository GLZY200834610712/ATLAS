import { useEffect, useRef, useState, type ReactNode } from 'react';

interface Layer {
  key: string;
  node: ReactNode;
  push: boolean;
}

/** 交叉淡入 / 推入的视图切换，离开层 260ms 后卸载，避免透明层挡住点击。 */
export function ViewSwitch({
  viewKey,
  push,
  children,
}: {
  viewKey: string;
  push: boolean;
  children: ReactNode;
}) {
  const [current, setCurrent] = useState<Layer>({ key: viewKey, node: children, push });
  const [previous, setPrevious] = useState<Layer | null>(null);
  const timer = useRef<number | null>(null);

  if (viewKey !== current.key) {
    setPrevious(current);
    setCurrent({ key: viewKey, node: children, push });
  } else if (current.node !== children) {
    setCurrent({ key: viewKey, node: children, push });
  }

  useEffect(() => {
    if (!previous) return;
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setPrevious(null), 280);
    return () => {
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, [previous]);

  return (
    <div className="view-host">
      {previous && (
        <div
          key={`leave-${previous.key}`}
          className={`view-layer is-leaving${previous.push ? ' push' : ''}`}
        >
          {previous.node}
        </div>
      )}
      <div
        key={`enter-${current.key}`}
        className={`view-layer is-entering${current.push ? ' push' : ''}`}
      >
        {current.node}
      </div>
    </div>
  );
}
