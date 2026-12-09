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
  const selectedIndex = Math.max(
    0,
    options.findIndex((opt) => opt.value === value),
  );
  const heightClass = size === 'sm' ? 'h-9 text-[12px]' : 'h-10 text-[12.5px]';
  const count = Math.max(1, options.length);

  const handleKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    idx: number,
  ) => {
    if (disabled) return;
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const dir = e.key === 'ArrowRight' ? 1 : -1;
    for (let step = 1; step <= options.length; step++) {
      const nextIdx = (idx + dir * step + options.length) % options.length;
      const nextOpt = options[nextIdx];
      if (!nextOpt.disabled) {
        onChange(nextOpt.value);
        break;
      }
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      data-testid={testId}
      className="relative grid w-full overflow-hidden border"
      style={{
        gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))`,
        borderRadius: '20px',
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
        borderColor: 'var(--md-sys-color-outline)',
        opacity: disabled ? 0.55 : 1,
      }}
    >
      {/* GPU-composited sliding tonal selection indicator (`transform` only) */}
      <span
        aria-hidden="true"
        className="m3-segmented-thumb pointer-events-none absolute inset-y-0 left-0"
        style={{
          width: `${100 / count}%`,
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
              borderLeft:
                idx > 0
                  ? '1px solid var(--md-sys-color-outline-variant)'
                  : undefined,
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
                width: selected ? '13px' : '0px',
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
