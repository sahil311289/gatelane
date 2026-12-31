// The Telegram menu is one word per command. Only those words, and the short
// argument that belongs to them, are handled here. A sentence goes to the model
// as it was typed.

const APPROVE = /^approve\s+(.+)$/i;
const START = /^start(?:\s+(.+))?$/i;
const REWORK = /^rework\s+([\s\S]+)$/i;
const BRIDGES = /^\/?(?:bridges|list bridges|bridge list)[.!]?$/i;
// Check OpenRouter's rankings now and switch every bridge on this machine to
// the most popular model. The daily check does the same thing at MODEL_SYNC_TIME.
const MODEL_SYNC = /^\/?(?:best ?model|top ?model|model ?sync|sync ?model|models? ?sync|update ?model|models? ?top)(?:@[A-Za-z0-9_]+)?[.!]?$/i;
// One machine may run more than one bridge. This starts the one you name, which is
// the difference between "it exists" and "it is answering in Telegram". The word
// "bridge" is required after start/run so "run 3" and "start 2" still mean a task.
const ENABLE_BRIDGE = /^(?:enable|turn on)\s+(?:the\s+)?(?:bridge\s+)?#?(\d+|all)(?:\s+bridges?)?$/i;
const START_BRIDGE = /^(?:start|run)\s+(?:the\s+)?bridge\s+#?(\d+|all)$/i;
// "enable all 3 bridges", "turn on every bridge": every bridge this machine is
// allowed to run comes up in one reply, which is how the owner's machine brings
// its three up together.
const ENABLE_ALL_BRIDGES = /^(?:enable|turn on|start|run)\s+(?:all|every)\s+(?:(?:the\s+)?(?:#?\d+\s+)?bridges?)$/i;
const VOICE = /^\/?(?:voice|speak)(?:\s+(on|off|status|test))?[.!]?$/i;
const SHIP = /^(ship it|ship|merge it|done it)$/i;
const MARK_DONE = /^(?:mark|set)\s+(?:the\s+)?(?:approved\s+)?(?:task\s+)?#?(\d+)\s+(?:as\s+)?(?:done|complete[d]?)[.!]?$/i;
const DONE = /^(?:done|complete|close)\s+(?:the\s+)?(?:approved\s+)?(?:task\s+)?#?(\d+)[.!]?$/i;
const SECTION_ADD = /^(approved|backlog|done|inprogress)_add(_top)?(?:\s+([\s\S]+))?$/i;
const SECTION_LIST = {
  backlog: 'backlog',
  inprogress: 'inProgress',
  done: 'done',
};
const ADD_SECTION = {
  approved: 'approved',
  backlog: 'backlog',
  done: 'done',
  inprogress: 'inProgress',
};
const REMOVE_SECTIONS = {
  approved: 'approved',
  backlog: 'backlog',
  done: 'done',
  inprogress: 'inProgress',
  'in progress': 'inProgress',
};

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
  { command: 'proof', description: 'Send the latest Gatelane proof card' },
  { command: 'bridges', description: 'Bridges on this machine, and how many may run' },
  { command: 'bestmodel', description: "Switch every bridge to OpenRouter's most popular model" },
  { command: 'new', description: 'Start a fresh chat session (clears old context)' },
  { command: 'compact', description: 'Rotate the session with a short recap of the recent chat' },
  { command: 'usage', description: 'Model, reasoning, session tokens, lifetime cost and daily spend' },
  { command: 'voice', description: 'Read answers aloud as voice notes (on, off or test)' },
  { command: 'retry', description: 'Retry the last request that failed' },
  { command: 'sort', description: 'Re-sort the approved queue' },
  { command: 'ship', description: 'Merge the finished branch and mark the task done' },
  { command: 'done', description: 'Show the done list. /done 1 marks an approved task done' },
  { command: 'backlog', description: 'Show the backlog' },
  { command: 'inprogress', description: 'Show what is in progress' },
  { command: 'approved_add', description: 'Add a task to the bottom of approved' },
  { command: 'approved_add_top', description: 'Add a task to the top of approved' },
  { command: 'backlog_add', description: 'Add a task to the bottom of the backlog' },
  { command: 'backlog_add_top', description: 'Add a task to the top of the backlog' },
  { command: 'done_add', description: 'Add a task to the bottom of done' },
  { command: 'done_add_top', description: 'Add a task to the top of done' },
  { command: 'inprogress_add', description: 'Add a task to the bottom of in progress' },
  { command: 'inprogress_add_top', description: 'Add a task to the top of in progress' },
  { command: 'approve', description: 'Approve backlog items, for example /approve 1,4' },
  { command: 'delete', description: 'Remove tasks by number, for example /delete 3 (approved by default)' },
  { command: 'rework', description: 'Run the current task again: /rework your note' },
  { command: 'specify', description: 'Write a spec before any code: /specify what you are building' },
  { command: 'clarify', description: 'Ask or answer the open questions in the current spec' },
  { command: 'plan', description: 'Write the approach for the current spec' },
  { command: 'tasks', description: 'Break the spec plan into an ordered checklist' },
  { command: 'implement', description: 'Queue the ready spec as a task and start it' },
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
  'delete',
  'remove',
]);

// Spec-kit's pipeline, one command per stage: /specify writes the spec, /clarify
// asks about what is missing, /plan picks the approach, /tasks writes the work
// order, /implement turns a ready spec into a queued task and runs it. A bare
// word ("plan the trip") still goes to the model; these need the slash.
const SPEC_COMMAND = /^\/(specify|clarify|plan|tasks|implement)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i;

export function parseCommand(raw) {
  const original = String(raw ?? '').trim();
  if (!original) return { kind: 'empty' };
  // Telegram sends /start when the chat is opened. That must not launch a task.
  if (/^\/start(?:@[A-Za-z0-9_]+)?$/i.test(original)) return { kind: 'help' };

  const spec = SPEC_COMMAND.exec(original);
  if (spec) {
    return { kind: 'spec', stage: spec[1].toLowerCase(), text: String(spec[2] ?? '').trim() };
  }

  const text = stripKnownSlash(original);
  if (!text) return { kind: 'empty' };

  if (/^\/?help$/i.test(text)) return { kind: 'help' };
  if (/^(approved_long|approved long)$/i.test(text)) return { kind: 'approved', detail: 'long' };
  if (/^(approved_short|approved short|approved|list)$/i.test(text)) {
    return { kind: 'approved', detail: 'short' };
  }
  if (/^\/?status$/i.test(text)) return { kind: 'status' };
  if (/^\/?stop$/i.test(text)) return { kind: 'stop' };
  if (/^\/?files$/i.test(text)) return { kind: 'files' };
  if (/^\/?diff$/i.test(text)) return { kind: 'diff' };
  if (/^sort(\s+now)?$/i.test(text)) return { kind: 'sort' };
  if (/^\/?(rules|config|settings)$/i.test(text)) return { kind: 'rules' };
  if (/^\/(?:new|usage)(?:@[A-Za-z0-9_]+)?$/i.test(original) || /^(?:new|fresh)\s+session$/i.test(text) || /^\/?usage$/i.test(text)) {
    return /usage/i.test(original) || /^usage$/i.test(text) ? { kind: 'usage' } : { kind: 'newSession' };
  }
  if (/^\/?new$/i.test(text)) return { kind: 'newSession' };
  if (/^\/?compact$/i.test(text)) return { kind: 'compact' };
  if (/^\/?retry$/i.test(text)) return { kind: 'retry' };
  const voice = VOICE.exec(text);
  if (voice && (voice[1] || /^\/?(?:voice|speak)$/i.test(text))) {
    return { kind: 'voice', mode: String(voice[1] || 'status').toLowerCase() };
  }
  if (/^\/?logs?(\s+file)?$/i.test(text)) return { kind: 'logs', asFile: /file/i.test(text) };
  if (/^\/?proof(\s+file)?$/i.test(text)) return { kind: 'proof', asFile: /\s+file$/i.test(text) };
  if (BRIDGES.test(text)) return { kind: 'bridges' };
  if (MODEL_SYNC.test(original) || MODEL_SYNC.test(text)) return { kind: 'modelSync' };
  if (ENABLE_ALL_BRIDGES.test(text)) return { kind: 'bridges', enable: 'all' };
  const enableBridge = ENABLE_BRIDGE.exec(text) ?? START_BRIDGE.exec(text);
  if (enableBridge) {
    const which = String(enableBridge[1]).toLowerCase();
    return { kind: 'bridges', enable: which === 'all' ? 'all' : Number(which) };
  }
  if (SHIP.test(text)) return { kind: 'ship' };

  const sectionAdd = SECTION_ADD.exec(text);
  if (sectionAdd) {
    const task = String(sectionAdd[3] ?? '').trim();
    const name = `${sectionAdd[1].toLowerCase()}_add${sectionAdd[2] ? '_top' : ''}`;
    if (!task) {
      return { kind: 'unknown', text, hint: `${name} needs the task text, e.g. "/${name} fix the login"` };
    }
    return {
      kind: 'sectionAdd',
      section: ADD_SECTION[sectionAdd[1].toLowerCase()],
      top: Boolean(sectionAdd[2]),
      task,
    };
  }

  const listed = SECTION_LIST[text.toLowerCase()];
  if (listed) return { kind: 'section', section: listed };

  const markDone = MARK_DONE.exec(text) ?? DONE.exec(text);
  if (markDone) return { kind: 'done', number: Number(markDone[1]) };

  const start = START.exec(text);
  if (start) {
    const target = String(start[1] ?? '').trim().toLowerCase();
    if (!target || target === 'next') return { kind: 'start', target: 'next' };
    const number = Number(target.replace(/^#/, ''));
    if (Number.isInteger(number) && number > 0 && String(number) === target.replace(/^#/, '')) {
      return { kind: 'start', target: number };
    }
    return { kind: 'message', text: original };
  }

  const approve = APPROVE.exec(text);
  if (approve) {
    const numbers = numberList(approve[1]);
    if (numbers.length) return { kind: 'approve', numbers };
    return { kind: 'message', text: original };
  }

  const rework = REWORK.exec(text);
  if (rework) return { kind: 'rework', note: rework[1].trim() };

  const remove = removeCommand(text);
  if (remove) return remove;

  if (/^approve$/i.test(text)) return { kind: 'unknown', text, hint: 'approve takes backlog numbers, e.g. "approve 1,4"' };
  if (/^rework$/i.test(text)) return { kind: 'unknown', text, hint: 'rework needs a note, e.g. "rework check the empty case"' };
  if (/^(?:complete|close|mark)$/i.test(text)) {
    return { kind: 'unknown', text, hint: 'done 1 marks an approved task done. /done shows the done list.' };
  }

  return { kind: 'message', text };
}

function stripKnownSlash(text) {
  const match = /^\/([a-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (!match || !SLASH_NAMES.has(match[1].toLowerCase())) return text;
  const rest = String(match[2] ?? '').trim();
  return rest ? `${match[1].toLowerCase()} ${rest}` : match[1].toLowerCase();
}

// "delete 3", "delete task 3 from backlog", "remove approved tasks 2,5":
// remove numbered tasks from a queue section. Approved is the default because
// that is the list a task number usually means in chat.
function removeCommand(raw) {
  const lead = /^(?:delete|remove|drop)\b([\s\S]*)$/i.exec(String(raw ?? '').trim());
  if (!lead) return null;
  let rest = lead[1].trim();
  if (!rest) return null;
  let section = '';
  const tail = /\s+from\s+(?:the\s+)?(approved|backlog|done|in\s*progress)\s*[.!]?$/i.exec(rest);
  if (tail) {
    section = REMOVE_SECTIONS[tail[1].toLowerCase().replace(/\s+/g, ' ')] || '';
    rest = rest.slice(0, tail.index).trim();
  }
  const fromLead = /^from\s+(?:the\s+)?(approved|backlog|done|in\s*progress)\b([\s\S]*)$/i.exec(rest);
  if (fromLead) {
    section = section || REMOVE_SECTIONS[fromLead[1].toLowerCase().replace(/\s+/g, ' ')] || '';
    rest = fromLead[2].trim();
  }
  const head = /^(approved|backlog|done|in\s*progress)\b([\s\S]*)$/i.exec(rest);
  if (head) {
    section = section || REMOVE_SECTIONS[head[1].toLowerCase().replace(/\s+/g, ' ')] || '';
    rest = head[2].trim();
  }
  rest = rest.replace(/^(?:the\s+)?(?:tasks?|items?)\b/i, '').trim();
  rest = rest.replace(/^#/, '').replace(/[.!]+$/, '').trim();
  const numbers = numberList(rest);
  if (!numbers.length) return null;
  return { kind: 'remove', section: section || 'approved', numbers };
}

// "approve 1,4" and "approve 1 and 4" are the command. Any other words are a
// sentence, and the model hears them.
function numberList(raw) {
  const value = String(raw ?? '').trim();
  if (!value || !/^[\d\s,]+(?:\band\b[\d\s,]*)?$/i.test(value)) return [];
  return numbersIn(value);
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
  'delete 3       remove task 3 from approved (or "delete task 3 from backlog")',
  'approved short one-line titles (saved by the model when a task is added)',
  'approved long  the full task text from the queue',
  'approve 1,4    move backlog items into the approved list, in that order',
  'done           the done list. "done 1" still marks approved task 1 done',
  'backlog        the backlog',
  'inprogress     what is in progress',
  'approved_add TEXT     add that text to the bottom of approved',
  'approved_add_top TEXT add that text to the top of approved',
  'backlog_add, done_add, inprogress_add, and the same names with _top, do that for the other sections',
  'ship it        merge the finished branch and mark the task done',
  'rework NOTE    run the current task again with your note',
  '/specify WHAT  write a spec into .gatelane/specs/ before any code',
  '/clarify [ANS]  ask, or answer, the spec\'s open questions',
  '/plan [NOTE]    write the approach for the current spec',
  '/tasks [NOTE]   break the plan into an ordered checklist',
  '/implement      queue the ready spec as a task and start it',
  'sort now       re-sort the approved queue',
  'rules          how the workflow is configured right now',
  'status         queue counts, running task, last gate result',
  'usage          model, reasoning effort, session turns and daily spend',
  'voice          read answers aloud as voice notes, spoken on this machine',
  'voice on/off   turn spoken replies on or off (buttons under each answer do this too)',
  'new            start a fresh chat session (clears the old context)',
  'compact        start a fresh session with a short recap of the recent chat',
  'retry          run the last request that failed again',
  'bridges        every bridge on this machine, and how many may run',
  'best model     check OpenRouter rankings now and switch every bridge to the #1 model',
  'enable 2       start bridge 2 in the background ("start bridge 2" works too)',
  'enable all     start every bridge this machine may run ("start all bridges" works too)',
  'stop           kill the running task',
  'files, diff    what the last task changed',
  'logs           the tail of the newest run log ("logs file" sends it whole)',
  'proof          the latest proof card: gate, files and evidence ("proof file" sends it)',
  '',
  'Anything else goes to the model as you typed it. The model does exactly that.',
  'A message while it works steers that same session.',
  'A restart looks at the unfinished task and the model resumes it.',
  'A dropped chat, session, or hub reconnects on its own.',
].join('\n');
