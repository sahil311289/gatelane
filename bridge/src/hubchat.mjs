// The same session `cline connect telegram` keeps: one act-mode hub session
// for the chat. A later message is sent into that session. The instruction is
// to do exactly what the user says.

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

export function actSessionConfig({
  cwd,
  workspaceRoot,
  provider = 'openrouter',
  model = '',
  apiKey = '',
  systemPrompt,
}) {
  const root = workspaceRoot || cwd;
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
      enableSpawnAgent: true,
      enableAgentTeams: true,
    },
    metadata: {
      source: 'gatelane',
      provider,
      model,
      enableTools: true,
      interactive: true,
    },
    runtimeOptions: {
      mode: 'act',
      systemPrompt,
      enableTools: true,
      enableSpawn: true,
      enableTeams: true,
      autoApproveTools: true,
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
  const pending = new Map();
  const listeners = new Set();
  let connected = null;

  function send(frame) {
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
      send({ kind: 'command', envelope });
    });
  }

  async function connect({ cwd, workspaceRoot } = {}) {
    if (socket?.readyState === 1 && connected) return connected;
    socket = new WebSocket(url, [`cline-hub-auth.${authToken}`]);
    socket.onmessage = onFrame;
    connected = new Promise((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('hub connection failed'));
    }).then(() => command('client.register', {
      clientId,
      clientType: 'gatelane',
      displayName: 'gatelane',
      transport: 'native',
      actorKind: 'client',
      capabilities: [],
      metadata: { pid: process.pid },
      workspaceContext: { workspaceRoot: workspaceRoot || cwd, cwd },
    }));
    try {
      await connected;
    } catch (error) {
      connected = null;
      try {
        socket.close();
      } catch {
        // already closed
      }
      throw error;
    }
    return connected;
  }

  return {
    command,
    connect,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listen(sessionId) {
      send({ kind: 'stream.subscribe', clientId, sessionId });
    },
    close() {
      try {
        socket?.close();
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
export async function runHubTurn({ client, sessionId, prompt, delivery, onText, onTool }) {
  let streamed = '';
  const stop = client.subscribe((envelope) => {
    if (envelope?.sessionId && envelope.sessionId !== sessionId) return;
    if (envelope?.event === 'assistant.delta') {
      const step = textDelta(envelope.payload, streamed);
      streamed = step.next;
      if (step.delta) onText?.(step.delta);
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
    const reply = await client.command('session.send_input', {
      prompt,
      mode: 'act',
      ...(delivery ? { delivery } : {}),
      attachments: { userImages: [], userFiles: [] },
    }, sessionId, { timeoutMs: null });
    const finalText = String(reply?.payload?.result?.text ?? '').trim();
    return finalText || streamed.trim();
  } finally {
    stop();
  }
}
