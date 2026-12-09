// Commands the bot answers. Everything else is passed to the agent as a one-off
// instruction, so the chat is useful before you have any queue at all.

import { formatTask } from './queue.mjs';

const APPROVE = /^approve\s+(.+)$/i;
const ADD_APPROVE = /^add\+approve\s+([\s\S]+)$/i;
const ADD = /^add\s+([\s\S]+)$/i;
const START = /^start(?:\s+(.+))?$/i;
const REWORK = /^rework\s+([\s\S]+)$/i;
const SHIP = /^(ship it|ship|merge it|done it)$/i;

// Shown in the Telegram menu (the "/" button). Names have to be a single
// lowercase word; the description is what the user reads before tapping.
export const BOT_COMMANDS = [
  { command: 'help', description: 'List the commands' },
  { command: 'approved_short', description: 'Approved tasks, one line each' },
  { command: 'approved_long', description: 'Approved tasks with the full description' },
  { command: 'status', description: 'Queue counts, the running task, and the last gate' },
  { command: 'stop', description: 'Stop the task that is running' },
  { command: 'files', description: 'List the files the last task changed' },
  { command: 'diff', description: 'Send the last task diff' },
  { command: 'rules', description: 'Show how the workflow is set' },
  { command: 'logs', description: 'Send the tail of the newest run log' },
  { command: 'sort', description: 'Re-sort the approved queue' },
  { command: 'ship', description: 'Merge the finished branch and mark the task done' },
  { command: 'approve', description: 'Approve backlog items, for example /approve 1,4' },
  { command: 'add', description: 'Add a backlog task. add+approve also approves it' },
  { command: 'rework', description: 'Run the current task again: /rework your note' },
];

const SLASH_NAMES = new Set([
  ...BOT_COMMANDS.map((command) => command.command),
  'config',
  'settings',
  'approved',
  'log',
  'list',
  'merge',
  'start',
]);

export function parseCommand(raw) {
  const original = String(raw ?? '').trim();
  if (!original) return { kind: 'empty' };
  // Telegram sends /start when the chat is opened. That must not launch a task.
  if (/^\/start(?:@[A-Za-z0-9_]+)?$/i.test(original)) return { kind: 'help' };

  const text = stripKnownSlash(original);
  if (!text) return { kind: 'empty' };

  if (/^\/?help$/i.test(text)) return { kind: 'help' };
  if (/^(approved_long|approved long)$/i.test(text)) return { kind: 'approved', detail: 'long' };
  if (/^(approved_short|approved short|approved|list)$/i.test(text)) return { kind: 'approved', detail: 'short' };
  if (/^\/?status$/i.test(text)) return { kind: 'status' };
  if (/^\/?stop$/i.test(text)) return { kind: 'stop' };
  if (/^\/?files$/i.test(text)) return { kind: 'files' };
  if (/^\/?diff$/i.test(text)) return { kind: 'diff' };
  if (/^sort(\s+now)?$/i.test(text)) return { kind: 'sort' };
  if (/^\/?(rules|config|settings)$/i.test(text)) return { kind: 'rules' };
  if (/^\/?logs?(\s+file)?$/i.test(text)) return { kind: 'logs', asFile: /file/i.test(text) };
  if (SHIP.test(text)) return { kind: 'ship' };

  const start = START.exec(text);
  if (start) {
    const target = String(start[1] ?? '').trim().toLowerCase();
    if (!target || target === 'next') return { kind: 'start', target: 'next' };
    const number = Number(target.replace(/^#/, ''));
    if (Number.isInteger(number) && number > 0) return { kind: 'start', target: number };
    return { kind: 'unknown', text, hint: 'start takes a number, e.g. "start 2"' };
  }

  const approve = APPROVE.exec(text);
  if (approve) {
    const numbers = numbersIn(approve[1]);
    if (numbers.length) return { kind: 'approve', numbers };
    return { kind: 'unknown', text, hint: 'approve takes backlog numbers, e.g. "approve 1,4"' };
  }

  const addApprove = ADD_APPROVE.exec(text);
  if (addApprove) return added('add', addApprove[1], true);

  const add = ADD.exec(text);
  if (add) return added('add', add[1], false);

  const rework = REWORK.exec(text);
  if (rework) return { kind: 'rework', note: rework[1].trim() };

  if (/^approve$/i.test(text)) return { kind: 'unknown', text, hint: 'approve takes backlog numbers, e.g. "approve 1,4"' };
  if (/^add$/i.test(text)) return { kind: 'unknown', text, hint: 'add needs the task text, e.g. "add fix the login"' };
  if (/^rework$/i.test(text)) return { kind: 'unknown', text, hint: 'rework needs a note, e.g. "rework check the empty case"' };

  return { kind: 'message', text };
}

function stripKnownSlash(text) {
  const match = /^\/([a-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (!match || !SLASH_NAMES.has(match[1].toLowerCase())) return text;
  const rest = String(match[2] ?? '').trim();
  return rest ? `${match[1].toLowerCase()} ${rest}` : match[1].toLowerCase();
}

// "add this to approved task: …" is add+approve. The lead-in is not part of the brief.
function added(kind, raw, approve) {
  const normalized = String(raw ?? '').replace(/\u00a0/g, ' ').replace(/\r\n/g, '\n').trim();
  const lead = /^(?:this\s+)?to\s+(?:the\s+)?approved(?:\s+(?:task|list))?\s*:?\s*/i.exec(normalized);
  let task = normalized;
  if (lead) {
    approve = true;
    task = normalized.slice(lead[0].length).trim();
  }
  task = formatTask(task);
  if (!task) return { kind: 'unknown', text: `${kind} ${raw}`.trim(), hint: 'add needs the task text, e.g. "add fix the login"' };
  return { kind, task, approve };
}

function numbersIn(raw) {
  return [
    ...new Set(
      String(raw ?? '')
        .split(/[^0-9]+/)
        .filter(Boolean)
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  ];
}

export const HELP = [
  'Gatelane commands',
  '',
  'Tap / in Telegram to pick one. The same words work typed out.',
  '',
  'start N        run approved task N (or "start next")',
  'approved short one-line titles (saved by the model when a task is added)',
  'approved long  the full task text from the queue',
  'approve 1,4    move backlog items into the approved list, in that order',
  'add TEXT       add to the backlog ("add+approve TEXT" or "add this to approved TEXT" also approves it)',
  'ship it        merge the finished branch and mark the task done',
  'rework NOTE    run the current task again with your note',
  'sort now       re-sort the approved queue',
  'rules          how the workflow is configured right now',
  'status         queue counts, running task, last gate result',
  'stop           kill the running task',
  'files, diff    what the last task changed',
  'logs           the tail of the newest run log ("logs file" sends it whole)',
  '',
  'Anything else is sent to the agent as a one-off instruction in your repo.',
].join('\n');
