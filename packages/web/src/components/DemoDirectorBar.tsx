import { useState } from 'react';
import {
  BellRing,
  ChevronDown,
  ChevronUp,
  Eye,
  GitMerge,
  History,
  Loader2,
  Paperclip,
  RotateCcw,
  Send,
} from 'lucide-react';
import type { DemoAction } from '@whiteboard/protocol';

export interface DemoDirectorBarProps {
  busyAction: DemoAction | null;
  onTrigger: (action: DemoAction) => void;
}

interface DemoButtonSpec {
  action: DemoAction;
  step: string;
  label: string;
  hint: string;
  accent: string;
  icon: typeof Eye;
}

const DEMO_BUTTONS: DemoButtonSpec[] = [
  {
    action: 'pull',
    step: '①',
    label: '@backend 取阅',
    hint: '触发 Pull-Horizon 游标滑行与微光扫掠（真实 board_read）',
    accent: 'var(--wb-cobalt)',
    icon: Eye,
  },
  {
    action: 'join',
    step: '②',
    label: '并行 [done] 汇合',
    hint: '模拟 @backend 交活点亮并行汇合电路并唤醒 @reviewer',
    accent: 'var(--wb-emerald)',
    icon: GitMerge,
  },
  {
    action: 'decision',
    step: '③',
    label: 'HUD 拍板卡',
    hint: '触发 @architect 调用 board_ask_user 弹出 HUD 一键拍板卡',
    accent: 'var(--wb-amber)',
    icon: BellRing,
  },
  {
    action: 'flight',
    step: '④',
    label: '跨栏纸飞机交接',
    hint: '触发 6 顶点折纸飞机从群聊 #seq 飞向看板 @role',
    accent: '#0EA5E9',
    icon: Send,
  },
  {
    action: 'timeliness',
    step: '⑤',
    label: '时效编辑/撤回/覆盖',
    hint: '演示取阅前原地编辑、未读撤回与已读覆盖折叠 (Supersede)',
    accent: '#14B8A6',
    icon: History,
  },
];

export function DemoDirectorBar({
  busyAction,
  onTrigger,
}: DemoDirectorBarProps) {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <div
      className="shrink-0 border-t px-3 py-1.5"
      style={{
        backgroundColor: 'var(--wb-rail)',
        borderColor: 'var(--wb-border)',
      }}
      data-testid="demo-director-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] font-semibold transition-colors"
            style={{
              color: 'var(--wb-text-secondary)',
              backgroundColor: 'var(--wb-hover)',
            }}
          >
            <Paperclip size={11} style={{ color: 'var(--wb-emerald)' }} />
            <span>动效与协议控制台</span>
            <span
              className="wb-mono text-[9.5px] font-normal"
              style={{ color: 'var(--wb-text-muted)' }}
            >
              SQLite WAL + SSE
            </span>
            {collapsed ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
        </div>

        {!collapsed && (
          <div className="flex flex-wrap items-center gap-1.5">
            {DEMO_BUTTONS.map((btn) => {
              const Icon = btn.icon;
              const isBusy = busyAction === btn.action;
              return (
                <button
                  key={btn.action}
                  type="button"
                  data-testid={`demo-btn-${btn.action}`}
                  disabled={busyAction !== null}
                  title={btn.hint}
                  onClick={() => onTrigger(btn.action)}
                  className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition-transform active:scale-[0.98] disabled:opacity-55"
                  style={{
                    backgroundColor: 'var(--wb-elevated)',
                    borderColor: 'var(--wb-border)',
                    color: 'var(--wb-text)',
                  }}
                >
                  {isBusy ? (
                    <Loader2
                      size={12}
                      className="wb-animate-spin"
                      style={{ color: btn.accent }}
                    />
                  ) : (
                    <Icon size={12} style={{ color: btn.accent }} />
                  )}
                  <span
                    className="wb-mono text-[10.5px]"
                    style={{ color: btn.accent }}
                  >
                    {btn.step}
                  </span>
                  <span>{btn.label}</span>
                </button>
              );
            })}

            <button
              type="button"
              data-testid="demo-btn-reset"
              disabled={busyAction !== null}
              title="重置演示 SQLite 数据库回到初始三需求场景"
              onClick={() => onTrigger('reset')}
              className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11.5px] font-medium transition-transform active:scale-[0.98] disabled:opacity-55"
              style={{
                backgroundColor: 'transparent',
                borderColor: 'var(--wb-border)',
                color: 'var(--wb-text-secondary)',
              }}
            >
              {busyAction === 'reset' ? (
                <Loader2 size={12} className="wb-animate-spin" />
              ) : (
                <RotateCcw size={12} />
              )}
              <span>重置</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
