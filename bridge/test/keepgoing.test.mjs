import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  asksAQuestion,
  asksForUser,
  handedBackNote,
  keepGoingLimit,
  keepGoingPrompt,
  localOnly,
  stripWaiting,
  WAITING,
} from '../src/keepgoing.mjs';

test('the marker is how a turn says it needs an answer', () => {
  assert.equal(asksForUser(`Shall I use Postgres?\n${WAITING}`), true);
  assert.equal(asksForUser('I used Postgres.'), false);
  assert.equal(asksForUser(''), false);
  assert.equal(asksForUser(null), false);
});

test('the marker is removed before the user sees the message', () => {
  assert.equal(stripWaiting(`Which branch?\n${WAITING}`), 'Which branch?');
  assert.equal(stripWaiting(`${WAITING}\nWhich branch?`), 'Which branch?');
  // Only a line of its own is a marker; a sentence can mention it.
  assert.match(stripWaiting('the line WAITING ON YOU is the marker'), /is the marker/);
  assert.equal(stripWaiting('plain'), 'plain');
});

test('a local model is not capped, a cloud one is', () => {
  assert.equal(localOnly({ MODEL_ORDER: 'local', LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference' }), true);
  assert.equal(localOnly({ MODEL_ORDER: 'openrouter', LOCAL_LLM_BASE_URL: '' }), false);
  assert.equal(localOnly({ MODEL_ORDER: 'local' }), false, 'a local engine with no url cannot answer');

  assert.equal(keepGoingLimit({ MODEL_ORDER: 'openrouter' }), Infinity, 'cloud models are not capped by default');
  assert.equal(keepGoingLimit({ MODEL_ORDER: 'local', LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference' }), Infinity);
  assert.equal(keepGoingLimit({ MODEL_ORDER: 'openrouter', KEEP_GOING_NUDGES: 'unlimited' }), Infinity);
  assert.equal(
    keepGoingLimit({ MODEL_ORDER: 'local', LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference', KEEP_GOING_NUDGES: '2' }),
    2,
    'an explicit number still wins',
  );
  assert.equal(keepGoingLimit({ MODEL_ORDER: 'openrouter', KEEP_GOING_NUDGES: '0' }), 0);
  assert.equal(keepGoingLimit({ MODEL_ORDER: 'openrouter', KEEP_GOING_NUDGES: 'nonsense' }), Infinity);
});

test('a question in the last line counts as waiting, even without the marker', () => {
  assert.equal(asksAQuestion('Shall I use Postgres?'), true);
  assert.equal(asksAQuestion('Done.\n\nAnything else?'), true);
  assert.equal(asksAQuestion('I fixed the parser.'), false);
});

test('the nudge and the hand-back both point at the marker', () => {
  assert.match(keepGoingPrompt(), /Keep going/);
  assert.match(keepGoingPrompt(), new RegExp(WAITING));
  assert.match(handedBackNote, /continue/i);
});
