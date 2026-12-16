import assert from 'node:assert/strict';
import test from 'node:test';

import { callbackCommand, replyButtons } from '../src/bridge.mjs';

const labels = (rows) => (rows ?? []).flat().map((button) => button.text);

test('inline callback presets and numbered starts map to chat commands', () => {
  assert.equal(callbackCommand('rework-tests'), 'rework fix the failing checks and re-run the gate');
  assert.equal(callbackCommand('rework-review'), 'rework review the diff for bugs and edge cases, then re-run the gate');
  assert.equal(callbackCommand('rework-simplify'), 'rework simplify the diff and re-run the gate');
  assert.equal(callbackCommand('start:3'), 'start 3');
  assert.equal(callbackCommand('usage'), 'usage');
  assert.equal(callbackCommand('nonsense'), '');
  assert.equal(callbackCommand(''), '');
});

test('finished and stopped task replies offer rework presets', () => {
  const finished = replyButtons('Finished: add export', 'start');
  assert.ok(labels(finished).includes('Ship it'));
  assert.ok(labels(finished).includes('Diff'));
  assert.ok(labels(finished).includes('Rework tests'));
  assert.ok(labels(finished).includes('Rework review'));
  assert.ok(labels(finished).includes('Rework simplify'));
  assert.ok(labels(finished).includes('Status'));
  for (const button of finished.flat()) assert.ok(button.callback_data.length <= 64);

  const stopped = replyButtons('Stopped: add export\nGate failed.', 'rework');
  assert.ok(labels(stopped).includes('Rework tests'));
  assert.ok(labels(stopped).includes('Logs'));
  const notStarting = replyButtons('Not starting: no approved tasks.', 'start');
  assert.deepEqual(labels(notStarting), ['Status', 'Logs']);
});

test('approved, status, usage and ship replies carry their next actions', () => {
  const approved = replyButtons('Approved (4)\n1. one\n2. two\n3. three\n4. four', 'approved');
  assert.deepEqual(approved[0].map((button) => button.callback_data), ['start:1', 'start:2', 'start:3']);
  assert.ok(labels(approved).includes('Start next'));
  const status = replyButtons('queue\nrunning: one', 'status');
  assert.ok(labels(status).includes('Approved'));
  assert.ok(labels(status).includes('Usage'));
  assert.ok(labels(status).includes('Stop'));
  assert.ok(labels(replyButtons('tokens', 'usage')).includes('Status'));
  assert.ok(labels(replyButtons('Shipped. done', 'ship')).includes('Start next'));
  const failed = replyButtons('That failed: boom', 'status');
  assert.deepEqual(labels(failed), ['Retry', 'Status']);
});
