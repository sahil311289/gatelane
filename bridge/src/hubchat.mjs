// The same session `cline connect telegram` keeps: one act-mode hub session
// for the chat. A later message is sent into that session. The instruction is
// to do exactly what the user says. A dropped socket fails the in-flight turn
// so the chat can open the hub again and continue.

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function hubLockPath(home = homedir()) {
  return join(home, '.cline', 'data', 'locks', 'hub', 'production.json');
}

export async function readHubLock(path = hubLockPath(), { read = readFile } = {}) {
  try {
    const parsed = JSON.parse(await read(path, 'utf8'));
    const url = String(parsed.url ?? '').trim();
    const authToken = String(parsed.authToken ?? '').trim();
    if (!url || !authToken) return null;
    return { url, authToken };
  } catch {
    return null;
  }
}

// Same backoff Telegram uses: 1s, 2s, 4s, … capped at a minute.
export function hubRetryDelayMs(failures) {
  const n = Math.max(1, Number(failures) || 1);
  return Math.min(60_000, 1000 * 2 ** Math.min(n - 1, 6));
}

// Cline (Bun) got a successful HTTP response from the model and then lost the
// body. The hub socket is still up. The same prompt can be sent again.
export function modelFetchReset(value) {
  const msg = String(value?.message ?? value ?? '').trim();
  if (!msg || msg.length > 500) return false;
  // Cline writes the whole error out as the reply, so it starts the message.
  // Anchoring it keeps an answer that merely quotes this text from being thrown
  // away and paid for again.
  return (
    /^failed to process successful response\b/i.test(msg) ||
    /^(typeerror:\s*)?the socket connection was closed unexpectedly\b/i.test(msg)
  );
}

// A dead socket, a timed-out command, or a reset. Not "session not found":
// that is a live hub with a closed session, and the next message opens a new one.
// A model body that was cut off is not a dead hub either.
export function hubDropped(error) {
  const msg = String(error?.message ?? error ?? '');
  if (!msg || /session not found/i.test(msg) || modelFetchReset(msg)) return false;
  return /hub connection (failed|closed)|hub \S+ timed out|not connected|CLOSING|CLOSED|ECONNRESET|EPIPE|socket hang up|websocket/i.test(msg);
}

export function actSessionConfig({
  cwd,
  workspaceRoot,
  provider = 'openrouter',
  model = '',
  apiKey = '',
  systemPrompt,
  reasoningEffort = 'high',
  enableSpawn = false,
  enableTeams = false,
  maxTokensPerTurn = 0,
  compactionMode = 'basic',
  preserveRecentTokens = 8000,
}) {
  const root = workspaceRoot || cwd;
  const effort = String(reasoningEffort ?? '').trim().toLowerCase();
  const thinking = Boolean(effort) && effort !== 'none';
  const mode = String(compactionMode ?? 'basic').trim().toLowerCase();
  // Deterministic compaction costs no extra model call. Agentic compaction asks a
  // model to summarise and is only used when explicitly requested.
  const compaction = mode === 'off' || mode === 'none' || mode === 'false'
    ? { enabled: false }
    : mode === 'agentic'
      ? { enabled: true, strategy: 'agentic', preserveRecentTokens: Math.max(1000, Number(preserveRecentTokens) || 8000) }
      : { enabled: true, strategy: 'basic', preserveRecentTokens: Math.max(1000, Number(preserveRecentTokens) || 8000) };
  const maxOut = Number(maxTokensPerTurn);
  return {
    workspaceRoot: root,
    cwd,
    sessionConfig: {
      providerId: provider,
      modelId: model,
      ...(apiKey ? { apiKey } : {}),
      cwd,
      workspaceRoot: root,
      systemPrompt,
      mode: 'act',
      rules: '',
      enableTools: true,
      enableSpawnAgent: Boolean(enableSpawn),
      enableAgentTeams: Boolean(enableTeams),
      compaction,
      ...(Number.isFinite(maxOut) && maxOut > 0 ? { maxTokensPerTurn: Math.round(maxOut) } : {}),
      ...(effort ? { reasoningEffort: effort, thinking } : {}),
    },
    metadata: {
      source: 'gatelane',
      provider,
      model,
      ...(effort ? { reasoningEffort: effort } : {}),
      enableTools: true,
      interactive: true,
    },
    runtimeOptions: {
      mode: 'act',
      systemPrompt,
      enableTools: true,
      enableSpawn: Boolean(enableSpawn),
      enableTeams: Boolean(enableTeams),
      autoApproveTools: true,
      ...(effort ? { reasoningEffort: effort, thinking } : {}),
    },
    modelSelection: {
      provider,
      model,
      ...(apiKey ? { apiKey } : {}),
    },
  };
}

export function createHubClient({
  url,
  authToken,
  WebSocket = globalThis.WebSocket,
  clientId = `gatelane-${randomBytes(4).toString('hex')}`,
} = {}) {
  if (typeof WebSocket !== 'function') {
    throw new Error('this Node has no WebSocket, so the hub session cannot open');
  }
  let socket;
  let workspace = {};
  let opening = null;
  const pending = new Map();
  const listeners = new Set();

  function isOpen() {
    return socket?.readyState === 1;
  }

  function failPending(message) {
    const reply = { ok: false, error: { message } };
    const waiting = [...pending.values()];
    pending.clear();
    for (const done of waiting) done(reply);
  }

  function send(frame) {
    if (!isOpen()) throw new Error('hub connection closed');
    socket.send(JSON.stringify(frame));
  }

  function onFrame(raw) {
    let frame;
    try {
      frame = JSON.parse(String(raw?.data ?? raw ?? ''));
    } catch {
      return;
    }
    if (frame?.kind === 'reply') {
      const requestId = frame.envelope?.requestId;
      const done = requestId ? pending.get(requestId) : null;
      if (done) {
        pending.delete(requestId);
        done(frame.envelope);
      }
      return;
    }
    if (frame?.kind === 'event' && frame.envelope) {
      for (const listener of listeners) listener(frame.envelope);
    }
  }

  function command(name, payload, sessionId, { timeoutMs = 30_000 } = {}) {
    const requestId = `hubreq_${randomBytes(6).toString('hex')}`;
    const envelope = {
      version: 'v1',
      command: name,
      requestId,
      clientId,
      ...(sessionId ? { sessionId } : {}),
      ...(timeoutMs != null ? { timeoutMs } : {}),
      ...(payload !== undefined ? { payload } : {}),
    };
    return new Promise((resolve, reject) => {
      if (!isOpen()) {
        reject(new Error('hub connection closed'));
        return;
      }
      const timer = timeoutMs == null
        ? null
        : setTimeout(() => {
          pending.delete(requestId);
          reject(new Error(`hub ${name} timed out`));
        }, timeoutMs);
      pending.set(requestId, (reply) => {
        if (timer) clearTimeout(timer);
        if (!reply?.ok) reject(new Error(reply?.error?.message || `hub ${name} failed`));
        else resolve(reply);
      });
      try {
        send({ kind: 'command', envelope });
      } catch (error) {
        pending.delete(requestId);
        if (timer) clearTimeout(timer);
        reject(error instanceof Error ? error : new Error('hub connection closed'));
      }
    });
  }

  function openSocket() {
    const ws = new WebSocket(url, [`cline-hub-auth.${authToken}`]);
    socket = ws;
    return new Promise((resolve, reject) => {
      let settled = false;
      ws.onmessage = onFrame;
      ws.onopen = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const failOpen = () => {
        if (settled) return;
        settled = true;
        reject(new Error('hub connection failed'));
      };
      ws.onerror = failOpen;
      ws.onclose = () => {
        if (socket !== ws) return;
        failPending('hub connection closed');
        if (!settled) failOpen();
      };
    });
  }

  async function openAndRegister() {
    try {
      await openSocket();
      if (!isOpen()) throw new Error('hub connection failed');
      await command('client.register', {
        clientId,
        clientType: 'gatelane',
        displayName: 'gatelane',
        transport: 'native',
        actorKind: 'client',
        capabilities: [],
        metadata: { pid: process.pid },
        workspaceContext: { workspaceRoot: workspace.workspaceRoot || workspace.cwd, cwd: workspace.cwd },
      });
    } catch (error) {
      const ws = socket;
      socket = null;
      try {
        ws?.close();
      } catch {
        // already closed
      }
      throw error;
    }
  }

  async function connect({ cwd, workspaceRoot } = {}) {
    if (cwd || workspaceRoot) {
      workspace = { cwd, workspaceRoot: workspaceRoot || cwd };
    }
    if (isOpen()) return;
    if (!opening) {
      opening = openAndRegister().finally(() => {
        opening = null;
      });
    }
    return opening;
  }

  return {
    command,
    connect,
    isOpen,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listen(sessionId) {
      send({ kind: 'stream.subscribe', clientId, sessionId });
    },
    close() {
      failPending('hub connection closed');
      const ws = socket;
      socket = null;
      opening = null;
      try {
        ws?.close();
      } catch {
        // already closed
      }
    },
  };
}

export async function connectHub({ url, authToken, WebSocket, cwd, workspaceRoot }) {
  const client = createHubClient({ url, authToken, WebSocket });
  await client.connect({ cwd, workspaceRoot });
  return client;
}

function textDelta(payload, streamed) {
  const accumulated = typeof payload?.accumulated === 'string' ? payload.accumulated : null;
  if (accumulated != null) {
    if (accumulated.startsWith(streamed)) {
      return { next: accumulated, delta: accumulated.slice(streamed.length) };
    }
    if (streamed.startsWith(accumulated)) return { next: streamed, delta: '' };
  }
  const text = typeof payload?.text === 'string' ? payload.text : '';
  return { next: `${streamed}${text}`, delta: text };
}

// One turn on the session. `delivery: "steer"` is how a message joins a turn
// that is already running. Text deltas are handed to `onText` as they arrive.
// `timeoutMs` caps one turn (CHAT_TIMEOUT_MINUTES): when it fires, the run is
// aborted on the hub and the caller gets a CHAT_TIMEOUT error instead of waiting
// forever. `onUsage` receives the accumulated usage snapshot when the hub sends it.
// `shouldRotate(payload)` can abort a turn whose context crosses the session cap;
// the caller gets a CONTEXT_ROTATE error and continues in a fresh session.
export async function runHubTurn({
  client,
  sessionId,
  prompt,
  delivery,
  onText,
  onTool,
  onUsage,
  onReasoning,
  attachments,
  timeoutMs = 0,
  shouldRotate,
}) {
  let streamed = '';
  let timer = null;
  let rotating = false;
  let settleControl;
  const control = new Promise((_, reject) => {
    settleControl = reject;
  });
  const controlError = (code, message) => {
    const error = new Error(message);
    error.code = code;
    return error;
  };
  const abortRun = () => {
    void client.command('run.abort', { sessionId }, sessionId, { timeoutMs: 5_000 }).catch(() => {});
  };
  const stop = client.subscribe((envelope) => {
    if (envelope?.sessionId && envelope.sessionId !== sessionId) return;
    if (envelope?.event === 'assistant.delta') {
      const step = textDelta(envelope.payload, streamed);
      streamed = step.next;
      if (step.delta) onText?.(step.delta);
      return;
    }
    if (envelope?.event === 'reasoning.delta') {
      onReasoning?.(envelope.payload ?? {});
      return;
    }
    if (envelope?.event === 'usage.updated') {
      const payload = envelope.payload ?? {};
      onUsage?.(payload);
      if (!rotating && shouldRotate?.(payload) === true) {
        rotating = true;
        abortRun();
        settleControl(controlError('CONTEXT_ROTATE', 'context limit reached mid-turn'));
      }
      return;
    }
    if (envelope?.event === 'tool.started') onTool?.(envelope.payload?.toolName);
    if (envelope?.event === 'approval.requested' && envelope.payload?.approvalId) {
      client.command('approval.respond', {
        approvalId: envelope.payload.approvalId,
        approved: true,
      }, sessionId, { timeoutMs: 10_000 }).catch(() => {});
    }
  });
  client.listen(sessionId);
  try {
    const sending = client.command('session.send_input', {
      prompt,
      mode: 'act',
      ...(delivery ? { delivery } : {}),
      ...(attachments?.userImages?.length || attachments?.userFiles?.length
        ? { attachments }
        : { attachments: { userImages: [], userFiles: [] } }),
    }, sessionId, { timeoutMs: null });
    sending.catch(() => {});
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
        abortRun();
        settleControl(controlError('CHAT_TIMEOUT', `chat turn stopped after ${minutes} min`));
      }, timeoutMs);
    }
    const reply = await Promise.race([sending, control]);
    const finalText = String(reply?.payload?.result?.text ?? '').trim();
    const text = finalText || streamed.trim();
    if (modelFetchReset(text)) throw new Error(text);
    return text;
  } finally {
    if (timer) clearTimeout(timer);
    stop();
  }
}
