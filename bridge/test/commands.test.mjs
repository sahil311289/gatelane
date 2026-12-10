import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BOT_COMMANDS, parseCommand } from '../src/commands.mjs';
import { createTelegram } from '../src/telegram.mjs';

test('the menu is a list Telegram can show', () => {
  assert.ok(BOT_COMMANDS.length > 0);
  assert.ok(BOT_COMMANDS.length <= 100);
  for (const command of BOT_COMMANDS) {
    assert.match(command.command, /^[a-z0-9_]{1,32}$/);
    assert.ok(command.description.length >= 3 && command.description.length <= 256);
  }
  assert.equal(BOT_COMMANDS[0].command, 'help');
  assert.ok(!BOT_COMMANDS.some((command) => command.command === 'start'), 'bare /start opens the chat, so it is not a task button');
});

test('a slash command is the same command, and /start alone is the list', () => {
  assert.equal(parseCommand('/help').kind, 'help');
  assert.equal(parseCommand('/help@gatelane_bot').kind, 'help');
  assert.equal(parseCommand('/start').kind, 'help');
  assert.equal(parseCommand('/start@gatelane_bot').kind, 'help');
  assert.deepEqual(parseCommand('/start next'), { kind: 'start', target: 'next' });
  assert.deepEqual(parseCommand('/start 2'), { kind: 'start', target: 2 });
  assert.deepEqual(parseCommand('start'), { kind: 'start', target: 'next' });
  assert.equal(parseCommand('Work on 3').kind, 'message');
  assert.equal(parseCommand('work on the managed bridge workflow').kind, 'message');
  assert.equal(parseCommand('/status').kind, 'status');
  assert.deepEqual(parseCommand('/approved').detail, 'short');
  assert.deepEqual(parseCommand('approved short'), { kind: 'approved', detail: 'short' });
  assert.deepEqual(parseCommand('/approved_short'), { kind: 'approved', detail: 'short' });
  assert.deepEqual(parseCommand('approved long'), { kind: 'approved', detail: 'long' });
  assert.deepEqual(parseCommand('/approved_long'), { kind: 'approved', detail: 'long' });
  assert.equal(parseCommand('list').kind, 'approved');
  assert.equal(parseCommand('/sort').kind, 'sort');
  assert.equal(parseCommand('/ship').kind, 'ship');
  assert.equal(parseCommand('/ship it').kind, 'ship');
  assert.equal(parseCommand('done it').kind, 'ship');
  assert.deepEqual(parseCommand('done 1'), { kind: 'done', number: 1 });
  assert.deepEqual(parseCommand('/done 1'), { kind: 'done', number: 1 });
  assert.deepEqual(parseCommand('mark 1 as done'), { kind: 'done', number: 1 });
  assert.deepEqual(parseCommand('mark task 2 as done.'), { kind: 'done', number: 2 });
  assert.equal(parseCommand('1 is done').kind, 'message');
  assert.equal(parseCommand('task 2 finished').kind, 'message');
  assert.equal(parseCommand('i finished 3').kind, 'message');
  assert.equal(parseCommand('mark the shell script as done').kind, 'message');
  assert.equal(parseCommand('done').kind, 'unknown');
  assert.equal(parseCommand('status').kind, 'status');
  assert.equal(parseCommand("what's the status?").kind, 'message');
  assert.equal(parseCommand('where are we?').kind, 'message');
  assert.equal(parseCommand('what is left').kind, 'message');
  assert.equal(parseCommand('how is it going?').kind, 'message');
  assert.equal(parseCommand('show me the queue').kind, 'message');
  assert.equal(parseCommand("what's waiting").kind, 'message');
  assert.equal(parseCommand('why is it taking so long?').kind, 'message');
  assert.deepEqual(parseCommand('/approve 1,4'), { kind: 'approve', numbers: [1, 4] });
  assert.equal(parseCommand('/approve').kind, 'unknown');
  assert.equal(parseCommand('/add fix the login').kind, 'add');
  assert.deepEqual(parseCommand('add this to approved task:\n“Set the Stripe env on the VPS”'), {
    kind: 'add',
    task: 'Set the Stripe env on the VPS',
    tasks: ['Set the Stripe env on the VPS'],
    approve: true,
    section: 'approved',
  });
  assert.equal(parseCommand('add to approved: fix the login').approve, true);
  assert.equal(parseCommand('add to approved: fix the login').task, 'fix the login');
  assert.equal(parseCommand('add to approved fix the login').task, 'fix the login');
  assert.equal(parseCommand('add to approved fix the login').section, 'approved');
  assert.equal(parseCommand('/rework check the empty case').kind, 'rework');
  assert.equal(parseCommand('/logs file').asFile, true);
  assert.equal(parseCommand('/Users/me/repo').kind, 'message');
});

test('a numbered list lands in the section that was named', () => {
  const first = parseCommand('Add task to approved section:\n1. Workflow for managed bridge.\n2. Workflow for full 1-time setup.');
  assert.equal(first.section, 'approved');
  assert.equal(first.approve, true);
  assert.deepEqual(first.tasks, ['Workflow for managed bridge.', 'Workflow for full 1-time setup.']);

  const second = parseCommand('Add tasks to approved:\n1. Workflow for managed bridge.\n2. Workflow for full 1-time setup.');
  assert.deepEqual(second.tasks, first.tasks);
  assert.equal(second.section, 'approved');

  const backlog = parseCommand('add to the backlog:\n- first idea\n- second idea');
  assert.equal(backlog.section, 'backlog');
  assert.equal(backlog.approve, false);
  assert.deepEqual(backlog.tasks, ['first idea', 'second idea']);

  const running = parseCommand('add to in progress:\n1. watch the deploy\n2. check the logs');
  assert.equal(running.section, 'inProgress');
  assert.deepEqual(running.tasks, ['watch the deploy', 'check the logs']);

  const done = parseCommand('add to done: note the cutoff');
  assert.equal(done.section, 'done');
  assert.equal(done.task, 'note the cutoff');
});

test('steps under a sentence stay one task, and a section mention inside the brief stays', () => {
  const steps = parseCommand('add to approved: Fix the login form.\n1. Reject an empty email.\n2. Show the error under the field.');
  assert.equal(steps.tasks.length, 1);
  assert.match(steps.task, /Fix the login form/);
  assert.match(steps.task, /Reject an empty email/);
  assert.match(steps.task, /Show the error under the field/);

  const mentioned = parseCommand('add+approve Add these three to the backlog and restart the service');
  assert.equal(mentioned.section, 'approved');
  assert.match(mentioned.task, /^Add these three to the backlog and restart the service$/);
});

test('a bridge is enabled by number or all at once, and start 2 stays a task', () => {
  assert.deepEqual(parseCommand('bridges'), { kind: 'bridges' });
  assert.deepEqual(parseCommand('/bridges'), { kind: 'bridges' });
  assert.deepEqual(parseCommand('enable 2'), { kind: 'bridges', enable: 2 });
  assert.deepEqual(parseCommand('turn on bridge 3'), { kind: 'bridges', enable: 3 });
  assert.deepEqual(parseCommand('start bridge 2'), { kind: 'bridges', enable: 2 });
  assert.deepEqual(parseCommand('enable all'), { kind: 'bridges', enable: 'all' });
  assert.deepEqual(parseCommand('enable all bridges'), { kind: 'bridges', enable: 'all' });
  assert.deepEqual(parseCommand('enable all 3 bridges'), { kind: 'bridges', enable: 'all' });
  assert.deepEqual(parseCommand('enable every bridge'), { kind: 'bridges', enable: 'all' });
  assert.deepEqual(parseCommand('turn on all the bridges'), { kind: 'bridges', enable: 'all' });
  assert.deepEqual(parseCommand('start all bridges'), { kind: 'bridges', enable: 'all' });
  // A bridge is only meant when the sentence says so: "start 2" is a task.
  assert.deepEqual(parseCommand('start 2'), { kind: 'start', target: 2 });
  assert.equal(parseCommand('enable the charts').kind, 'message');
});

test('setMyCommands publishes the menu', async () => {
  const calls = [];
  const telegram = createTelegram({
    token: '123:abc',
    chatId: '1',
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), body: JSON.parse(options.body) });
      return { ok: true, text: async () => JSON.stringify({ ok: true, result: true }) };
    },
  });
  const result = await telegram.setCommands(BOT_COMMANDS);
  assert.equal(result.ok, true);
  const published = calls.filter((call) => call.url.endsWith('setMyCommands'));
  assert.deepEqual(
    published.map((call) => call.body.scope.type),
    ['default', 'all_private_chats', 'chat'],
  );
  assert.ok(published.every((call) => call.body.commands.some((command) => command.command === 'approved_short')));
  assert.ok(published.every((call) => call.body.commands.some((command) => command.command === 'approved_long')));
  assert.equal(calls.at(-1).body.menu_button.type, 'commands');
});
