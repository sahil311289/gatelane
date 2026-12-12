import assert from 'node:assert/strict';
import { test } from 'node:test';

import { engineFor, engineForUrl, engineLabel, LOCAL_ENGINES, suggestBaseFor } from '../src/local.mjs';

// What Magnitude documents: the API is on port 10100 under /inference, not at
// the host root, so the base URL has to carry that path.
test('each engine carries the base URL it actually serves', () => {
  const magnitude = engineFor('magnitude');
  assert.equal(magnitude.label, 'Magnitude');
  assert.equal(magnitude.base, 'http://127.0.0.1:10100/inference');
  assert.match(magnitude.start, /magnitude serve/);
  assert.equal(engineFor('ollama').base, 'http://localhost:11434');
  assert.equal(engineFor('nope'), null);
  assert.ok(LOCAL_ENGINES.every((engine) => engine.value && engine.label && engine.base));
});

test('a saved URL names its engine', () => {
  assert.equal(engineLabel('http://127.0.0.1:10100/inference'), 'Magnitude');
  assert.equal(engineLabel('http://127.0.0.1:10100/inference/v1'), 'Magnitude');
  assert.equal(engineLabel('http://localhost:11434'), 'Ollama');
  assert.equal(engineLabel('http://localhost:1234'), '');
  assert.equal(engineForUrl(''), null);
});

// The 404 everyone hits with Magnitude: the root is the app, not the API.
test('a bare host is corrected to the engine base', () => {
  assert.equal(suggestBaseFor('http://127.0.0.1:10100'), 'http://127.0.0.1:10100/inference');
  assert.equal(suggestBaseFor('127.0.0.1:10100'), 'http://127.0.0.1:10100/inference');
  assert.equal(suggestBaseFor('http://127.0.0.1:10100/inference'), '');
  assert.equal(suggestBaseFor('http://127.0.0.1:10100/inference/v1'), '');
  assert.equal(suggestBaseFor('http://localhost:11434'), '');
  assert.equal(suggestBaseFor('http://localhost:9999'), '');
  assert.equal(suggestBaseFor(''), '');
});
