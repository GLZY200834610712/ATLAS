import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size,
  className,
}: {
  value: T;
  options: { value: T; label: ReactNode }[];
  onChange: (value: T) => void;
  size?: 'lg';
  className?: string;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState({ left: 3, width: 0 });

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const index = options.findIndex((option) => option.value === value);
    const item = wrap.querySelectorAll<HTMLButtonElement>('.segmented__item')[Math.max(0, index)];
    if (!item) return;
    setPill({ left: item.offsetLeft, width: item.offsetWidth });
  }, [value, options]);

  return (
    <div ref={wrapRef} className={`segmented${size === 'lg' ? ' segmented--lg' : ''}${className ? ` ${className}` : ''}`}>
      <span className="segmented__pill" style={{ width: pill.width, transform: `translateX(${pill.left - 3}px)` }} />
      {options.map((option) => (
        <button
          key={option.value}
          className={`segmented__item${option.value === value ? ' is-active' : ''}`}
          onClick={() => onChange(option.value)}
          type="button"
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      className={`switch${checked ? ' is-on' : ''}`}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
    />
  );
}

export function ProgressRing({
  value,
  size = 64,
  label,
}: {
  value: number;
  size?: number;
  label?: string;
}) {
  const radius = 26;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(1, value));
  return (
    <div className="progress-ring" style={{ ['--size' as string]: `${size}px` }}>
      <svg viewBox="0 0 64 64">
        <circle className="progress-ring__track" cx="32" cy="32" r={radius} />
        <circle
          className="progress-ring__fill"
          cx="32"
          cy="32"
          r={radius}
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - clamped)}
        />
      </svg>
      <span className="progress-ring__label">{label ?? `${Math.round(clamped * 100)}%`}</span>
    </div>
  );
}
