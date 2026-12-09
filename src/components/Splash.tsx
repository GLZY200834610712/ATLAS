import { useEffect, useRef, useState } from 'react';
import bookVectors from '../assets/brand/book-vectors.json';
import brandKnowledge1 from '../assets/brand/splash-knowledge-1.png';
import brandKnowledge2 from '../assets/brand/splash-knowledge-2.png';
import brandKnowledge3 from '../assets/brand/splash-knowledge-3.png';
import letter1 from '../assets/brand/splash-letter-1.png';
import letter2 from '../assets/brand/splash-letter-2.png';
import letter3 from '../assets/brand/splash-letter-3.png';
import letter4 from '../assets/brand/splash-letter-4.png';
import letter5 from '../assets/brand/splash-letter-5.png';

/**
 * ATLAS 开屏动画
 *
 * 品牌图形全部来自用户提供的 Logo 原图切分资源（不重绘）：
 * 书本 → 知识连接结构 → A/T/L/A/S 五个字母从下方依次飞入 → 品牌展示。
 * 动画与主程序初始化解耦；窗口显示后播放，总时长约 2.85s。
 */
export function Splash({ onDone, onReveal }: { onDone: () => void; onReveal: () => void }) {
  const [visible, setVisible] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const outerLeftRef = useRef<SVGRectElement>(null);
  const outerRightRef = useRef<SVGRectElement>(null);
  const innerLeftRef = useRef<SVGRectElement>(null);
  const innerRightRef = useRef<SVGRectElement>(null);
  const spineRef = useRef<SVGGElement>(null);
  const doneRef = useRef(onDone);
  const revealRef = useRef(onReveal);
  const revealedRef = useRef(false);
  const finishedRef = useRef(false);
  doneRef.current = onDone;
  revealRef.current = onReveal;

  const reveal = () => {
    if (revealedRef.current) return;
    revealedRef.current = true;
    revealRef.current();
  };

  const finish = () => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    doneRef.current();
  };

  // 等主进程通知“窗口已显示”后再启动动画，避免动画在隐藏窗口里提前播放
  useEffect(() => {
    let active = true;
    const start = () => {
      if (active) setVisible(true);
    };
    const unsubscribe = window.atlas?.app?.onShown?.(start);
    void (async () => {
      try {
        const shown = await window.atlas?.app?.isWindowShown?.();
        if (shown) start();
      } catch {
        /* 主进程尚未就绪时等 onShown 事件 */
      }
    })();
    const fallback = window.setTimeout(() => setVisible(true), 1600);
    return () => {
      active = false;
      unsubscribe?.();
      window.clearTimeout(fallback);
    };
  }, []);

  useEffect(() => {
    if (!visible) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const hold = reduced ? 500 : 2950;
    const hide = window.setTimeout(() => {
      setLeaving(true);
      reveal();
    }, hold);
    const done = window.setTimeout(finish, hold + (reduced ? 320 : 980));
    return () => {
      window.clearTimeout(hide);
      window.clearTimeout(done);
    };
  }, [visible]);

  // 书本：书脊定位 → 外层书页从书脊向两侧展开 → 内层书页错位显现 → 完整定格。
  useEffect(() => {
    if (!visible) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const setRect = (
      ref: React.RefObject<SVGRectElement | null>,
      anchor: number,
      direction: 'left' | 'right',
      distance: number,
      progress: number,
    ) => {
      const rect = ref.current;
      if (!rect) return;
      const width = distance * Math.max(0, Math.min(1, progress));
      const x = direction === 'left' ? anchor - width : anchor;
      rect.setAttribute('x', String(x));
      rect.setAttribute('width', String(width));
    };
    if (reduced) {
      setRect(outerLeftRef, 458, 'left', 321, 1);
      setRect(outerRightRef, 458, 'right', 321, 1);
      setRect(innerLeftRef, 452, 'left', 230, 1);
      setRect(innerRightRef, 463, 'right', 231, 1);
      if (spineRef.current) spineRef.current.style.opacity = '0';
      return;
    }
    let raf = 0;
    const startedAt = performance.now();
    const clamp = (value: number): number => Math.max(0, Math.min(1, value));
    const ease = (value: number): number => {
      const t = clamp(value);
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    };
    const tick = (now: number) => {
      const elapsed = now - startedAt;
      // 外层：左侧 120ms 开始，右侧错开 35ms，保持视觉对称但略有呼吸感。
      setRect(outerLeftRef, 458, 'left', 321, ease((elapsed - 120) / 500));
      setRect(outerRightRef, 458, 'right', 321, ease((elapsed - 155) / 500));
      // 内层：在外层接近完成时接续，左右再错开 30ms。
      setRect(innerLeftRef, 452, 'left', 230, ease((elapsed - 610) / 320));
      setRect(innerRightRef, 463, 'right', 231, ease((elapsed - 640) / 320));
      // 中央书脊定位短线：先出现，随后在外层展开时淡出，最终不留在 Logo 中。
      if (spineRef.current) {
        const fadeIn = clamp(elapsed / 120);
        const fadeOut = 1 - clamp((elapsed - 220) / 260);
        spineRef.current.style.opacity = String(Math.min(fadeIn, fadeOut));
        const line = spineRef.current.querySelector('line');
        if (line) {
          line.setAttribute('y2', String(278 - 26 * clamp(elapsed / 130)));
        }
      }
      if (elapsed < 1160) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [visible]);

  const letters = [
    { src: letter1, x: 0, w: 186 },
    { src: letter2, x: 202, w: 132 },
    { src: letter3, x: 392, w: 122 },
    { src: letter4, x: 550, w: 184 },
    { src: letter5, x: 769, w: 138 },
  ];

  return (
    <div
      className={`splash${visible ? ' is-ready' : ''}${leaving ? ' is-leaving' : ''}`}
      onMouseDown={() => {
        if (leaving) return;
        setLeaving(true);
        reveal();
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        window.setTimeout(finish, reduced ? 320 : 980);
      }}
    >
      <div className="splash__inner">
        <svg
          className="splash__logo"
          viewBox="0 0 908 436"
          role="img"
          aria-label="ATLAS · 记录所见，构建所知"
        >
          <defs>
            <clipPath id="book-outer-left" clipPathUnits="userSpaceOnUse">
              <rect ref={outerLeftRef} x="458" y="0" width="0" height="280" />
            </clipPath>
            <clipPath id="book-outer-right" clipPathUnits="userSpaceOnUse">
              <rect ref={outerRightRef} x="458" y="0" width="0" height="280" />
            </clipPath>
            <clipPath id="book-inner-left" clipPathUnits="userSpaceOnUse">
              <rect ref={innerLeftRef} x="452" y="130" width="0" height="120" />
            </clipPath>
            <clipPath id="book-inner-right" clipPathUnits="userSpaceOnUse">
              <rect ref={innerRightRef} x="463" y="130" width="0" height="120" />
            </clipPath>
          </defs>

          {/* 第一阶段：中央书脊定位 → 外层书页 → 内层书页，全部按原图矢量遮罩揭示 */}
          <g fill="#0B2A5A">
            <g className="brand-spine" ref={spineRef} opacity="0">
              <line x1="458" y1="278" x2="458" y2="252" stroke="#0B2A5A" strokeWidth="2.4" strokeLinecap="round" />
              <circle cx="458" cy="278" r="2.2" />
            </g>
            <g className="brand-book-vector">
              <path d={bookVectors.outer} clipPath="url(#book-outer-left)" />
              <path d={bookVectors.outer} clipPath="url(#book-outer-right)" />
              <path d={bookVectors.innerLeft} clipPath="url(#book-inner-left)" />
              <path d={bookVectors.innerRight} clipPath="url(#book-inner-right)" />
            </g>
          </g>
          {[brandKnowledge1, brandKnowledge2, brandKnowledge3].map((src, index) => (
            <image
              key={index}
              className="brand-knowledge-image"
              href={src}
              x="137"
              y="0"
              width="642"
              height="280"
              preserveAspectRatio="xMidYMid meet"
              style={{ animationDelay: `${0.98 + index * 0.12}s` }}
            />
          ))}
          {/* 第三阶段：ATLAS 五个字母逐个从下方飞出 */}
          {letters.map((letter, index) => (
            <image
              key={index}
              className="brand-letter"
              href={letter.src}
              x={letter.x}
              y="328"
              width={letter.w}
              height="108"
              preserveAspectRatio="xMidYMid meet"
              style={{ animationDelay: `${1.45 + index * 0.06}s` }}
            />
          ))}
        </svg>
      </div>
    </div>
  );
}
