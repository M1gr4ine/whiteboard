import {
  CAPABILITY_BETA_BADGE_TEXT,
  CAPABILITY_BETA_FULL_LABEL,
  CAPABILITY_BETA_TOOLTIP,
} from '../api/swarmUi';

export interface CapabilityBetaBadgeProps {
  size?: 'xs' | 'sm';
  showFullLabel?: boolean;
  title?: string;
  className?: string;
  testId?: string;
}

/**
 * Calm Material Design 3 tonal Beta badge marking Capability Orchestration (`能力编排`)
 * as a Beta testing feature across dark & light surfaces with zero blur/shadow animation.
 */
export function CapabilityBetaBadge({
  size = 'xs',
  showFullLabel = false,
  title = CAPABILITY_BETA_TOOLTIP,
  className = '',
  testId,
}: CapabilityBetaBadgeProps) {
  const sizeClass =
    size === 'sm'
      ? 'px-2 py-0.5 text-[10.5px]'
      : 'px-1.5 py-[2px] text-[9.5px]';

  return (
    <span
      data-testid={testId}
      title={title}
      aria-label={CAPABILITY_BETA_FULL_LABEL}
      className={`inline-flex shrink-0 items-center rounded-full font-semibold leading-none tracking-[0.02em] ${sizeClass} ${className}`}
      style={{
        backgroundColor: 'var(--md-sys-color-tertiary-container)',
        color: 'var(--md-sys-color-on-tertiary-container)',
      }}
    >
      {showFullLabel ? CAPABILITY_BETA_FULL_LABEL : CAPABILITY_BETA_BADGE_TEXT}
    </span>
  );
}
