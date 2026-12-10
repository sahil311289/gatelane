// Commands the bot answers. Everything else goes to the agent, which can change
// the repo, the queue, and look things up. start and rework are the gated runs.

import { formatTask, parseAddRoute } from './queue.mjs';

const APPROVE = /^approve\s+(.+)$/i;
const ADD_APPROVE = /^(?:please\s+)?add\+approve\s+([\s\S]+)$/i;
const ADD = /^(?:please\s+)?add\s+([\s\S]+)$/i;
const START = /^start(?:\s+(.+))?$/i;
// "work on 3" is a start. It used to fall through to a chat run, which never
// moves the approved task into In Progress, so the queue looked stuck.
const WORK_ON = /^(?:please\s+)?(?:work on|start working on|run|do|pick|take)\s+(?:the\s+)?(?:approved\s+)?(?:task\s+|item\s+)?(?:#?(\d+)|next|it|next one)[.!]?$/i;
const REWORK = /^rework\s+([\s\S]+)$/i;
const SHIP = /^(ship it|ship|merge it|done it)$/i;
const MARK_DONE = /^(?:mark|set)\s+(?:the\s+)?(?:approved\s+)?(?:task\s+)?#?(\d+)\s+(?:as\s+)?(?:done|complete[d]?)[.!]?$/i;
const DONE = /^(?:done|complete|close)\s+(?:the\s+)?(?:approved\s+)?(?:task\s+)?#?(\d+)[.!]?$/i;
// "1 is done", "task 2 finished", "i finished 3" all mean the same thing and used
// to spend a full coding run before the queue moved.
const DONE_NATURAL = /^(?:task\s+|item\s+)?#?(\d+)\s+(?:is\s+)?(?:done|complete[d]?|finished|closed)[.!]?$/i;
const FINISHED = /^(?:i\s+)?(?:finished|completed|closed)\s+(?:task\s+|item\s+)?#?(\d+)[.!]?$/i;
const STATUS_ASK = /^(?:\/?status(?: of (?:task\s+|item\s+)?#?\d+)?|status now|what(?:'s| is|’s) (?:the )?status(?: of (?:task\s+|item\s+)?#?\d+)?|where are we|how(?:'s| is) it going|what(?:'s| is|’s) (?:going on|happening|left|next|waiting|in (?:the )?queue)|any updates?|what are you (?:doing|working on)|(?:show|list) (?:me )?(?:the )?queue|queue)[?.!]*$/i;
const APPROVED_ASK = /^(?:what(?:'s| is|’s) approved|what(?:'s| is|’s) waiting|show (?:me )?approved|list approved)[?.!]*$/i;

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
  { command: 'done', description: 'Mark an approved task done: /done 1' },
  { command: 'approve', description: 'Approve backlog items, for example /approve 1,4' },
  { command: 'add', description: 'Add tasks. Name backlog, approved, in progress, or done' },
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
  if (/^(approved_short|approved short|approved|list)$/i.test(text) || APPROVED_ASK.test(text)) {
    return { kind: 'approved', detail: 'short' };
  }
  if (STATUS_ASK.test(text)) return { kind: 'status' };
  if (/^\/?stop$/i.test(text)) return { kind: 'stop' };
  if (/^\/?files$/i.test(text)) return { kind: 'files' };
  if (/^\/?diff$/i.test(text)) return { kind: 'diff' };
  if (/^sort(\s+now)?$/i.test(text)) return { kind: 'sort' };
  if (/^\/?(rules|config|settings)$/i.test(text)) return { kind: 'rules' };
  if (/^\/?logs?(\s+file)?$/i.test(text)) return { kind: 'logs', asFile: /file/i.test(text) };
  if (SHIP.test(text)) return { kind: 'ship' };

  const markDone = MARK_DONE.exec(text) ?? DONE.exec(text) ?? DONE_NATURAL.exec(text) ?? FINISHED.exec(text);
  if (markDone) return { kind: 'done', number: Number(markDone[1]) };

  const workOn = WORK_ON.exec(text);
  if (workOn) {
    const picked = String(workOn[1] ?? '').trim();
    return { kind: 'start', target: picked ? Number(picked) : 'next' };
  }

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
  if (/^(?:done|complete|close|mark)$/i.test(text)) {
    return { kind: 'unknown', text, hint: 'done takes an approved task number, e.g. "done 1" or "mark 1 as done"' };
  }

  return { kind: 'message', text };
}

function stripKnownSlash(text) {
  const match = /^\/([a-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (!match || !SLASH_NAMES.has(match[1].toLowerCase())) return text;
  const rest = String(match[2] ?? '').trim();
  return rest ? `${match[1].toLowerCase()} ${rest}` : match[1].toLowerCase();
}

// "add task to approved section:" names the queue. A numbered or bulleted list
// after that is one task per item. A sentence that then contains steps stays one task.
function added(kind, raw, forceApprove) {
  const normalized = String(raw ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .trim();
  const routed = routeAdd(normalized);
  const section = routed.section || (forceApprove ? 'approved' : 'backlog');
  const tasks = splitTaskList(routed.rest).map((piece) => formatTask(piece)).filter(Boolean);
  if (!tasks.length) return { kind: 'unknown', text: `${kind} ${raw}`.trim(), hint: 'add needs the task text, e.g. "add fix the login"' };
  return { kind, task: tasks[0], tasks, approve: section === 'approved', section };
}

function routeAdd(text) {
  const peeled = unwrapBlock(text);
  let routed = parseAddRoute(peeled);
  if (!routed.section) {
    const unlabeled = peeled.replace(/^(?:tasks?|items?|ideas?)\s*:\s*/i, '').trim();
    routed = unlabeled === peeled ? routed : { section: null, rest: unlabeled, leftover: [] };
  } else {
    routed = { ...routed, rest: unwrapBlock(routed.rest) };
  }
  return routed;
}

function unwrapBlock(text) {
  let value = String(text ?? '').trim();
  for (const quote of ['"', "'"]) {
    if (value.startsWith(quote) && value.endsWith(quote) && value.length > 2) {
      value = value.slice(1, -1).trim();
    }
  }
  return value;
}

// A pure list becomes one task per item. A brief that starts with a sentence
// stays one task, even when the steps under it are numbered.
export function splitTaskList(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!raw) return [];
  if (!raw.includes('\n')) {
    const inline = splitInlineList(raw);
    if (inline) return inline;
  }
  const items = [];
  let current = null;
  let prose = false;
  for (const line of raw.split('\n')) {
    if (!line.trim()) {
      if (current) current.push('');
      continue;
    }
    const marker = /^(?:\d+[.)]|[-*])\s+(.*)$/.exec(line);
    if (marker) {
      if (prose) return [raw];
      if (current) items.push(current.join('\n').trim());
      current = [marker[1]];
      continue;
    }
    if (!current) {
      prose = true;
      continue;
    }
    current.push(line.trim());
  }
  if (prose || (!items.length && !current)) return [raw];
  if (current) items.push(current.join('\n').trim());
  return items.map((item) => item.trim()).filter(Boolean);
}

function splitInlineList(text) {
  if (!/^\d+[.)]\s+/.test(text)) return null;
  const parts = text.split(/\s+(?=\d+[.)]\s+)/);
  if (parts.length < 2) return null;
  const tasks = parts.map((part) => part.replace(/^\d+[.)]\s+/, '').trim()).filter(Boolean);
  return tasks.length >= 2 ? tasks : null;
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
  'start N        run approved task N ("work on 3" and "start next" too)',
  'approved short one-line titles (saved by the model when a task is added)',
  'approved long  the full task text from the queue',
  'approve 1,4    move backlog items into the approved list, in that order',
  'done 1         mark approved task 1 done without running it ("mark 1 as done" works too)',
  'add TEXT       add to the backlog. Name the section: "add to approved", "to backlog", "to in progress", "to done". A numbered list adds each item',
  'ship it        merge the finished branch and mark the task done',
  'rework NOTE    run the current task again with your note',
  'sort now       re-sort the approved queue',
  'rules          how the workflow is configured right now',
  'status         queue counts, running task, last gate result',
  'stop           kill the running task',
  'files, diff    what the last task changed',
  'logs           the tail of the newest run log ("logs file" sends it whole)',
  '',
  'Anything else goes to the agent. It can change rules, code, and the queue,',
  'commit when you ask, and look things up. It does not run tests unless you ask.',
].join('\n');
