import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Check, Folder, Loader2, X } from 'lucide-react';
import type {
  BoardStartRunRequest,
  BoardStartRunResponse,
  OfferedProject,
  WorkflowPreset,
} from '@whiteboard/protocol';

export interface NewSessionDialogProps {
  open: boolean;
  initialProjectId?: string;
  offeredProjects: OfferedProject[];
  workflows: WorkflowPreset[];
  reducedMotion: boolean;
  onClose: () => void;
  onStartRun: (input: BoardStartRunRequest) => Promise<BoardStartRunResponse>;
}

const QUICK_EXAMPLES = [
  {
    label: 'Token 刷新重构',
    title: 'OAuth 刷新令牌单飞并发锁改造',
    presetId: 'full-delivery',
    requirement:
      '重构刷新令牌机制，多请求并发遇到 401 时合并为单飞刷新并兼容旧版令牌。',
  },
  {
    label: '快捷键检索',
    title: '全局快捷键与消息检索',
    presetId: 'parallel-feature',
    requirement:
      '新增本地消息检索索引，支持按成员与关键词快速定位到对应简报。',
  },
];

export function NewSessionDialog({
  open,
  initialProjectId,
  offeredProjects,
  workflows,
  reducedMotion,
  onClose,
  onStartRun,
}: NewSessionDialogProps) {
  const [selectedProject, setSelectedProject] = useState(
    initialProjectId ?? offeredProjects[0]?.projectId ?? 'whiteboard',
  );
  const [useCustomPath, setUseCustomPath] = useState(false);
  const [customPath, setCustomPath] = useState('');
  const [presetId, setPresetId] = useState(
    workflows[0]?.presetId ?? 'full-delivery',
  );
  const [title, setTitle] = useState('');
  const [requirement, setRequirement] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (initialProjectId) {
      setSelectedProject(initialProjectId);
      setUseCustomPath(false);
    } else if (offeredProjects[0]) {
      setSelectedProject(offeredProjects[0].projectId);
    }
    if (workflows[0] && !workflows.some((w) => w.presetId === presetId)) {
      setPresetId(workflows[0].presetId);
    }
    setErrorMsg(null);
  }, [open, initialProjectId, offeredProjects, workflows, presetId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    const cleanReq = requirement.trim();
    const projectVal = useCustomPath ? customPath.trim() : selectedProject;
    if (!projectVal) {
      setErrorMsg('请选择项目目录');
      return;
    }
    if (!cleanTitle || !cleanReq) {
      setErrorMsg('请填写主题与简报说明');
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await onStartRun({
        title: cleanTitle,
        requirement: cleanReq,
        project: projectVal,
        presetId,
        originSurface: 'hub_sheet',
      });
      if (res.ok) {
        setTitle('');
        setRequirement('');
        onClose();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '创建失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="新建会话"
          data-testid="new-session-dialog"
        >
          {/* Opacity-only scrim */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reducedMotion ? 0 : 0.15 }}
            onClick={onClose}
            className="absolute inset-0 bg-black/45"
          />

          <motion.div
            initial={
              reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 8 }
            }
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={
              reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.97, y: 6 }
            }
            transition={{
              duration: reducedMotion ? 0 : 0.22,
              ease: [0.2, 0.9, 0.2, 1],
            }}
            className="relative flex max-h-[88vh] w-full max-w-[520px] flex-col overflow-hidden"
            style={{
              borderRadius: '28px',
              backgroundColor: 'var(--md-sys-color-surface-container-high)',
              color: 'var(--md-sys-color-on-surface)',
              boxShadow: 'var(--md-sys-elevation-level3)',
            }}
          >
            {/* Header */}
            <div className="flex items-center justify-between px-6 pt-6 pb-3">
              <h2 className="text-[18px] font-medium">新建会话</h2>
              <button
                type="button"
                onClick={onClose}
                className="m3-interactive flex h-9 w-9 items-center justify-center rounded-full"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                aria-label="关闭"
              >
                <X size={18} />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="flex-1 space-y-5 overflow-y-auto px-6 pb-6"
            >
              {/* Project selector */}
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span
                    className="text-[12.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    项目
                  </span>
                  <button
                    type="button"
                    onClick={() => setUseCustomPath((v) => !v)}
                    className="text-[12px] font-medium"
                    style={{ color: 'var(--md-sys-color-primary)' }}
                  >
                    {useCustomPath ? '选择已有项目' : '自定义路径'}
                  </button>
                </div>

                {useCustomPath ? (
                  <input
                    type="text"
                    value={customPath}
                    onChange={(e) => setCustomPath(e.target.value)}
                    placeholder="f:\Applications\project"
                    className="wb-mono w-full border px-3.5 py-2.5 text-[13px] focus:outline-none"
                    style={{
                      borderRadius: '12px',
                      backgroundColor: 'var(--md-sys-color-surface-container)',
                      borderColor: 'var(--md-sys-color-outline-variant)',
                      color: 'var(--md-sys-color-on-surface)',
                    }}
                  />
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {offeredProjects.map((proj) => {
                      const active = selectedProject === proj.projectId;
                      return (
                        <button
                          key={proj.projectId}
                          type="button"
                          onClick={() => setSelectedProject(proj.projectId)}
                          className="m3-interactive inline-flex h-9 items-center gap-1.5 border px-3.5 text-[13px] font-medium"
                          style={{
                            borderRadius: '18px',
                            backgroundColor: active
                              ? 'var(--md-sys-color-secondary-container)'
                              : 'transparent',
                            borderColor: active
                              ? 'transparent'
                              : 'var(--md-sys-color-outline-variant)',
                            color: active
                              ? 'var(--md-sys-color-on-secondary-container)'
                              : 'var(--md-sys-color-on-surface)',
                          }}
                        >
                          {active ? <Check size={14} /> : <Folder size={14} />}
                          <span>{proj.name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Workflow preset */}
              <div>
                <div
                  className="mb-2 text-[12.5px] font-medium"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  协作流程
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {workflows.map((wf) => {
                    const active = wf.presetId === presetId;
                    return (
                      <button
                        key={wf.presetId}
                        type="button"
                        onClick={() => setPresetId(wf.presetId)}
                        className="m3-interactive border p-3 text-left"
                        style={{
                          borderRadius: '14px',
                          backgroundColor: active
                            ? 'var(--md-sys-color-secondary-container)'
                            : 'var(--md-sys-color-surface-container)',
                          borderColor: active
                            ? 'var(--md-sys-color-primary)'
                            : 'transparent',
                          color: active
                            ? 'var(--md-sys-color-on-secondary-container)'
                            : 'var(--md-sys-color-on-surface)',
                        }}
                      >
                        <div className="text-[12.5px] font-medium">
                          {wf.name}
                        </div>
                        <div
                          className="mt-0.5 text-[11px]"
                          style={{ opacity: 0.78 }}
                        >
                          {wf.stages.length} 个阶段
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Title & Description */}
              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span
                    className="text-[12.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    需求内容
                  </span>
                  <div className="flex items-center gap-1.5">
                    {QUICK_EXAMPLES.map((ex) => (
                      <button
                        key={ex.label}
                        type="button"
                        onClick={() => {
                          setTitle(ex.title);
                          setRequirement(ex.requirement);
                          if (workflows.some((w) => w.presetId === ex.presetId)) {
                            setPresetId(ex.presetId);
                          }
                        }}
                        className="m3-interactive px-2.5 py-1 text-[11.5px]"
                        style={{
                          borderRadius: '12px',
                          backgroundColor:
                            'var(--md-sys-color-surface-container)',
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {ex.label}
                      </button>
                    ))}
                  </div>
                </div>

                <input
                  type="text"
                  data-testid="new-session-title-input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="会话标题"
                  className="w-full border px-3.5 py-2.5 text-[14px] focus:outline-none"
                  style={{
                    borderRadius: '12px',
                    backgroundColor: 'var(--md-sys-color-surface-container)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                />

                <textarea
                  rows={4}
                  data-testid="new-session-requirement-input"
                  value={requirement}
                  onChange={(e) => setRequirement(e.target.value)}
                  placeholder="简述目标与约束…"
                  className="mt-2.5 w-full resize-none border px-3.5 py-2.5 text-[13.5px] leading-relaxed focus:outline-none"
                  style={{
                    borderRadius: '12px',
                    backgroundColor: 'var(--md-sys-color-surface-container)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                />
              </div>

              {errorMsg && (
                <div
                  className="px-3.5 py-2.5 text-[12.5px]"
                  style={{
                    borderRadius: '12px',
                    backgroundColor: 'var(--md-sys-color-error-container)',
                    color: 'var(--md-sys-color-on-error-container)',
                  }}
                >
                  {errorMsg}
                </div>
              )}

              {/* Footer Actions */}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={onClose}
                  className="m3-interactive h-10 px-4 text-[13.5px] font-medium"
                  style={{
                    borderRadius: '20px',
                    color: 'var(--md-sys-color-primary)',
                  }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  data-testid="new-session-submit"
                  disabled={submitting}
                  className="m3-interactive inline-flex h-10 items-center gap-1.5 px-5 text-[13.5px] font-medium disabled:opacity-60"
                  style={{
                    borderRadius: '20px',
                    backgroundColor: 'var(--md-sys-color-primary)',
                    color: 'var(--md-sys-color-on-primary)',
                  }}
                >
                  {submitting && <Loader2 size={14} className="wb-animate-spin" />}
                  <span>创建</span>
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
