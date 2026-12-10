import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runWizard as runWizardImpl } from '../../scripts/wizard.mjs';

async function runWizard(opts = {}) {
  const base = opts.home || (opts.envPath ? dirname(opts.envPath) : tmpdir());
  const seatDir = opts.seatDir || join(base, 'seat');
  await mkdir(seatDir, { recursive: true });
  return runWizardImpl({ ...opts, seatDir });
}
import { writeEnvFile } from '../src/env.mjs';
import { tokenMark } from '../src/license.mjs';

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

function scripted(answers, { secretOnce = false } = {}) {
  const calls = [];
  let secrets = 0;
  const answerFor = (label) => {
    for (const [match, value] of answers) {
      if (label.includes(match)) return value;
    }
    return undefined;
  };
  return {
    calls,
    close() {},
    line(text) { calls.push(String(text)); },
    blank() {},
    step() {},
    info() {},
    ok() {},
    warn() {},
    fail(message) { calls.push(`fail:${message}`); },
    async ask() { throw new Error('stop-after-start'); },
    async secret(label) {
      secrets += 1;
      if (secretOnce && secrets > 1) throw new Error('asked-for-token-again');
      const value = answerFor(label);
      if (value === undefined) throw new Error(`unexpected secret prompt: ${label}`);
      return value;
    },
    async chooseMany(_label, options, { defaultValues = [] } = {}) {
      return defaultValues.length ? defaultValues : options.map((option) => option.value);
    },
    async choice(label, _options, { defaultValue } = {}) {
      calls.push(`choice:${label}`);
      const value = answerFor(label);
      return value === undefined ? defaultValue : value;
    },
    async yesNo(_label, { defaultValue = true } = {}) { return defaultValue; },
    async confirm() { return true; },
  };
}

test('a first bridge registers its free token and does not open checkout', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-extra-'));
  const seen = [];
  const prompter = scripted([['Token', '1:new']]);
  await assert.rejects(
    () => runWizard({
      prompter,
      envPath: join(home, '.env'),
      home,
      configEnv: {},
      runCommand: () => ({ status: 0, stdout: '/usr/bin/git\n' }),
      fetchImpl: async (url) => {
        seen.push(String(url));
        if (String(url).includes('getMe')) return jsonResponse({ ok: true, result: { username: 'bot' } });
        if (String(url).includes('/v1/free')) {
          return jsonResponse({ ok: true, free: true, allowedExtra: 0, maxBridges: 1, blocked: false });
        }
        if (String(url).includes('getUpdates')) {
          return jsonResponse({ ok: true, result: [{ update_id: 1, message: { chat: { id: 7 } } }] });
        }
        return jsonResponse({}, 404);
      },
    }),
    /stop-after-start/,
  );
  assert.equal(prompter.calls.some((line) => line.includes('already has a bridge')), false);
  assert.ok(seen.some((url) => url.includes('/v1/free')));
  assert.equal(seen.some((url) => url.includes('/v1/allowance') || url.includes('/v1/checkout')), false);
});

test('a second bridge is not written until a seat is paid', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-extra-'));
  const config = join(home, 'config');
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-repo-'));
  await writeEnvFile(join(home, '.env'), {
    TELEGRAM_BOT_TOKEN: '123:free',
    TELEGRAM_CHAT_ID: '1',
    AGENT_REPO: repo,
    QUEUE_FILE: 'QUEUE.md',
    GATE_COMMAND: 'true',
  }, []);
  const prompter = scripted([['This machine already has a bridge', 'add']]);
  const result = await runWizard({
    prompter,
    envPath: join(home, '.env'),
    home,
    configEnv: { GATELANE_HOME: config },
    licenseUrl: 'https://license.test',
    maxPolls: 1,
    sleep: async () => {},
    fetchImpl: async (url) => {
      const string = String(url);
      if (string.includes('/v1/free')) return jsonResponse({ ok: true, free: true, allowedExtra: 0, maxBridges: 1, blocked: false });
      if (string.includes('/v1/allowance')) return jsonResponse({ ok: true, allowedExtra: 0, maxBridges: 1, blocked: false });
      if (string.includes('/v1/checkout')) {
        return jsonResponse({ ok: true, url: 'https://checkout.stripe.com/c/pay/cs_test', alreadyAllowed: false });
      }
      return jsonResponse({}, 404);
    },
  });
  assert.equal(result.written, false);
  assert.equal(result.reason, 'unpaid');
  assert.ok(prompter.calls.some((line) => line.includes('https://checkout.stripe.com/c/pay/cs_test')));
  await readdir(join(config, 'bridges')).then(() => assert.fail('a bridge directory was created'), () => {});
});

test('a second checkout does not get another free bridge', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-extra-'));
  const seatDir = join(home, 'seat');
  const seen = [];
  let freeMark = '';
  const fetchImpl = async (url, options = {}) => {
    seen.push(String(url));
    if (String(url).includes('getMe')) return jsonResponse({ ok: true, result: { username: 'bot' } });
    if (String(url).includes('/v1/free')) {
      const body = JSON.parse(options.body);
      if (!freeMark) freeMark = body.tokenMark;
      return jsonResponse({
        ok: true,
        free: freeMark === body.tokenMark,
        allowedExtra: 0,
        maxBridges: 1,
        blocked: false,
      });
    }
    return jsonResponse({}, 404);
  };
  const first = scripted([['Token', '1:free']]);
  await assert.rejects(
    () => runWizard({
      prompter: first,
      envPath: join(home, 'one', '.env'),
      home,
      seatDir,
      configEnv: {},
      runCommand: () => ({ status: 0, stdout: '/usr/bin/git\n' }),
      fetchImpl,
    }),
    /stop-after-start/,
  );
  const second = scripted([['Token', '2:other']]);
  const result = await runWizard({
    prompter: second,
    envPath: join(home, 'two', '.env'),
    home,
    seatDir,
    configEnv: {},
    runCommand: () => ({ status: 0, stdout: '/usr/bin/git\n' }),
    fetchImpl,
  });
  assert.equal(result.written, false);
  assert.equal(result.reason, 'free-taken');
  assert.equal(seen.some((url) => url.includes('/v1/allowance') || url.includes('/v1/checkout')), false);
});

test('raising MAX_BRIDGES does not skip the seat', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-extra-'));
  const config = join(home, 'config');
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-repo-'));
  await writeEnvFile(join(home, '.env'), {
    TELEGRAM_BOT_TOKEN: '123:free',
    TELEGRAM_CHAT_ID: '1',
    AGENT_REPO: repo,
    QUEUE_FILE: 'QUEUE.md',
    GATE_COMMAND: 'true',
    MAX_BRIDGES: '5',
  }, []);
  const prompter = scripted([['This machine already has a bridge', 'add']]);
  const seen = [];
  const result = await runWizard({
    prompter,
    envPath: join(home, '.env'),
    home,
    configEnv: { GATELANE_HOME: config },
    licenseUrl: 'https://license.test',
    maxPolls: 1,
    sleep: async () => {},
    fetchImpl: async (url) => {
      const string = String(url);
      seen.push(string);
      if (string.includes('/v1/free')) return jsonResponse({ ok: true, free: true, allowedExtra: 0, maxBridges: 1, blocked: false });
      if (string.includes('/v1/allowance')) return jsonResponse({ ok: true, allowedExtra: 0, maxBridges: 1, blocked: false });
      if (string.includes('/v1/checkout')) {
        return jsonResponse({ ok: true, url: 'https://checkout.stripe.com/c/pay/cs_test', alreadyAllowed: false });
      }
      return jsonResponse({}, 404);
    },
  });
  assert.equal(result.written, false);
  assert.equal(result.reason, 'unpaid');
  assert.ok(seen.some((url) => url.includes('/v1/allowance')));
  assert.equal(prompter.calls.some((line) => line.includes('no checkout needed')), false);
  await readdir(join(config, 'bridges')).then(() => assert.fail('a bridge directory was created'), () => {});
});

test('a paid seat refuses the free bridge bot token', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-extra-'));
  const config = join(home, 'config');
  await writeEnvFile(join(home, '.env'), { TELEGRAM_BOT_TOKEN: '123:free' }, []);
  const prompter = scripted([['This machine already has a bridge', 'add'], ['Token', '123:free']], { secretOnce: true });
  await assert.rejects(
    () => runWizard({
      prompter,
      envPath: join(home, '.env'),
      home,
      configEnv: { GATELANE_HOME: config },
      licenseUrl: 'https://license.test',
      runCommand: () => ({ status: 0, stdout: '/usr/bin/git\n' }),
      fetchImpl: async (url) => {
        const string = String(url);
        if (string.includes('/v1/free')) return jsonResponse({ ok: true, free: true, allowedExtra: 1, maxBridges: 2, blocked: false });
        if (string.includes('/v1/allowance')) return jsonResponse({ ok: true, allowedExtra: 1, maxBridges: 2, blocked: false });
        if (string.includes('getMe')) return jsonResponse({ ok: true, result: { username: 'other' } });
        return jsonResponse({}, 404);
      },
    }),
    /asked-for-token-again/,
  );
  assert.ok(prompter.calls.some((line) => line.includes('already used')));
});

test('a redirected home still counts seats already held', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-extra-'));
  const seatDir = join(home, 'seat');
  const config = join(home, 'config');
  await mkdir(join(seatDir, 'paid-seats'), { recursive: true });
  await writeFile(join(seatDir, 'paid-seats', tokenMark('2:held')), '');
  await writeEnvFile(join(home, '.env'), {
    TELEGRAM_BOT_TOKEN: '123:free',
    TELEGRAM_CHAT_ID: '1',
    MAX_BRIDGES: '5',
  }, []);
  const prompter = scripted([['This machine already has a bridge', 'add']]);
  const result = await runWizard({
    prompter,
    envPath: join(home, '.env'),
    home,
    seatDir,
    configEnv: { GATELANE_HOME: config },
    licenseUrl: 'https://license.test',
    maxPolls: 1,
    sleep: async () => {},
    fetchImpl: async (url) => {
      const string = String(url);
      if (string.includes('/v1/free')) return jsonResponse({ ok: true, free: true, allowedExtra: 1, maxBridges: 2, blocked: false });
      if (string.includes('/v1/allowance')) return jsonResponse({ ok: true, allowedExtra: 1, maxBridges: 2, blocked: false });
      if (string.includes('/v1/checkout')) {
        return jsonResponse({ ok: true, url: 'https://checkout.stripe.com/c/pay/cs_test', alreadyAllowed: false });
      }
      return jsonResponse({}, 404);
    },
  });
  assert.equal(result.written, false);
  assert.equal(result.reason, 'unpaid');
  assert.ok(prompter.calls.some((line) => line.includes('https://checkout.stripe.com/c/pay/cs_test')));
});
