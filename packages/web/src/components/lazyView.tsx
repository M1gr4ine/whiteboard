import { lazy, Suspense, type ComponentType } from 'react';
import { Loader2 } from 'lucide-react';

export function ViewLoading() {
  return (
    <div role="status" className="flex flex-1 items-center justify-center gap-2 text-[13px]">
      <Loader2 size={18} className="wb-animate-spin" style={{ color: 'var(--md-sys-color-primary)' }} />
      <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>正在加载…</span>
    </div>
  );
}

function ViewLoadError() {
  return (
    <div role="alert" className="flex flex-1 items-center justify-center gap-2 text-[13px]">
      视图加载失败
      <button type="button" className="underline" onClick={() => window.location.reload()}>刷新页面</button>
    </div>
  );
}

export function lazyView<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  const View = lazy(async () => {
    try {
      return { default: await load() };
    } catch (error) {
      console.error('Failed to load Whiteboard view', error);
      return { default: ViewLoadError };
    }
  });

  return function DeferredView(props: Props) {
    return (
      <Suspense fallback={<ViewLoading />}>
        <View {...props} />
      </Suspense>
    );
  };
}
