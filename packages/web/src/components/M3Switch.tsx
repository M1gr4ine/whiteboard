import { Check } from 'lucide-react';

export function M3Switch({
  checked,
  disabled,
  label,
  testId,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  testId?: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      disabled={disabled}
      onClick={onToggle}
      className="wb-switch relative inline-flex h-8 w-[52px] shrink-0 items-center border disabled:opacity-50"
      style={{
        borderRadius: '16px',
        backgroundColor: checked
          ? 'var(--md-sys-color-primary)'
          : 'var(--md-sys-color-surface-container-highest)',
        borderColor: checked
          ? 'var(--md-sys-color-primary)'
          : 'var(--md-sys-color-outline)',
      }}
    >
      <span
        className="grid h-6 w-6 place-items-center rounded-full"
        style={{
          backgroundColor: checked
            ? 'var(--md-sys-color-on-primary)'
            : 'var(--md-sys-color-outline)',
          color: 'var(--md-sys-color-primary)',
          transform: checked ? 'translateX(23px)' : 'translateX(3px) scale(.7)',
        }}
      >
        {checked && <Check size={15} strokeWidth={2.5} aria-hidden />}
      </span>
    </button>
  );
}
