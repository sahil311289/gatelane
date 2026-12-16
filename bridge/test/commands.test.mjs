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
  assert.deepEqual(parseCommand('/proof'), { kind: 'proof', asFile: false });
  assert.deepEqual(parseCommand('proof file'), { kind: 'proof', asFile: true });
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
  assert.deepEqual(parseCommand('done'), { kind: 'section', section: 'done' });
  assert.deepEqual(parseCommand('/done'), { kind: 'section', section: 'done' });
  assert.deepEqual(parseCommand('delete task 3'), { kind: 'remove', section: 'approved', numbers: [3] });
  assert.deepEqual(parseCommand('/delete 3'), { kind: 'remove', section: 'approved', numbers: [3] });
  assert.deepEqual(parseCommand('delete tasks 2,5 from backlog'), { kind: 'remove', section: 'backlog', numbers: [2, 5] });
  assert.deepEqual(parseCommand('delete approved task 4'), { kind: 'remove', section: 'approved', numbers: [4] });
  assert.deepEqual(parseCommand('delete from backlog 1 and 3'), { kind: 'remove', section: 'backlog', numbers: [1, 3] });
  assert.deepEqual(parseCommand('remove #2'), { kind: 'remove', section: 'approved', numbers: [2] });
  assert.deepEqual(parseCommand('drop task 3 from in progress'), { kind: 'remove', section: 'inProgress', numbers: [3] });
  assert.equal(parseCommand('delete the old file').kind, 'message');
  assert.deepEqual(parseCommand('/backlog'), { kind: 'section', section: 'backlog' });
  assert.deepEqual(parseCommand('/inprogress'), { kind: 'section', section: 'inProgress' });
  assert.deepEqual(parseCommand('/approved_add fix the login'), { kind: 'sectionAdd', section: 'approved', top: false, task: 'fix the login' });
  assert.deepEqual(parseCommand('/approved_add_top fix the login'), { kind: 'sectionAdd', section: 'approved', top: true, task: 'fix the login' });
  assert.equal(parseCommand('/backlog_add').kind, 'unknown');
  assert.deepEqual(parseCommand('/done_add_top shipped it'), { kind: 'sectionAdd', section: 'done', top: true, task: 'shipped it' });
  assert.deepEqual(parseCommand('inprogress_add watch the deploy'), { kind: 'sectionAdd', section: 'inProgress', top: false, task: 'watch the deploy' });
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
  assert.equal(parseCommand('approve the first one').kind, 'message');
  assert.equal(parseCommand('/add fix the login').kind, 'message');
  assert.equal(parseCommand('Add to the top of approved list: find the next event').kind, 'message');
  assert.equal(parseCommand('Add to the top of approved list: find the next event').text, 'Add to the top of approved list: find the next event');
  assert.equal(parseCommand('add to approved: fix the login').kind, 'message');
  assert.equal(parseCommand('/rework check the empty case').kind, 'rework');
  assert.equal(parseCommand('/new').kind, 'newSession');
  assert.equal(parseCommand('/new@bot').kind, 'newSession');
  assert.equal(parseCommand('new session').kind, 'newSession');
  assert.equal(parseCommand('new file format').kind, 'message');
  assert.equal(parseCommand('/usage').kind, 'usage');
  assert.equal(parseCommand('usage').kind, 'usage');
  assert.equal(parseCommand('/compact').kind, 'compact');
  assert.equal(parseCommand('compact').kind, 'compact');
  assert.equal(parseCommand('/retry').kind, 'retry');
  assert.equal(parseCommand('retry').kind, 'retry');
  assert.equal(parseCommand('/logs file').asFile, true);
  assert.equal(parseCommand('/Users/me/repo').kind, 'message');
});

test('a sentence that asks to add a task is left for the model', () => {
  const said = 'Add task to approved section:\n1. Workflow for managed bridge.\n2. Workflow for full 1-time setup.';
  const first = parseCommand(said);
  assert.equal(first.kind, 'message');
  assert.equal(first.text, said);
  assert.equal(parseCommand('add to the backlog:\n- first idea\n- second idea').kind, 'message');
  assert.equal(parseCommand('add to in progress:\n1. watch the deploy').kind, 'message');
  assert.equal(parseCommand('add+approve ship the thing').kind, 'message');
  assert.equal(parseCommand('start banana').kind, 'message');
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
