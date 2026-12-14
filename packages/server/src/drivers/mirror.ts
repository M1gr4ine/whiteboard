import { randomUUID } from 'node:crypto';
import { appendFile, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BoardEngine } from '@whiteboard/engine';
import type { BoardPost, RunDetail } from '@whiteboard/protocol';
import { removeAttachmentScope } from '../attachments.js';

export function renderBoardPost(post: BoardPost): string {
  return [
    `## #${post.seq} · @${post.authorRole} · ${post.kind}${post.statusTag ? ' [' + post.statusTag + ']' : ''}`,
    post.taskId ? 'taskId: ' + post.taskId : null,
    post.withdrawnRoleIds?.length ? '已撤销原派工，以下成员无需执行：' + post.withdrawnRoleIds.join('、') : null,
    post.mentions.join(' '),
    post.statusTag === 'changes-requested' && post.summary && post.summary !== post.body ? post.summary : null,
    post.body,
    ...(post.attachments.length ? ['Attachments:', ...post.attachments.map(item => {
      const location = item.relPath ?? item.path ?? item.url;
      const lines = item.lineRange ? ':' + item.lineRange.join('-') : '';
      const metadata = [location ? location + lines : null, item.mimeType,
        item.sizeBytes === undefined ? null : Math.ceil(item.sizeBytes / 1024) + ' KB'].filter(Boolean).join(', ');
      const content = item.kind === 'snippet' || item.kind === 'diff' ? item.content ?? item.preview : null;
      return `- [${item.kind}] ${item.label}${metadata ? ' (' + metadata + ')' : ''}${content ? '\n' + content : ''}`;
    })] : []),
  ].filter(Boolean).join('\n');
}

export interface MirrorSnapshot {
  file: string;
  content: string;
  livePosts: BoardPost[];
  detail: RunDetail;
}

async function statIfPresent(file: string) {
  try { return await lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

export async function removeBoardMirror(runId: string, workspaceCwd: string): Promise<void> {
  const directory = path.join(workspaceCwd, '.whiteboard');
  const stat = await statIfPresent(directory);
  if (!stat) return;
  if (!stat.isDirectory() || !/^[a-z0-9_-]+$/i.test(runId)) {
    throw new Error('Invalid board mirror path');
  }
  await rm(path.join(directory, 'run-' + runId + '.md'), { force: true });
  if (/^run_[a-f0-9]{12}$/.test(runId)) await removeAttachmentScope(workspaceCwd, runId);
}

export async function excludeBoardDirectory(cwd: string) {
  const git = path.join(cwd, '.git');
  const gitStat = await statIfPresent(git);
  if (!gitStat) return;
  let gitDir = git;
  if (gitStat.isFile()) {
    const match = /^gitdir: (.+)\r?\n?$/.exec(await readFile(git, 'utf8'));
    if (!match) throw new Error(`Invalid gitdir file: ${git}`);
    gitDir = path.resolve(cwd, match[1]);
    const commonDirFile = path.join(gitDir, 'commondir');
    if (await statIfPresent(commonDirFile)) {
      const commonDir = (await readFile(commonDirFile, 'utf8')).replace(/\r?\n$/, '');
      if (!commonDir) throw new Error(`Invalid commondir file: ${commonDirFile}`);
      gitDir = path.resolve(gitDir, commonDir);
    }
  } else if (!gitStat.isDirectory()) return;
  const info = path.join(gitDir, 'info');
  if (!(await statIfPresent(info))?.isDirectory()) return;
  const file = path.join(info, 'exclude');
  const stat = await statIfPresent(file);
  if (stat && !stat.isFile()) throw new Error(`Expected a regular file: ${file}`);
  const prior = stat ? await readFile(file, 'utf8') : '';
  if (!prior.split(/\r?\n/).includes('.whiteboard/')) {
    await appendFile(file, (prior && !prior.endsWith('\n') ? '\n' : '') + '.whiteboard/\n');
  }
  return true;
}

export class WorkspaceBoardMirror {
  private readonly unsubscribe: () => void;
  private readonly queues = new Map<string, Promise<MirrorSnapshot>>();
  private readonly scheduled = new Map<string, NodeJS.Immediate>();
  private readonly expirations = new Map<string, NodeJS.Timeout>();
  private readonly excluded = new Set<string>();
  private readonly written = new Map<string, { content: string; fingerprint: string }>();
  private cached?: { stamp: string; expires: number; snapshot: MirrorSnapshot };
  private closed = false;

  constructor(private readonly engine: BoardEngine, private readonly onError = (err: Error) => process.emitWarning(err)) {
    this.unsubscribe = engine.subscribe(event => {
      switch (event.type) {
        case 'RunCreated': this.schedule(event.run.runId); break;
        case 'RunUpdated': case 'PostCreated': case 'PostEdited': case 'PostRetracted': case 'PostSuperseded':
        case 'DecisionRequested': case 'DecisionResolved': case 'StageAdvanced':
          this.schedule(event.runId);
      }
    });
  }

  private schedule(runId: string) {
    if (this.scheduled.has(runId) || this.engine.store.isDemoRun(runId)) return;
    this.scheduled.set(runId, setImmediate(() => {
      this.scheduled.delete(runId);
      void this.syncRun(runId).catch(this.onError);
    }));
  }

  async syncRun(runId: string): Promise<MirrorSnapshot> {
    if (this.closed) throw new Error('Board mirror is closed');
    const scheduled = this.scheduled.get(runId);
    if (scheduled) {
      clearImmediate(scheduled);
      this.scheduled.delete(runId);
    }
    const run = this.engine.store.getRun(runId);
    if (!run) throw new Error(`Unknown run ${runId}`);
    const cwd = path.resolve(run.workspaceCwd);
    const write = () => this.writeSnapshot(runId, cwd);
    const prior = this.queues.get(cwd);
    const task = prior ? prior.then(write, write) : write();
    this.queues.set(cwd, task);
    try { return await task; }
    finally { if (this.queues.get(cwd) === task) this.queues.delete(cwd); }
  }

  private async writeSnapshot(runId: string, cwd: string): Promise<MirrorSnapshot> {
    const dir = path.join(cwd, '.whiteboard');
    try { await mkdir(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (!(await lstat(dir)).isDirectory()) throw new Error(`Expected a workspace directory: ${dir}`);
    if (!this.excluded.has(cwd) && await excludeBoardDirectory(cwd)) this.excluded.add(cwd);
    const file = path.join(dir, 'run-' + runId + '.md');
    const present = await statIfPresent(file);
    if (present && !present.isFile()) throw new Error('Expected a regular board mirror file');
    const fingerprint = (stat: Awaited<ReturnType<typeof lstat>>) =>
      [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
    const written = this.written.get(file);
    const intact = present && written?.fingerprint === fingerprint(present);
    const cached = this.cached;
    const current = this.engine.store.withReadTransaction(() => {
      const stamp = this.engine.store.readStamp().key;
      if (intact && cached?.snapshot.file === file && stamp === cached.stamp && this.engine.getNowMs() < cached.expires) {
        return { stamp, hit: cached.snapshot };
      }
      return { stamp, detail: this.engine.getRunDetail(runId)! };
    });
    if (current.hit) return current.hit;
    const detail = current.detail;
    const live = detail.posts.filter(p => !p.isDeadChain && p.supersededBySeq === null && (p.status === 'active' || p.status === 'edited'));
    const { run, preset, members } = detail;
    const isSwarm = preset.mode === 'swarm';
    const teamLine = members
      .map(m => {
        const st = m.sessionState === 'working' ? 'working' : m.materialization === 'standby' ? 'standby' : m.sessionState ?? 'idle';
        const note = m.currentActivity || (m.statusReason ? `异常: ${m.statusReason}` : '');
        return `@${m.roleId}(${st}${note ? `: ${note}` : ''})`;
      })
      .join(' · ');
    const swarmLines = isSwarm && run.swarmPlan
      ? [
          `## Swarm 当前任务组 · ${run.swarmPlan.goal}`,
          'expectedPlanSeq: ' + (run.swarmPlan.updatedBySeq ?? 0),
          ...(run.swarmPlan.changeReason ? ['变更依据：' + run.swarmPlan.changeReason] : []),
          ...run.swarmPlan.groups.map(g => '- ' + JSON.stringify(g)),
        ].join('\n')
      : null;
    const content = [
      `# ${run.title} (${runId})`,
      isSwarm
        ? `Mode: swarm · Coordinator: @${preset.coordinatorRoleId ?? members[0]?.roleId ?? 'tech-lead'} · epoch ${run.stageEpoch} · ${run.status}`
        : `Stage: ${run.currentStageId ?? '—'} · epoch ${run.stageEpoch} · ${run.status}`,
      teamLine ? `Team: ${teamLine}` : null,
      swarmLines,
      ...live.map(renderBoardPost),
      ...detail.activeDecisions.map(d => `## 活跃拍板卡 #${d.seq}\n${d.spec.question}\n${d.spec.whyAsking}\n${d.spec.options.map(o => '- ' + o.label + (o.description ? ' — ' + o.description : '')).join('\n')}`),
    ].filter(Boolean).join('\n\n') + '\n';
    if (!intact || written?.content !== content) {
      const tmp = path.join(dir, randomUUID() + '.tmp');
      try {
        await writeFile(tmp, content, { flag: 'wx' });
        for (let attempt = 0; ; attempt++) {
          try {
            await rename(tmp, file);
            break;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if ((code === 'EPERM' || code === 'EACCES') && attempt < 3) {
              await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
              continue;
            }
            // Never expose partial contents by truncating a locked mirror.
            throw err;
          }
        }
      } finally { await rm(tmp, { force: true }); }
      this.written.set(file, { content, fingerprint: fingerprint(await lstat(file)) });
    }
    clearTimeout(this.expirations.get(runId));
    this.expirations.delete(runId);
    let expires = Infinity;
    for (const post of live) if (post.expiresAtMs !== null) expires = Math.min(expires, post.expiresAtMs);
    if (!this.closed && Number.isFinite(expires)) {
      const delay = Math.min(2_147_483_647, Math.max(1, expires - this.engine.getNowMs()));
      this.expirations.set(runId, setTimeout(() => this.schedule(runId), delay).unref());
    }
    const snapshot = { file, content, livePosts: live, detail };
    this.cached = { stamp: current.stamp, expires, snapshot };
    return snapshot;
  }

  async removeRun(runId: string, workspaceCwd: string): Promise<void> {
    clearImmediate(this.scheduled.get(runId));
    this.scheduled.delete(runId);
    const pending = this.queues.get(path.resolve(workspaceCwd));
    if (pending) await Promise.allSettled([pending]);
    clearTimeout(this.expirations.get(runId));
    this.expirations.delete(runId);
    if (this.cached?.snapshot.detail.run.runId === runId) this.cached = undefined;
    await removeBoardMirror(runId, workspaceCwd);
    this.written.delete(path.resolve(workspaceCwd, '.whiteboard', 'run-' + runId + '.md'));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    for (const timer of this.scheduled.values()) clearImmediate(timer);
    for (const timer of this.expirations.values()) clearTimeout(timer);
    this.scheduled.clear();
    this.expirations.clear();
    await Promise.allSettled(this.queues.values());
  }
}
