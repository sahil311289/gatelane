// .env reading and writing. The file is the only state the bridge keeps, so it
// has to survive a wizard run that only changes one answer.

import { randomBytes } from 'node:crypto';
import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { maxBridges } from './rules.mjs';
import { engineLabel } from './local.mjs';
import { reasoningEffort } from './reasoning.mjs';
import { maskSecret } from './secrets.mjs';
import { voiceEnabled, voiceModelName } from './voice.mjs';
import { computerUseEnabled } from './computer-use-setup.mjs';

export const ENV_KEYS = [
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_CHAT_ID',
  'AGENT_REPO',
  'AGENT_REPOS',
  'AGENT_WORKSPACE',
  'AGENT_CLI',
  'HERMES_COMMAND',
  'CLINE_COMMAND',
  'QUEUE_REPO',
  'QUEUE_FILE',
  'QUEUE_PUSH',
  'GATE_COMMAND',
  'GATE_BY_REPO',
  'BRANCH_PREFIX',
  'GIT_REMOTE',
  'GIT_BASE_BRANCH',
  'OPENROUTER_API_KEY',
  'OPENROUTER_KEY_LIMIT',
  'OPENROUTER_MODEL',
  'OPENROUTER_CODING_MODEL',
  'OPENROUTER_SORT_MODEL',
  'AUTO_MODEL_SYNC',
  'MODEL_SYNC_TIME',
  'LOCAL_LLM_BASE_URL',
  'LOCAL_LLM_MODEL',
  'MODEL_ORDER',
  'REASONING_EFFORT',
  'TOKEN_SAVINGS',
  'AUTO_REFLECT',
  'AUTO_TUNE',
  'AUTO_TUNE_HOURS',
  'SESSION_MAX_TURNS',
  'SESSION_MAX_INPUT_TOKENS',
  'KEEP_GOING_NUDGES',
  'CHAT_ENABLE_SPAWN',
  'CHAT_ENABLE_TEAMS',
  'CHAT_MAX_OUTPUT_TOKENS',
  'CLI_MAX_OUTPUT_TOKENS',
  'CHAT_COMPACTION_STRATEGY',
  'CLINE_COMPACTION',
  'RESUME_COOLDOWN_MINUTES',
  'VOICE_TRANSCRIBE',
  'VOICE_MODEL',
  'VOICE_LANGUAGE',
  'VOICE_MODEL_MANIFEST',
  'VOICE_MODEL_PATH',
  'VOICE_REPLY',
  'VOICE_REPLY_VOICE',
  'VOICE_REPLY_RATE',
  'VOICE_TTS_COMMAND',
  'COMPUTER_USE',
  'TASK_TIMEOUT_MINUTES',
  'CHAT_TIMEOUT_MINUTES',
  'HEARTBEAT_MINUTES',
  'SORT_TIME',
  'MAX_CONCURRENT_TASKS',
  'MAX_BRIDGES',
  'AUTO_START_NEXT',
  'AUTO_UPDATE_MINUTES',
  'AUTO_SHIP',
  'MERGE_REQUIRES_APPROVAL',
  'REQUIRE_GATE',
  'CONVENTIONAL_COMMITS',
  'PR_MODE',
  'PR_STATUS_CHECK',
  'MAX_TASKS_PER_DAY',
  'MAX_RUN_MINUTES_PER_DAY',
  'DAILY_SOFT_USD',
  'DAILY_HARD_USD',
  'TASK_SOURCE',
  'GITHUB_TOKEN',
  'GITHUB_REPO',
  'GITHUB_LABEL_APPROVED',
  'GITHUB_LABEL_IN_PROGRESS',
  'GITHUB_LABEL_DONE',
  'GITHUB_PROJECT_NUMBER',
  'GITHUB_PROJECT_STATUS_FIELD',
  'GITHUB_PROJECT_IN_PROGRESS',
  'GITHUB_PROJECT_DONE',
  'JIRA_BASE_URL',
  'JIRA_EMAIL',
  'JIRA_API_TOKEN',
  'JIRA_JQL',
  'JIRA_JQL_BACKLOG',
  'JIRA_PROJECT_KEY',
  'JIRA_STATUS_APPROVED',
  'JIRA_STATUS_IN_PROGRESS',
  'JIRA_STATUS_DONE',
  'NOTIFY_GATES',
  'NOTIFY_DIFF',
  'EVIDENCE_DIR',
  'LOG_LEVEL',
];

// Plain KEY=value, one per line. Quotes are optional and stripped, # comments
// and blank lines are ignored, and anything the wizard does not know about is
// kept so hand-written notes survive.
export function parseEnv(text) {
  const values = {};
  const order = [];
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    // A deleted setting used to be written back as the word "undefined".
    if (value === 'undefined') continue;
    values[key] = value;
    if (!order.includes(key)) order.push(key);
  }
  return { values, order };
}

export function serializeEnv(values, order = ENV_KEYS, extraKeys = []) {
  const keys = [...ENV_KEYS.filter((k) => k in values), ...extraKeys.filter((k) => k in values)];
  const lines = [
    '# Written by `make wizard`. Safe to edit by hand; keep this file private.',
    '# The bridge reads it at start. Re-run the wizard to change anything.',
    '',
  ];
  let lastGroup = '';
  for (const key of keys) {
    const group = groupOf(key);
    if (group !== lastGroup) {
      lines.push(`# ${group}`);
      lastGroup = group;
    }
    lines.push(`${key}=${values[key] ?? ''}`);
  }
  const unknown = order.filter((k) => !keys.includes(k) && values[k] != null);
  if (unknown.length) {
    lines.push('', '# Kept from your previous file');
    for (const key of unknown) lines.push(`${key}=${values[key]}`);
  }
  lines.push('');
  return lines.join('\n');
}

const RAW_RULES = [
  'MAX_CONCURRENT_TASKS',
  'AUTO_START_NEXT',
  'AUTO_UPDATE_MINUTES',
  'AUTO_SHIP',
  'MERGE_REQUIRES_APPROVAL',
  'REQUIRE_GATE',
  'CONVENTIONAL_COMMITS',
  'PR_MODE',
  'PR_STATUS_CHECK',
  'MAX_TASKS_PER_DAY',
  'MAX_RUN_MINUTES_PER_DAY',
  'DAILY_SOFT_USD',
  'DAILY_HARD_USD',
  'BRANCH_PREFIX',
];

function groupOf(key) {
  if (key.startsWith('TELEGRAM_')) return 'Telegram';
  if (['AGENT_REPO', 'AGENT_REPOS', 'AGENT_WORKSPACE', 'AGENT_CLI', 'HERMES_COMMAND', 'CLINE_COMMAND', 'QUEUE_REPO', 'QUEUE_FILE', 'QUEUE_PUSH', 'GATE_COMMAND', 'GATE_BY_REPO', 'BRANCH_PREFIX', 'GIT_REMOTE', 'GIT_BASE_BRANCH'].includes(key)) {
    return 'The repo the agent works in';
  }
  if (key.startsWith('OPENROUTER_') || key.startsWith('LOCAL_LLM_') || key === 'MODEL_ORDER' || key === 'REASONING_EFFORT' || key === 'AUTO_MODEL_SYNC' || key === 'MODEL_SYNC_TIME') return 'Models';
  if (key === 'TASK_SOURCE' || key.startsWith('GITHUB_') || key.startsWith('JIRA_')) return 'Tasks come from';
  if (RAW_RULES.includes(key)) return 'Rules';
  if (key.startsWith('VOICE_')) return 'Voice notes';
  if (key.startsWith('COMPUTER_')) return 'Computer use';
  return 'Behaviour';
}

export async function readEnvFile(path) {
  if (!existsSync(path)) return { values: {}, order: [] };
  const text = await readFile(path, 'utf8');
  return parseEnv(text);
}

// Write through a temp file and rename, so a crash never leaves half a .env.
// 0600: the token inside is enough to drive the bot.
export async function writeEnvFile(path, values, order) {
  // A unique temp name lets two bridges on the same machine write the same
  // shared .env (during the daily model sync) without colliding.
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, serializeEnv(values, order), { mode: 0o600 });
  await rename(tmp, path);
  await chmod(path, 0o600);
}

function repoSummary(values) {
  const listed = String(values.AGENT_REPOS ?? '')
    .split('|')
    .map((path) => path.trim())
    .filter(Boolean);
  if (listed.length > 1) return listed.map((path) => path.split('/').filter(Boolean).pop()).join(', ');
  return values.AGENT_REPO || '(not set)';
}

// The two money limits, as the summary shows them.
function dailySpendSummary(values) {
  const soft = Number(String(values.DAILY_SOFT_USD ?? '').trim()) || 0;
  const hard = Number(String(values.DAILY_HARD_USD ?? '').trim()) || 0;
  if (!soft && !hard) return 'no limit';
  return `slow down at $${soft.toFixed(2)} · stop at $${hard.toFixed(2)}`;
}

// The model name, and which engine answers it, so a summary names what is
// actually doing the thinking.
function localModelSummary(values) {
  const model = values.LOCAL_LLM_MODEL || '(not set)';
  const engine = engineLabel(values.LOCAL_LLM_BASE_URL);
  return engine ? `${model} on ${engine}` : model;
}

function autoModelSyncSummary(values) {
  const raw = String(values.AUTO_MODEL_SYNC ?? '').trim().toLowerCase();
  if (['off', 'false', '0', 'no'].includes(raw)) return 'off';
  const rawTime = String(values.MODEL_SYNC_TIME ?? '').trim();
  const time = /^([01]?\d|2[0-3]):[0-5]\d$/.test(rawTime) ? rawTime.padStart(5, '0') : '03:00';
  return `daily at ${time} from OpenRouter rankings`;
}

export function envSummary(values) {
  const mask = (v) => maskSecret(v) || '(not set)';
  const rows = [
    ['Bot token', mask(values.TELEGRAM_BOT_TOKEN)],
    ['OpenRouter key', mask(values.OPENROUTER_API_KEY)],
    ['Chat id', values.TELEGRAM_CHAT_ID || '(not set)'],
    ['Repo', repoSummary(values)],
    ['Queue repo', values.QUEUE_REPO || '(same as the work repo)'],
    ['Queue file', values.QUEUE_FILE || 'README.md'],
    ['Queue commits', values.QUEUE_REPO ? (values.QUEUE_PUSH === 'false' ? 'on this machine' : 'pushed to origin') : '(with the work repo)'],
    ['Gate command', values.GATE_COMMAND || '(not set)'],
    ['Agent CLI', String(values.AGENT_CLI ?? '').trim().toLowerCase() === 'cline' ? 'cline' : 'hermes'],
    ['Model order', values.MODEL_ORDER || 'openrouter'],
    ['Reasoning effort', reasoningEffort(values)],
    ['Coding model', values.OPENROUTER_CODING_MODEL || '(not set)'],
    ['Model sync', autoModelSyncSummary(values)],
    ['Key budget', values.OPENROUTER_API_KEY || values.OPENROUTER_KEY_LIMIT ? (values.OPENROUTER_KEY_LIMIT ? `$${values.OPENROUTER_KEY_LIMIT}` : 'no limit') : '(no OpenRouter key)'],
    ['Sorting model', values.OPENROUTER_SORT_MODEL || values.OPENROUTER_CODING_MODEL || '(not set)'],
    ['Sort', 'when you send sort now'],
    ['Tasks from', values.TASK_SOURCE || 'file'],
    ['Tasks at a time', values.MAX_CONCURRENT_TASKS || '1'],
    ['Bridges here', `${maxBridges(values)} on this machine`],
    ['Auto updates', 'off'],
    ['Merging', values.PR_MODE === 'true' ? 'pull request' : 'local merge'],
    ['Daily cap', `${values.MAX_TASKS_PER_DAY || 0} tasks / ${values.MAX_RUN_MINUTES_PER_DAY || 0} min`],
    ['Daily spend', dailySpendSummary(values)],
    ['Local model', localModelSummary(values)],
    ['Task timeout', Number(values.TASK_TIMEOUT_MINUTES) > 0 ? `${values.TASK_TIMEOUT_MINUTES} min` : 'no limit (until done)'],
    ['Chat timeout', Number(values.CHAT_TIMEOUT_MINUTES) > 0 ? `${values.CHAT_TIMEOUT_MINUTES} min` : 'no limit (until done)'],
    ['Status updates', (() => {
      const raw = String(values.HEARTBEAT_MINUTES ?? '').trim().toLowerCase();
      if (!raw) return 'every 5 min while working';
      const minutes = Number(raw);
      if (!Number.isFinite(minutes)) return 'every 5 min while working';
      return minutes > 0 ? `every ${minutes} min while working` : 'off';
    })()],
    ['Session turns', `${values.SESSION_MAX_TURNS || '25'} before a fresh session`],
    ['Context cap', `${values.SESSION_MAX_INPUT_TOKENS || '100000'} input tokens before a fresh session`],
    ['Chat output cap', `${values.CHAT_MAX_OUTPUT_TOKENS || '16000'} tokens per model call`],
    ['CLI output cap', `${values.CLI_MAX_OUTPUT_TOKENS || values.CHAT_MAX_OUTPUT_TOKENS || '16000'} tokens per CLI model call`],
    ['Voice notes', voiceEnabled(values) ? `local whisper.cpp · ${voiceModelName(values)}` : 'off'],
    ['Computer use', computerUseEnabled(values) ? 'CUADriver (local mouse, keyboard, screen)' : 'off'],
    ['Chat compaction', values.CHAT_COMPACTION_STRATEGY || 'basic'],
    ['Token savings', ['off', 'false', '0', 'no'].includes(String(values.TOKEN_SAVINGS ?? '').trim().toLowerCase()) ? 'off' : 'on'],
    ['CLI compaction', values.CLINE_COMPACTION || 'basic'],
    ['Keep-going nudges', (() => {
      const raw = String(values.KEEP_GOING_NUDGES ?? '').trim().toLowerCase();
      if (!raw || ['unlimited', 'inf', 'infinity'].includes(raw)) return 'until done';
      return raw === '0' ? 'off' : `${raw} on a cloud model`;
    })()],
    ['Resume cooldown', `${values.RESUME_COOLDOWN_MINUTES || '180'} min for the same unfinished work`],
    ['Evidence dir', `${values.EVIDENCE_DIR || '.evidence'} in the queue repo`],
  ];
  // The task-source tokens only appear when that source is in use.
  if (values.TASK_SOURCE === 'github') rows.push(['GitHub token', mask(values.GITHUB_TOKEN)]);
  if (values.TASK_SOURCE === 'jira') rows.push(['Jira token', mask(values.JIRA_API_TOKEN)]);
  return rows;
}
