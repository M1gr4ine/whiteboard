import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Copy,
  Mail,
  MailOpen,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Square,
  Trash2,
} from 'lucide-react';
import type { RunStatus } from '@whiteboard/protocol';

export interface ContextMenuCopyItem {
  id: string;
  label: string;
  value: string;
}

export type ContextMenuTarget =
  | {
      kind: 'run';
      runId: string;
      title: string;
      projectId: string;
      projectName: string;
      pinned: boolean;
      unread: boolean;
      archived: boolean;
      status: RunStatus;
    }
  | {
      kind: 'workspace';
      projectId: string;
      name: string;
      workspaceCwd: string;
      pinned: boolean;
      archived: boolean;
      runCount: number;
    };

export interface SidebarContextMenuState {
  x: number;
  y: number;
  target: ContextMenuTarget;
}

export interface SidebarContextMenuProps {
  menu: SidebarContextMenuState | null;
  onClose: () => void;
  onRename: (target: ContextMenuTarget) => void;
  onTogglePin: (target: ContextMenuTarget) => void;
  onToggleUnread?: (runId: string, nextUnread: boolean) => void;
  onToggleRunPause?: (runId: string, nextStatus: 'paused' | 'running') => void;
  onCopy: (label: string, value: string) => void;
  onToggleArchive: (target: ContextMenuTarget) => void;
  onDelete: (target: ContextMenuTarget) => void;
  onNewSessionInWorkspace?: (projectId: string) => void;
}

export function SidebarContextMenu({
  menu,
  onClose,
  onRename,
  onTogglePin,
  onToggleUnread,
  onToggleRunPause,
  onCopy,
  onToggleArchive,
  onDelete,
  onNewSessionInWorkspace,
}: SidebarContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: 0,
    top: 0,
  });
  const [copyOpen, setCopyOpen] = useState(false);
  const [flipSubmenuLeft, setFlipSubmenuLeft] = useState(false);

  useEffect(() => {
    setCopyOpen(false);
  }, [menu]);

  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 224;
    const height = el?.offsetHeight ?? 280;
    const pad = 8;
    const maxLeft = Math.max(pad, window.innerWidth - width - pad);
    const maxTop = Math.max(pad, window.innerHeight - height - pad);
    const left = Math.min(Math.max(pad, menu.x), maxLeft);
    const top = Math.min(Math.max(pad, menu.y), maxTop);
    setPos({ left, top });
    setFlipSubmenuLeft(left + width + 184 > window.innerWidth - pad);
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    const onScroll = () => onClose();
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const { target } = menu;
  const copyItems: ContextMenuCopyItem[] =
    target.kind === 'run'
      ? [
          { id: 'name', label: '会话名称', value: target.title },
          { id: 'id', label: '会话 ID', value: target.runId },
          { id: 'project', label: '工作区名称', value: target.projectName },
        ]
      : [
          { id: 'name', label: '工作区名称', value: target.name },
          { id: 'path', label: '工作区路径', value: target.workspaceCwd },
          { id: 'id', label: '工作区 ID', value: target.projectId },
        ];

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={target.kind === 'run' ? '会话操作菜单' : '工作区操作菜单'}
      data-testid="sidebar-context-menu"
      className="fixed z-50 w-[224px] py-1.5 select-none"
      style={{
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        borderRadius: '14px',
        backgroundColor: 'var(--md-sys-color-surface-container-high)',
        border: '1px solid var(--md-sys-color-outline-variant)',
        boxShadow: 'var(--md-sys-elevation-level3)',
        color: 'var(--md-sys-color-on-surface)',
      }}
    >
      {target.kind === 'workspace' && onNewSessionInWorkspace && !target.archived && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            onNewSessionInWorkspace(target.projectId);
          }}
          className="m3-interactive flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13px]"
        >
          <Plus size={14} className="shrink-0 opacity-80" />
          <span className="flex-1">新建会话</span>
        </button>
      )}

      {/* Stop / Resume Run */}
      {target.kind === 'run' &&
        onToggleRunPause &&
        (target.status === 'running' ||
          target.status === 'waiting_decision' ||
          target.status === 'paused') && (
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-toggle-pause"
            onClick={() => {
              onClose();
              onToggleRunPause(
                target.runId,
                target.status === 'paused' ? 'running' : 'paused',
              );
            }}
            className="m3-interactive flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13px]"
            style={{
              color:
                target.status === 'paused'
                  ? 'var(--md-sys-color-primary)'
                  : 'var(--md-sys-color-error)',
            }}
          >
            {target.status === 'paused' ? (
              <Play size={14} className="shrink-0" />
            ) : (
              <Square size={14} className="shrink-0" />
            )}
            <span className="flex-1">
              {target.status === 'paused' ? '恢复运行' : '停止会话'}
            </span>
          </button>
        )}

      {/* Rename */}
      <button
        type="button"
        role="menuitem"
        data-testid="ctx-rename"
        onClick={() => {
          onClose();
          onRename(target);
        }}
        className="m3-interactive flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13px]"
      >
        <Pencil size={14} className="shrink-0 opacity-80" />
        <span className="flex-1">重命名</span>
      </button>

      {/* Pin / Unpin */}
      <button
        type="button"
        role="menuitem"
        data-testid="ctx-pin"
        onClick={() => {
          onClose();
          onTogglePin(target);
        }}
        className="m3-interactive flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13px]"
      >
        {target.pinned ? (
          <PinOff size={14} className="shrink-0 opacity-80" />
        ) : (
          <Pin size={14} className="shrink-0 opacity-80" />
        )}
        <span className="flex-1">{target.pinned ? '取消置顶' : '置顶'}</span>
        {target.kind === 'run' && (
          <span
            className="wb-mono text-[11px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            Alt+Shift+P
          </span>
        )}
      </button>

      {/* Mark Unread / Read (sessions only) */}
      {target.kind === 'run' && onToggleUnread && (
        <button
          type="button"
          role="menuitem"
          data-testid="ctx-unread"
          onClick={() => {
            onClose();
            onToggleUnread(target.runId, !target.unread);
          }}
          className="m3-interactive flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13px]"
        >
          {target.unread ? (
            <MailOpen size={14} className="shrink-0 opacity-80" />
          ) : (
            <Mail size={14} className="shrink-0 opacity-80" />
          )}
          <span className="flex-1">
            {target.unread ? '标为已读' : '标为未读'}
          </span>
        </button>
      )}

      <div
        className="my-1.5 h-px"
        style={{ backgroundColor: 'var(--md-sys-color-outline-variant)' }}
      />

      {/* Copy > Submenu */}
      <div
        className="relative"
        onMouseEnter={() => setCopyOpen(true)}
        onMouseLeave={() => setCopyOpen(false)}
      >
        <button
          type="button"
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={copyOpen}
          data-testid="ctx-copy"
          onClick={() => setCopyOpen((v) => !v)}
          className="m3-interactive flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13px]"
          style={{
            backgroundColor: copyOpen ? 'var(--m3-state-hover-bg)' : undefined,
          }}
        >
          <Copy size={14} className="shrink-0 opacity-80" />
          <span className="flex-1">复制</span>
          <ChevronRight
            size={14}
            className="shrink-0"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          />
        </button>

        {copyOpen && (
          <div
            role="menu"
            data-testid="ctx-copy-submenu"
            className={`absolute top-0 z-50 w-[176px] py-1.5 ${
              flipSubmenuLeft ? 'right-full mr-1' : 'left-full ml-1'
            }`}
            style={{
              borderRadius: '14px',
              backgroundColor: 'var(--md-sys-color-surface-container-high)',
              border: '1px solid var(--md-sys-color-outline-variant)',
              boxShadow: 'var(--md-sys-elevation-level3)',
              color: 'var(--md-sys-color-on-surface)',
            }}
          >
            {copyItems.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                data-testid={`ctx-copy-${item.id}`}
                onClick={() => {
                  onClose();
                  onCopy(item.label, item.value);
                }}
                className="m3-interactive flex w-full items-center px-3.5 py-2 text-left text-[13px]"
              >
                <span className="truncate">{item.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div
        className="my-1.5 h-px"
        style={{ backgroundColor: 'var(--md-sys-color-outline-variant)' }}
      />

      {/* Archive / Unarchive */}
      <button
        type="button"
        role="menuitem"
        data-testid="ctx-archive"
        onClick={() => {
          onClose();
          onToggleArchive(target);
        }}
        className="m3-interactive flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13px]"
      >
        {target.archived ? (
          <ArchiveRestore size={14} className="shrink-0 opacity-80" />
        ) : (
          <Archive size={14} className="shrink-0 opacity-80" />
        )}
        <span className="flex-1">
          {target.archived ? '取消归档' : '归档'}
        </span>
        {target.kind === 'run' && (
          <span
            className="wb-mono text-[11px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            Alt+Ctrl+A
          </span>
        )}
      </button>

      {/* Delete */}
      <button
        type="button"
        role="menuitem"
        data-testid="ctx-delete"
        onClick={() => {
          onClose();
          onDelete(target);
        }}
        className="m3-interactive flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13px]"
        style={{ color: 'var(--md-sys-color-error)' }}
      >
        <Trash2 size={14} className="shrink-0" />
        <span className="flex-1">删除</span>
      </button>
    </div>
  );
}

export interface RenameModalProps {
  open: boolean;
  title: string;
  initialValue: string;
  placeholder: string;
  onCancel: () => void;
  onConfirm: (nextName: string) => Promise<void> | void;
}

export function RenameModal({
  open,
  title,
  initialValue,
  placeholder,
  onCancel,
  onConfirm,
}: RenameModalProps) {
  const [value, setValue] = useState(initialValue);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setValue(initialValue);
      setSaving(false);
    }
  }, [open, initialValue]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onCancel]);

  if (!open) return null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = value.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      await onConfirm(trimmed);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="rename-modal"
    >
      <div className="absolute inset-0 bg-black/45" onClick={onCancel} />
      <form
        onSubmit={(e) => void submit(e)}
        className="relative w-full max-w-[400px] space-y-4 p-6"
        style={{
          borderRadius: '24px',
          backgroundColor: 'var(--md-sys-color-surface-container-high)',
          color: 'var(--md-sys-color-on-surface)',
          boxShadow: 'var(--md-sys-elevation-level3)',
        }}
      >
        <h3 className="text-[16px] font-medium">{title}</h3>
        <input
          type="text"
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={placeholder}
          className="h-10 w-full border px-3.5 text-[13.5px]"
          style={{
            borderRadius: '12px',
            backgroundColor: 'var(--md-sys-color-surface-container)',
            borderColor: 'var(--md-sys-color-outline-variant)',
            color: 'var(--md-sys-color-on-surface)',
          }}
        />
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="m3-interactive h-9 px-4 text-[13px] font-medium"
            style={{
              borderRadius: '18px',
              color: 'var(--md-sys-color-primary)',
            }}
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!value.trim() || saving}
            className="m3-interactive h-9 px-4 text-[13px] font-medium disabled:opacity-50"
            style={{
              borderRadius: '18px',
              backgroundColor: 'var(--md-sys-color-primary)',
              color: 'var(--md-sys-color-on-primary)',
            }}
          >
            保存
          </button>
        </div>
      </form>
    </div>
  );
}

export interface ConfirmDeleteModalProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => Promise<void> | void;
}

export function ConfirmDeleteModal({
  open,
  title,
  description,
  confirmLabel,
  onCancel,
  onConfirm,
}: ConfirmDeleteModalProps) {
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (open) setDeleting(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="confirm-delete-modal"
    >
      <div className="absolute inset-0 bg-black/45" onClick={onCancel} />
      <div
        className="relative w-full max-w-[420px] space-y-4 p-6"
        style={{
          borderRadius: '24px',
          backgroundColor: 'var(--md-sys-color-surface-container-high)',
          color: 'var(--md-sys-color-on-surface)',
          boxShadow: 'var(--md-sys-elevation-level3)',
        }}
      >
        <h3 className="text-[16px] font-medium">{title}</h3>
        <p
          className="text-[13px] leading-relaxed"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          {description}
        </p>
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="m3-interactive h-9 px-4 text-[13px] font-medium"
            style={{
              borderRadius: '18px',
              color: 'var(--md-sys-color-on-surface-variant)',
            }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={deleting}
            data-testid="confirm-delete-submit"
            onClick={async () => {
              setDeleting(true);
              try {
                await onConfirm();
              } finally {
                setDeleting(false);
              }
            }}
            className="m3-interactive h-9 px-4 text-[13px] font-medium disabled:opacity-50"
            style={{
              borderRadius: '18px',
              backgroundColor: 'var(--md-sys-color-error)',
              color: 'var(--md-sys-color-on-error)',
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
