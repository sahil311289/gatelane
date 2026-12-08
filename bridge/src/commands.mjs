// Commands the bot answers. Everything else is passed to the agent as a one-off
// instruction, so the chat is useful before you have any queue at all.

const APPROVE = /^approve\s+(.+)$/i;
const ADD_APPROVE = /^add\+approve\s+([\s\S]+)$/i;
const ADD = /^add\s+([\s\S]+)$/i;
const START = /^start(?:\s+(.+))?$/i;
const REWORK = /^rework\s+([\s\S]+)$/i;
const SHIP = /^(ship it|ship|merge it|done it)$/i;

export function parseCommand(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { kind: 'empty' };

  if (/^\/?help$/i.test(text)) return { kind: 'help' };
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
  if (addApprove) return { kind: 'add', task: addApprove[1].trim(), approve: true };

  const add = ADD.exec(text);
  if (add) return { kind: 'add', task: add[1].trim(), approve: false };

  const rework = REWORK.exec(text);
  if (rework) return { kind: 'rework', note: rework[1].trim() };

  return { kind: 'message', text };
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
  'start N        run approved task N (or "start next")',
  'approve 1,4    move backlog items into the approved list, in that order',
  'add TEXT       add to the backlog ("add+approve TEXT" also approves it)',
  'ship it        merge the finished branch and mark the task done',
  'rework NOTE    run the current task again with your note',
  'sort now       re-sort the approved queue without waiting for the daily run',
  'rules          how the workflow is configured right now',
  'status         queue counts, running task, last gate result',
  'stop           kill the running task',
  'files, diff    what the last task changed',
  'logs           the tail of the newest run log ("logs file" sends it whole)',
  '',
  'Anything else is sent to the agent as a one-off instruction in your repo.',
].join('\n');
