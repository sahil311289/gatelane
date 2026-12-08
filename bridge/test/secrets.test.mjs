import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { looksLikeSecretContent, looksLikeSecretPath, scanForSecrets } from '../src/secrets.mjs';

test('the paths that are always secrets are caught', () => {
  for (const path of [
    '.env',
    '.env.local',
    'config/.env.production',
    'certs/server.pem',
    'id_rsa',
    '.ssh/config',
    'service-account.json',
    '.npmrc',
    'telegram_bot_token',
  ]) {
    assert.equal(looksLikeSecretPath(path), true, path);
  }
  for (const path of ['src/app.js', 'README.md', 'docs/environment.md', 'notes.envrc.txt'.replace('.envrc', 'envrc')]) {
    assert.equal(looksLikeSecretPath(path), false, path);
  }
});

test('key-shaped strings in ordinary files are caught', () => {
  assert.equal(looksLikeSecretContent('const key = "sk-or-v1-abcdefghijklmnopqrstuvwx";'), true);
  assert.equal(looksLikeSecretContent('token: ghp_abcdefghijklmnopqrstuvwxyz0123456789'), true);
  assert.equal(looksLikeSecretContent('8123456789:AAHabcdefghijklmnopqrstuvwxyz012345'), true);
  assert.equal(looksLikeSecretContent('-----BEGIN OPENSSH PRIVATE KEY-----'), true);
  assert.equal(looksLikeSecretContent('the quick brown fox'), false);
  assert.equal(looksLikeSecretContent(''), false);
});

test('the scan stops on the first problem and names it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-scan-'));
  await writeFile(join(dir, 'app.js'), 'console.log(1);\n');
  await writeFile(join(dir, 'config.js'), 'const k = "sk-or-v1-abcdefghijklmnopqrstuvwx";\n');

  const clean = await scanForSecrets([{ path: join(dir, 'app.js') }]);
  assert.equal(clean.ok, true);

  const byPath = await scanForSecrets([{ path: join(dir, '.env') }]);
  assert.equal(byPath.ok, false);
  assert.match(byPath.reason, /secret file/);

  const byContent = await scanForSecrets([{ path: join(dir, 'config.js') }]);
  assert.equal(byContent.ok, false);
  assert.match(byContent.path, /config\.js$/);
  assert.match(byContent.reason, /key or token/);
});

test('missing files and big binaries are skipped, not fatal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-scan-'));
  await mkdir(join(dir, 'bin'));
  await writeFile(join(dir, 'big.bin'), Buffer.alloc(2048, 1));
  const result = await scanForSecrets(
    [{ path: join(dir, 'gone.js') }, { path: join(dir, 'big.bin') }],
    { maxBytes: 1024 },
  );
  assert.equal(result.ok, true);
});
