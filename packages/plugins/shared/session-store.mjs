import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { appDataDir, dbPath, pathKey, readJson, writeJson } from './bridge-client.mjs';

function recordPath(...parts) {
  const key = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return path.join(appDataDir(), 'plugin-sessions', key + '.json');
}

export const loadSession = (host, sessionId) => readJson(recordPath(host, sessionId));

// Separate files: a concurrent lifecycle hook cannot undo an explicit attach.
function bindingPath({ host, sessionId, workspaceCwd }) {
  return recordPath(host, sessionId, pathKey(workspaceCwd), pathKey(dbPath()));
}
export const loadBinding = session => readJson(bindingPath(session));
export const saveBinding = (session, runId) => writeJson(bindingPath(session), { runId });

async function transcriptModel(host, file, sessionId, turnId, reported) {
  let fd;
  try { fd = await open(file); }
  catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
  try {
    const size = (await fd.stat()).size;
    const headSize = 16 * 1024, tailSize = 64 * 1024;
    const read = async (position, length) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await fd.read(buffer, 0, length, position);
      return buffer.toString('utf8', 0, bytesRead);
    };
    let lines;
    if (size <= headSize + tailSize) {
      lines = (await read(0, size)).split('\n');
    } else {
      const head = (await read(0, headSize)).split('\n');
      head.pop();
      if (host === 'codex' && !head.length) {
        // The first identity record can include large base instructions. Read that record, not the history.
        for await (const header of fd.readLines({ start: 0, autoClose: false })) {
          head.push(header);
          break;
        }
      }
      const tail = (await read(size - tailSize, tailSize)).split('\n').slice(1);
      lines = head.concat(tail);
    }
    let model;
    for (const line of lines) {
      if (!line.includes('"session_meta"') && !line.includes('"turn_context"') && !line.includes('"PLANNER_RESPONSE"')) {
        if (reported) break;
        continue;
      }
      let row;
      try { row = JSON.parse(line); } catch (err) {
        if (err instanceof SyntaxError) continue; // Hook may race the current append.
        throw err;
      }
      if (host === 'codex') {
        const p = row.payload;
        if (row.type === 'session_meta' && (p.id !== sessionId || p.parent_thread_id ||
            p.source?.subagent || p.source?.sub_agent || p.source === 'subagent')) return { subagent: true };
        if (reported) break;
        if (row.type === 'turn_context' && (!turnId || p.turn_id === turnId) && p.model) model = p.model;
      } else if (row.type === 'PLANNER_RESPONSE' && row.model) {
        model = row.model;
      }
    }
    return { model };
  } finally { await fd.close(); }
}

export async function recordHook(host, payload) {
  const codex = host === 'codex';
  const sessionId = codex ? payload.session_id : payload.conversationId;
  const cwd = codex ? payload.cwd : payload.workspacePaths?.[0] || payload.cwd;
  if (!sessionId || !cwd || !path.isAbsolute(cwd)) return null;
  if (codex && (payload.agent_id || payload.agent_type || payload.parent_thread_id ||
      (payload.thread_id && payload.thread_id !== sessionId))) return null;
  const transcriptPath = (codex ? payload.transcript_path : payload.transcriptPath) || null;
  const rawModel = codex ? payload.model : payload.modelName;
  const auto = !codex && rawModel === 'auto';
  const reported = auto ? null : rawModel;
  const fallback = transcriptPath && (codex || auto)
    ? await transcriptModel(host, transcriptPath, sessionId, payload.turn_id, reported) : {};
  if (fallback.subagent) return null;
  const session = {
    host, sessionId, workspaceCwd: path.resolve(cwd), transcriptPath,
    model: reported || fallback.model || null,
    modelSource: reported ? 'host_hook' : fallback.model ? 'host_transcript' : auto ? 'host_auto' : 'host_unreported',
    updatedAtMs: Date.now(),
  };
  await writeJson(recordPath(host, sessionId), session);
  return session;
}
