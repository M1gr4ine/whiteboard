import { lazy, Suspense, type ComponentType } from 'react';
import { Activity } from 'lucide-react';

// A missing decorative chunk must never take down the chat or its draft.
function optionalEffect<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  return lazy<ComponentType<Props>>(async () => {
    try {
      return { default: await load() };
    } catch (error) {
      console.error('Failed to load agent effect', error);
      return { default: () => null };
    }
  });
}
const Orb = optionalEffect(() => import('thinking-orbs').then(m => m.ThinkingOrb));
const Glow = optionalEffect(() => import('voice-glow').then(m => m.default));
const Beam = optionalEffect(() => import('border-beam').then(m => m.default));

interface EffectProps {
  isLight: boolean;
  reducedMotion: boolean;
}

export function WorkingStatus({ count, isLight, reducedMotion }: EffectProps & { count: number }) {
  const fallback = <Activity aria-hidden size={16} />;
  return (
    <span className="wb-working-status" role="status">
      {reducedMotion ? fallback : (
        <Suspense fallback={fallback}>
          <span aria-hidden="true" className="inline-flex">
            <Orb size={20} state="working" speed={0.72} theme={isLight ? 'light' : 'dark'} />
          </span>
        </Suspense>
      )}
      {count ? `${count} 位执行中` : '启动中'}
    </span>
  );
}

// Decorative siblings keep the textarea mounted across uploads, sends and agent turns.
// Drive the glow from application state only. No audio input or microphone access.
export function ProcessingGlow({ isLight, reducedMotion }: EffectProps) {
  if (reducedMotion) return null;
  return (
    <Suspense fallback={null}>
      <div aria-hidden="true" className="wb-processing-glow pointer-events-none absolute inset-0">
        <Glow
          style={{ height: '100%', width: '100%' }}
          theme={isLight ? 'light' : 'dark'}
          active staticColors colorVariant="ocean" level={0.38} bands={false} bend={0} idle={0}
          borderRadius={16} distortion={0} bandStrength={0} glowSize={0.5}
        >
          {null}
        </Glow>
      </div>
    </Suspense>
  );
}

// Hold the beam at the bottom edge. Only the surrounding opacity pulses.
const stillBeam = `
  [data-beam="{id}"][data-active] {
    animation: none;
    --beam-x-{id}: 0.58;
    --beam-opacity-{id}: 1;
  }
`;

export function FolderBeam({ isLight, reducedMotion }: EffectProps) {
  if (reducedMotion) return null;
  return (
    <Suspense fallback={null}>
      <div aria-hidden="true" className="wb-working-beam pointer-events-none absolute inset-0 overflow-hidden">
        <Beam
          size="sm" active staticColors theme={isLight ? 'light' : 'dark'}
          colorVariant="ocean" borderRadius={12} strength={0.58} glowSize={0.5}
          style={{ width: '100%', height: '100%' }} css={stillBeam}
        >
          {null}
        </Beam>
      </div>
    </Suspense>
  );
}
