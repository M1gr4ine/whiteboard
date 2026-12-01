import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  Folder,
  Info,
  Loader2,
  Rocket,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  BoardStartRunRequest,
  BoardStartRunResponse,
  OfferedProject,
  ProviderCapability,
  RoleProfile,
  WorkflowPreset,
} from '@whiteboard/protocol';
import {
  getClientMeta,
  getEffectiveModelLabel,
  quotaColor,
} from '../api/format';

export interface NewRunSheetProps {
  open: boolean;
  initialProjectId?: string;
  offeredProjects: OfferedProject[];
  workflows: WorkflowPreset[];
  roles: RoleProfile[];
  providers: ProviderCapability[];
  reducedMotion: boolean;
  onClose: () => void;
  onStartRun: (input: BoardStartRunRequest) => Promise<BoardStartRunResponse>;
}

const QUICK_TEMPLATES: Array<{
  label: string;
  title: string;
  presetId: string;
  requirement: string;
}> = [
  {
    label: '🔐 Token 刷新并发锁重构',
    title: 'OAuth 刷新令牌单飞并发锁与离线重连改造',
    presetId: 'full-delivery',
    requirement:
      '重构刷新令牌机制：多请求并发触发 401 时必须合并为单飞刷新；新增 WAL 持久化安全回退，兼容旧版客户端令牌；要求 @architect 先定接口契约，@backend 与 @frontend 并行实现并由 @reviewer 与 @qa 验收。',
  },
  {
    label: '⚡ 看板全文检索与快捷键',
    title: '白板全局快捷键 (⌘K) 与需求帖子增量检索',
    presetId: 'parallel-feature',
    requirement:
      '新增需求看板与群聊流本地检索索引，支持按 @角色、#seq 与关键词快速跳转；保证检索高亮零重排闪烁且严格遵守 GPU 合成属性规范。',
  },
  {
    label: '🧪 SQLite 写入并发边界修复',
    title: '修复高并发下 board_post 幂等键重放边界',
    presetId: 'quick-fix',
    requirement:
      '复现并修复两个并发 MCP 调用携带相同 callId 时的事务竞争，补充自动化回归单测并由 @reviewer 核准源码事实。',
  },
];

export function NewRunSheet({
  open,
  initialProjectId,
  offeredProjects,
  workflows,
  roles,
  providers,
  reducedMotion,
  onClose,
  onStartRun,
}: NewRunSheetProps) {
  const [selectedProject, setSelectedProject] = useState<string>(
    initialProjectId ?? offeredProjects[0]?.projectId ?? 'whiteboard',
  );
  const [useCustomPath, setUseCustomPath] = useState(false);
  const [customPath, setCustomPath] = useState('');
  const [presetId, setPresetId] = useState<string>(
    workflows[0]?.presetId ?? 'full-delivery',
  );
  const [title, setTitle] = useState('');
  const [requirement, setRequirement] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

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
    setSubmitError(null);
  }, [open, initialProjectId, offeredProjects, workflows, presetId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const activePreset = useMemo(
    () => workflows.find((w) => w.presetId === presetId) ?? workflows[0] ?? null,
    [workflows, presetId],
  );

  const enrolledRoles = useMemo(() => {
    if (!activePreset) return [];
    const seen = new Set<string>();
    const list: RoleProfile[] = [];
    for (const stage of activePreset.stages) {
      for (const roleId of stage.roleIds) {
        if (seen.has(roleId)) continue;
        seen.add(roleId);
        const found = roles.find((r) => r.roleId === roleId);
        if (found) list.push(found);
      }
    }
    return list;
  }, [activePreset, roles]);

  const antigravityProvider = providers.find((p) => p.client === 'antigravity');
  const codexProvider = providers.find((p) => p.client === 'codex');

  const applyTemplate = (tpl: (typeof QUICK_TEMPLATES)[number]) => {
    setTitle(tpl.title);
    setRequirement(tpl.requirement);
    if (workflows.some((w) => w.presetId === tpl.presetId)) {
      setPresetId(tpl.presetId);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    const cleanReq = requirement.trim();
    const projectVal = useCustomPath ? customPath.trim() : selectedProject;
    if (!cleanTitle || !cleanReq) {
      setSubmitError('请填写需求标题与需求说明（或点选上方快捷模板 2 步发车）。');
      return;
    }
    if (!projectVal) {
      setSubmitError('请选择或输入项目目录。');
      return;
    }

    setSubmitting(true);
    setSubmitError(null);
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
      setSubmitError(err instanceof Error ? err.message : '发起需求失败');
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
          aria-label="新建需求工作流"
          data-testid="new-run-sheet"
        >
          {/* Scrim (opacity ONLY — zero backdrop-filter animation) */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={onClose}
            className="absolute inset-0 bg-black/60"
          />

          <motion.div
            initial={
              reducedMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.96, y: 10 }
            }
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={
              reducedMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.97, y: 8 }
            }
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="relative flex max-h-[90vh] w-full max-w-[660px] flex-col overflow-hidden rounded-2xl border"
            style={{
              backgroundColor: 'var(--wb-surface)',
              borderColor: 'var(--wb-border-strong)',
              boxShadow: 'var(--wb-shadow-md)',
            }}
          >
            {/* Sheet Header */}
            <div
              className="flex items-center justify-between border-b px-5 py-3.5"
              style={{ borderColor: 'var(--wb-border)' }}
            >
              <div className="flex items-center gap-2">
                <div
                  className="flex h-7 w-7 items-center justify-center rounded-lg"
                  style={{
                    backgroundColor: 'var(--wb-cobalt-soft)',
                    color: 'var(--wb-cobalt)',
                  }}
                >
                  <Rocket size={15} />
                </div>
                <div>
                  <h2
                    className="text-[14.5px] font-semibold"
                    style={{ color: 'var(--wb-text)' }}
                  >
                    新建需求工作流 · Start Requirement Run
                  </h2>
                  <p
                    className="text-[11px]"
                    style={{ color: 'var(--wb-text-muted)' }}
                  >
                    三项发车：选项目目录 → 选工作流预设 → 填需求说明（写入 #1 规格卡并进入独立看板）
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg p-1.5 transition-colors"
                style={{
                  color: 'var(--wb-text-muted)',
                  backgroundColor: 'var(--wb-hover)',
                }}
                aria-label="关闭弹窗"
              >
                <X size={15} />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="flex-1 space-y-4 overflow-y-auto px-5 py-4"
            >
              {/* FIELD 1: Project Directory */}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label
                    className="text-[12px] font-semibold"
                    style={{ color: 'var(--wb-text)' }}
                  >
                    1. 选择项目目录
                  </label>
                  <button
                    type="button"
                    onClick={() => setUseCustomPath((v) => !v)}
                    className="text-[11px] font-medium"
                    style={{ color: 'var(--wb-cobalt)' }}
                  >
                    {useCustomPath ? '返回快捷项目列表' : '输入自定义路径…'}
                  </button>
                </div>

                {useCustomPath ? (
                  <input
                    type="text"
                    value={customPath}
                    onChange={(e) => setCustomPath(e.target.value)}
                    placeholder="例如：f:\Applications\my-service"
                    className="wb-mono w-full rounded-xl border px-3 py-2 text-[12px] focus:outline-none"
                    style={{
                      backgroundColor: 'var(--wb-card-subtle)',
                      borderColor: 'var(--wb-border-strong)',
                      color: 'var(--wb-text)',
                    }}
                  />
                ) : (
                  <div className="grid grid-cols-3 gap-2">
                    {offeredProjects.map((proj) => {
                      const active = selectedProject === proj.projectId;
                      return (
                        <button
                          key={proj.projectId}
                          type="button"
                          onClick={() => setSelectedProject(proj.projectId)}
                          className="rounded-xl border p-2.5 text-left transition-colors"
                          style={{
                            backgroundColor: active
                              ? 'var(--wb-cobalt-soft)'
                              : 'var(--wb-card-subtle)',
                            borderColor: active
                              ? 'var(--wb-cobalt-border)'
                              : 'var(--wb-border)',
                          }}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span
                              className="flex items-center gap-1.5 text-[12px] font-semibold truncate"
                              style={{ color: 'var(--wb-text)' }}
                            >
                              <Folder
                                size={13}
                                style={{
                                  color: active
                                    ? 'var(--wb-cobalt)'
                                    : 'var(--wb-text-muted)',
                                }}
                              />
                              {proj.name}
                            </span>
                            {active && (
                              <Check
                                size={12}
                                style={{ color: 'var(--wb-cobalt)' }}
                              />
                            )}
                          </div>
                          <div
                            className="wb-mono mt-1 truncate text-[10px]"
                            style={{ color: 'var(--wb-text-muted)' }}
                          >
                            {proj.workspaceCwd}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* FIELD 2: Workflow Preset + Enrolled Roles + Honest Quota */}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label
                    className="text-[12px] font-semibold"
                    style={{ color: 'var(--wb-text)' }}
                  >
                    2. 选择工作流预设
                  </label>
                  {antigravityProvider?.quota && (
                    <span
                      className="wb-mono inline-flex items-center gap-1.5 text-[11px]"
                      style={{ color: 'var(--wb-text-secondary)' }}
                    >
                      <span>Antigravity 实时配额</span>
                      <span
                        className="font-semibold"
                        style={{
                          color: quotaColor(antigravityProvider.quota.left),
                        }}
                      >
                        {antigravityProvider.quota.left}% 余量
                      </span>
                      <span style={{ color: 'var(--wb-text-muted)' }}>
                        ({antigravityProvider.quota.resetsAt} 重置)
                      </span>
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-2">
                  {workflows.map((wf) => {
                    const active = wf.presetId === presetId;
                    return (
                      <button
                        key={wf.presetId}
                        type="button"
                        onClick={() => setPresetId(wf.presetId)}
                        className="rounded-xl border p-2.5 text-left transition-colors"
                        style={{
                          backgroundColor: active
                            ? 'var(--wb-elevated)'
                            : 'var(--wb-card-subtle)',
                          borderColor: active
                            ? 'var(--wb-emerald-border)'
                            : 'var(--wb-border)',
                        }}
                      >
                        <div className="flex items-center justify-between">
                          <span
                            className="text-[12px] font-semibold"
                            style={{ color: 'var(--wb-text)' }}
                          >
                            {wf.name}
                          </span>
                          <span
                            className="wb-mono text-[10px]"
                            style={{ color: 'var(--wb-text-muted)' }}
                          >
                            {wf.stages.length} 阶段
                          </span>
                        </div>
                        <p
                          className="mt-1 line-clamp-2 text-[10.5px] leading-snug"
                          style={{ color: 'var(--wb-text-muted)' }}
                        >
                          {wf.description}
                        </p>
                      </button>
                    );
                  })}
                </div>

                {/* Enrolled Role Roster + Honest Windows Codex Notice */}
                {enrolledRoles.length > 0 && (
                  <div
                    className="mt-2.5 rounded-xl border p-3"
                    style={{
                      backgroundColor: 'var(--wb-card-subtle)',
                      borderColor: 'var(--wb-border)',
                    }}
                  >
                    <div className="flex flex-wrap gap-1.5">
                      {enrolledRoles.map((role) => {
                        const meta = getClientMeta(role.client);
                        const provider = providers.find(
                          (p) => p.client === role.client,
                        );
                        return (
                          <div
                            key={role.roleId}
                            className="inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px]"
                            style={{
                              backgroundColor: 'var(--wb-elevated)',
                              borderColor: role.enabled
                                ? 'var(--wb-border)'
                                : 'var(--wb-rose-border)',
                              opacity: role.enabled ? 1 : 0.6,
                            }}
                          >
                            <span
                              className="h-2 w-2 rounded-full"
                              style={{ backgroundColor: meta.color }}
                            />
                            <span
                              className="wb-mono font-semibold"
                              style={{ color: 'var(--wb-text)' }}
                            >
                              @{role.roleId}
                            </span>
                            <span style={{ color: 'var(--wb-text-muted)' }}>
                              ·
                            </span>
                            <span
                              className="wb-mono text-[10.5px]"
                              style={{ color: 'var(--wb-text-secondary)' }}
                            >
                              {getEffectiveModelLabel(
                                role.client,
                                role.model,
                                providers,
                              )}
                            </span>
                            {provider?.quota && (
                              <span
                                className="wb-mono text-[10px] font-medium"
                                style={{
                                  color: quotaColor(provider.quota.left),
                                }}
                              >
                                {provider.quota.left}%
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {codexProvider?.honestDefaultNotice && (
                      <div
                        className="mt-2 flex items-start gap-1.5 text-[10.5px]"
                        style={{ color: 'var(--wb-text-muted)' }}
                      >
                        <Info
                          size={12}
                          className="mt-0.5 shrink-0"
                          style={{ color: 'var(--wb-emerald)' }}
                        />
                        <span>
                          Windows Codex 如实对齐：
                          <strong style={{ color: 'var(--wb-text-secondary)' }}>
                            {codexProvider.honestDefaultNotice}
                          </strong>
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* FIELD 3: Requirement Title + Brief + 1-click Quick Templates */}
              <div>
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <label
                    className="text-[12px] font-semibold"
                    style={{ color: 'var(--wb-text)' }}
                  >
                    3. 需求标题与背景说明（自动生成 #1 规格卡）
                  </label>
                  <div className="flex flex-wrap items-center gap-1">
                    {QUICK_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.label}
                        type="button"
                        onClick={() => applyTemplate(tpl)}
                        className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-medium transition-colors"
                        style={{
                          backgroundColor: 'var(--wb-hover)',
                          borderColor: 'var(--wb-border)',
                          color: 'var(--wb-text-secondary)',
                        }}
                      >
                        <Sparkles size={10} style={{ color: 'var(--wb-cobalt)' }} />
                        {tpl.label}
                      </button>
                    ))}
                  </div>
                </div>

                <input
                  type="text"
                  data-testid="new-run-title-input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="输入简洁清晰的需求标题…"
                  className="w-full rounded-xl border px-3 py-2 text-[13px] font-medium focus:outline-none"
                  style={{
                    backgroundColor: 'var(--wb-card-subtle)',
                    borderColor: 'var(--wb-border-strong)',
                    color: 'var(--wb-text)',
                  }}
                />

                <textarea
                  rows={4}
                  data-testid="new-run-requirement-input"
                  value={requirement}
                  onChange={(e) => setRequirement(e.target.value)}
                  placeholder="描述目标、约束边界与验收标准。各角色将在自己的检查点通过 board_read 主动取阅，不打断运行中回合。"
                  className="mt-2 w-full resize-none rounded-xl border px-3 py-2 text-[12.5px] leading-relaxed focus:outline-none"
                  style={{
                    backgroundColor: 'var(--wb-card-subtle)',
                    borderColor: 'var(--wb-border-strong)',
                    color: 'var(--wb-text)',
                  }}
                />
              </div>

              {submitError && (
                <div
                  className="rounded-lg border px-3 py-2 text-[11.5px]"
                  style={{
                    backgroundColor: 'var(--wb-rose-soft)',
                    borderColor: 'var(--wb-rose-border)',
                    color: 'var(--wb-rose)',
                  }}
                >
                  {submitError}
                </div>
              )}

              {/* Footer */}
              <div
                className="flex items-center justify-between border-t pt-3.5"
                style={{ borderColor: 'var(--wb-border)' }}
              >
                <span
                  className="text-[11px]"
                  style={{ color: 'var(--wb-text-muted)' }}
                >
                  将写入本地 SQLite WAL (`board_runs` + `#1 spec`) 并唤醒第一阶段角色
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onClose}
                    className="rounded-lg border px-3 py-1.5 text-[12px] font-medium"
                    style={{
                      borderColor: 'var(--wb-border)',
                      color: 'var(--wb-text-secondary)',
                    }}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    data-testid="new-run-submit"
                    disabled={submitting}
                    className="inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-[12px] font-semibold text-white transition-transform active:scale-[0.98] disabled:opacity-60"
                    style={{ backgroundColor: 'var(--wb-emerald)' }}
                  >
                    {submitting ? (
                      <Loader2 size={13} className="wb-animate-spin" />
                    ) : (
                      <Rocket size={13} />
                    )}
                    <span>{submitting ? '正在创建…' : '发起需求并打开看板'}</span>
                  </button>
                </div>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
