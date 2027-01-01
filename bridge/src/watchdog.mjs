// Bridge health guardrails. A Hermes chat session wedged behind a lost turn, a
// dead bridge process, or a Telegram flood wait that never cleared used to go
// unnoticed until someone asked why the bot was silent. These checks read the
// files the bridge already writes and report only what needs attention.

export const HEAL_LINE = /lost turn; starting a fresh one/;
export const REFUSAL_LINE = /Your message was not sent|hermes sessions discard/;
export const STUCK_REPLY = /^Stopped(?: after \d+ min)? before answering\./i;
const FLOOD_LINE = /retry after (\d+)/i;
const ISO_AT_START = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s/;

// Timestamped log rows, the way the bridge writes them.
export function logEntries(logText = '') {
  const rows = [];
  for (const line of String(logText ?? '').split('\n')) {
    const match = ISO_AT_START.exec(line);
    if (!match) continue;
    const at = Date.parse(match[1]);
    if (!Number.isFinite(at)) continue;
    rows.push({ at, line });
  }
  return rows;
}

export function clockOf(ms) {
  return new Date(ms).toLocaleString('en-US', { hour: 'numeric', minute: '2-digit' });
}

// `since` is the previous check time, so a log event is reported once, and
// `lastStuck` / `lastFlood` are the fingerprints of what was already reported.
export function inspectBridge({
  stateText = '',
  logText = '',
  hasPid = false,
  pid = 0,
  running = true,
  now = Date.now(),
  since = 0,
  lastStuck = '',
  lastFlood = '',
  firstRun = false,
} = {}) {
  const issues = [];
  const add = (code, text) => issues.push({ code, text });

  let state = null;
  if (String(stateText ?? '').trim()) {
    try {
      state = JSON.parse(stateText);
    } catch {
      add(
        'state-corrupt',
        'state.json is not valid JSON; queue and chat progress cannot be saved until it is repaired (restore the last good copy from .gatelane/ or git)',
      );
    }
  }

  if (hasPid && !running) {
    add('dead-bridge', `bridge process (pid ${pid || '?'}) is not running; it will not answer or flush queued replies`);
  }

  const entries = logEntries(logText);
  const window = entries.filter((row) => row.at >= since && row.at <= now);
  const heals = window.filter((row) => HEAL_LINE.test(row.line) || REFUSAL_LINE.test(row.line)).length;
  if (heals > 0) {
    add(
      'stuck-session-healed',
      `a stuck Hermes chat session was auto-reset ${heals === 1 ? 'once' : `${heals} times`} since the last check — the message was resent on a fresh session`,
    );
  }

  // The most recent Telegram flood deadline in the log, if any.
  let floodUntil = 0;
  let floodSeenAt = 0;
  for (const row of entries) {
    const match = FLOOD_LINE.exec(row.line);
    if (!match) continue;
    const secs = Number(match[1]);
    if (!Number.isFinite(secs) || secs <= 0) continue;
    const deadline = row.at + secs * 1000;
    if (deadline > floodUntil) {
      floodUntil = deadline;
      floodSeenAt = row.at;
    }
  }
  const floodKey = floodUntil > now ? `${floodSeenAt}:${floodUntil}` : '';
  if (floodKey && floodKey !== lastFlood) {
    const mins = Math.max(1, Math.ceil((floodUntil - now) / 1000 / 60));
    add(
      'flood-wait',
      `Telegram flood wait until ${clockOf(floodUntil)} (~${mins} min); replies stay queued and send automatically when it passes`,
    );
  }

  const outbox = Array.isArray(state?.outbox) ? state.outbox : [];
  if (outbox.length > 0 && floodUntil <= now) {
    if (floodUntil > 0 && now > floodUntil + 120_000) {
      add(
        'outbox-stuck',
        `${outbox.length} queued replies were still not sent after the Telegram flood wait ended at ${clockOf(floodUntil)}; the send loop may be stuck`,
      );
    } else if (floodUntil === 0) {
      const oldest = Math.min(...outbox.map((item) => Number(item?.at) || now));
      if (now - oldest > 15 * 60 * 1000) {
        add(
          'outbox-stuck',
          `${outbox.length} queued replies have waited ${Math.round((now - oldest) / 60_000)} min with no send attempt; the send loop may be stuck`,
        );
      }
    }
  }

  const chat = Array.isArray(state?.chat) ? state.chat : [];
  const lastAssistant = [...chat].reverse().find((turn) => turn && turn.role === 'assistant');
  let stuck = '';
  if (lastAssistant && STUCK_REPLY.test(String(lastAssistant.text ?? '').trim())) {
    stuck = String(lastAssistant.text);
    if (!firstRun && stuck !== lastStuck) {
      add(
        'stuck-reply',
        'the last chat answer was "Stopped before answering." — that message is kept for /retry and the next attempt starts a fresh session',
      );
    }
  }

  return { issues, stuck, floodKey };
}
