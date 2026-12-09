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
  assert.deepEqual(parseCommand('/approve 1,4'), { kind: 'approve', numbers: [1, 4] });
  assert.equal(parseCommand('/approve').kind, 'unknown');
  assert.equal(parseCommand('/add fix the login').kind, 'add');
  assert.deepEqual(parseCommand('add this to approved task:\n“Set the Stripe env on the VPS”'), {
    kind: 'add',
    task: 'Set the Stripe env on the VPS',
    approve: true,
  });
  assert.equal(parseCommand('add to approved: fix the login').approve, true);
  assert.equal(parseCommand('add to approved: fix the login').task, 'fix the login');
  assert.equal(parseCommand('/rework check the empty case').kind, 'rework');
  assert.equal(parseCommand('/logs file').asFile, true);
  assert.equal(parseCommand('/Users/me/repo').kind, 'message');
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
