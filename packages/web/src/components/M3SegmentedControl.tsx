import type { ReactNode } from 'react';
import { Check } from 'lucide-react';

export interface M3SegmentedOption<T extends string> {
  value: T;
  label: string;
  badge?: ReactNode;
  title?: string;
  disabled?: boolean;
  testId?: string;
}

export interface M3SegmentedControlProps<T extends string> {
  value: T;
  options: readonly M3SegmentedOption<T>[];
  onChange: (next: T) => void;
  ariaLabel: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  testId?: string;
}

/**
 * Baseline Material Design 3 single-select Segmented Button (`role="radiogroup"`).
 * Strictly honors the Zero-Filter GPU Compositor Law: animates ONLY `transform` and `opacity`.
 */
export function M3SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  size = 'md',
  testId,
}: M3SegmentedControlProps<T>) {
  const selectedIndex = options.findIndex((opt) => opt.value === value);
  const tabStop = selectedIndex >= 0 && !options[selectedIndex].disabled
    ? selectedIndex
    : options.findIndex((opt) => !opt.disabled);
  const heightClass = size === 'sm' ? 'h-9 text-[12px]' : 'h-10 text-[12.5px]';
  const count = Math.max(1, options.length);

  const handleKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    idx: number,
  ) => {
    if (disabled) return;
    if (!['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const dir = ['ArrowLeft', 'ArrowUp', 'End'].includes(e.key) ? -1 : 1;
    const start = e.key === 'Home' ? -1 : e.key === 'End' ? options.length : idx;
    for (let step = 1; step <= options.length; step++) {
      const nextIdx = (start + dir * step + options.length) % options.length;
      const nextOpt = options[nextIdx];
      if (!nextOpt.disabled) {
        e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIdx]?.focus();
        if (nextOpt.value !== value) onChange(nextOpt.value);
        break;
      }
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      data-testid={testId}
      className="wb-segments relative grid w-full border"
      style={{
        gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))`,
        borderRadius: 'var(--md-sys-shape-corner-full)',
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
        borderColor: 'var(--md-sys-color-outline-variant)',
        opacity: disabled ? 0.55 : 1,
      }}
    >
      {/* GPU-composited sliding tonal selection indicator (`transform` only) */}
      <span
        aria-hidden="true"
        className="m3-segmented-thumb pointer-events-none absolute inset-y-0 left-0 rounded-full"
        style={{
          width: `${100 / count}%`,
          opacity: selectedIndex < 0 ? 0 : 1,
          transform: `translateX(${selectedIndex * 100}%)`,
          backgroundColor: 'var(--md-sys-color-secondary-container)',
        }}
      />

      {options.map((opt, idx) => {
        const selected = opt.value === value;
        const optDisabled = disabled || Boolean(opt.disabled);
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            tabIndex={idx === tabStop ? 0 : -1}
            aria-checked={selected}
            data-testid={opt.testId}
            disabled={optDisabled}
            title={opt.title}
            onClick={() => {
              if (!optDisabled && !selected) {
                onChange(opt.value);
              }
            }}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={`relative z-10 inline-flex items-center justify-center gap-1.5 px-3 font-medium whitespace-nowrap disabled:cursor-not-allowed ${heightClass}`}
            style={{
              borderRadius: 'inherit',
              color: selected
                ? 'var(--md-sys-color-on-secondary-container)'
                : 'var(--md-sys-color-on-surface)',
              backgroundColor: 'transparent',
            }}
          >
            <span
              aria-hidden="true"
              className="m3-segmented-check inline-flex shrink-0 items-center justify-center overflow-hidden"
              style={{
                position: selected ? 'relative' : 'absolute',
                width: '13px',
                opacity: selected ? 1 : 0,
                transform: selected ? 'scale(1)' : 'scale(0.6)',
              }}
            >
              <Check size={13} strokeWidth={2.4} />
            </span>
            <span className="truncate">{opt.label}</span>
            {opt.badge}
          </button>
        );
      })}
    </div>
  );
}
