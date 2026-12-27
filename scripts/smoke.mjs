#!/usr/bin/env node
// `make smoke` - the whole loop, end to end, with no network and no real bot:
// a fake Telegram server, a throwaway git repo with a bare remote, and a fake
// `cline` that edits a file. It proves queue -> agent -> gate -> commit -> push ->
// reply -> ship -> merge, the same code paths a real run takes.

import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { createBridge } from '../bridge/src/bridge.mjs';
import { createGit } from '../bridge/src/git.mjs';
import { createTelegram } from '../bridge/src/telegram.mjs';

const QUEUE = `# Tasks

### Approved for Execution

1. **Add a greeting file.** Write hello.txt with a greeting.

### In Progress

Nothing in progress.

### Done

### Backlog
`;

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function fileAt(cwd, spec) {
  const result = spawnSync('git', ['show', spec], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return result.status === 0 ? result.stdout : '';
}

// A fake Telegram: getMe, getUpdates (scripted messages) and sendMessage.
function fakeTelegram(messages) {
  const sent = [];
  let nextId = 1;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const method = req.url.split('/').pop();
      const reply = (payload) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (method === 'getMe') return reply({ ok: true, result: { username: 'smoke_bot' } });
      if (method === 'sendMessage') {
        sent.push(JSON.parse(body).text);
        return reply({ ok: true, result: { message_id: sent.length } });
      }
      if (method === 'getUpdates') {
        const next = messages.splice(0, 1);
        return reply({
          ok: true,
          result: next.map((text) => {
            const id = nextId++;
            return {
              update_id: id,
              message: { message_id: id, chat: { id: 4242, type: 'private' }, text, date: 1 },
            };
          }),
        });
      }
      return reply({ ok: false, description: `unknown method ${method}` });
    });
  });
  return { server, sent };
}

async function runSingle() {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-smoke-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  await mkdir(repo);

  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'smoke@example.com']);
  git(repo, ['config', 'user.name', 'Smoke']);
  await writeFile(join(repo, 'QUEUE.md'), QUEUE);
  await writeFile(join(repo, '.clinerules'), '- never commit to main\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(root, ['init', '-q', '--bare', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', '-u', 'origin', 'main']);

  // A fake agent: writes the file the task asks for, reports like cline does.
  const agent = join(root, 'fake-cline');
  await writeFile(
    agent,
    '#!/usr/bin/env node\n' +
      "const fs = require('node:fs');\n" +
      "fs.writeFileSync('hello.txt', 'hello from the smoke test\\n');\n" +
      "console.log(JSON.stringify({ type: 'say', text: 'wrote hello.txt' }));\n" +
      'process.exit(0);\n',
  );
  await chmod(agent, 0o755);

  const messages = ['status', 'start next'];
  const { server, sent } = fakeTelegram(messages);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const values = {
    AGENT_CLI: 'cline',
    TELEGRAM_BOT_TOKEN: 'smoke:token',
    TELEGRAM_CHAT_ID: '4242',
    AGENT_REPO: repo,
    QUEUE_REPO: '',
    QUEUE_FILE: 'QUEUE.md',
    GATE_COMMAND: 'test -f hello.txt',
    BRANCH_PREFIX: 'agent/',
    GIT_BASE_BRANCH: 'main',
    GIT_REMOTE: 'origin',
    MAX_CONCURRENT_TASKS: '1',
    REQUIRE_GATE: 'true',
    MERGE_REQUIRES_APPROVAL: 'true',
    CONVENTIONAL_COMMITS: 'true',
    TASK_TIMEOUT_MINUTES: '3',
    CLINE_COMMAND: agent,
    SORT_TIME: '23:59',
    MODEL_ORDER: 'openrouter',
  };

  const bridge = createBridge({
    values,
    telegram: createTelegram({
      token: values.TELEGRAM_BOT_TOKEN,
      chatId: values.TELEGRAM_CHAT_ID,
      apiBase: `http://127.0.0.1:${port}`,
    }),
    llm: { chat: async () => ({ ok: true, text: '1', model: 'smoke' }) },
    git: createGit({ cwd: repo }),
    source: null,
    log: () => {},
  });

  // A task start is answered immediately and runs in the background now, so wait
  // for the finish message before asking to ship it.
  for (let i = 0; i < 3; i += 1) await bridge.poll({ timeoutSeconds: 1 });
  const deadline = Date.now() + 15_000;
  while (!sent.some((m) => /Finished: /.test(m)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  messages.push('ship it');
  for (let i = 0; i < 3; i += 1) await bridge.poll({ timeoutSeconds: 1 });
  server.close();

  const queueAfter = await readFile(join(repo, 'QUEUE.md'), 'utf8');
  const log = git(repo, ['log', '--oneline', '--all']);
  const branches = git(repo, ['branch', '-a']);
  const agentOnMain = fileAt(repo, 'main:hello.txt');
  const proofDir = join(repo, '.gatelane', 'proofs');
  const proofFiles = await readdir(proofDir).catch(() => []);
  const proof = proofFiles.length
    ? await readFile(join(proofDir, proofFiles[0]), 'utf8').catch(() => '')
    : '';

  const checks = [
    ['the bot answered status', sent.some((m) => /approved 1/.test(m))],
    ['the task ran', sent.some((m) => /Finished: /.test(m))],
    ['the gate passed', sent.some((m) => /Gate passed/.test(m))],
    ['a proof card was saved', /## Gatelane proof/.test(proof) && /hello\.txt/.test(proof) && /test -f hello\.txt/.test(proof)],
    ['the branch was pushed', /agent\/add-a-greeting-file/.test(branches)],
    ['the task is in Done', /Done \d{4}-\d{2}-\d{2}: merged `agent\/add-a-greeting-file/.test(queueAfter)],
    ['in progress is clear', /Nothing in progress\./.test(queueAfter)],
    ['the work landed on main', /hello from the smoke test/.test(agentOnMain)],
    ['the history has the merge', /Merge agent\/add-a-greeting-file/.test(log)],
    ['every reply is reported', ['approved 1', 'On it:', 'Finished: ', 'Gate passed', 'Shipped.'].every((text) => sent.some((m) => m.includes(text)))],
  ];

  let failures = 0;
  for (const [name, ok] of checks) {
    if (!ok) failures += 1;
    console.log(`  ${ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${name}`);
  }
  console.log('');
  if (failures) {
    console.log('  --- what the bot said ---');
    for (const message of sent) console.log(`  > ${message.split('\n')[0]}`);
    console.log(`  ${failures} check(s) failed. The repo is at ${repo}`);
  } else {
    console.log('  End to end: queue, agent, gate, commit, push, ship, merge. All good.');
  }
  return failures;
}

// Wizard -> doctor -> bridge, with two real checkouts. The agent edits only one.
async function runMulti() {
  console.log('\n  Several repos\n');
  const root = await mkdtemp(join(tmpdir(), 'gatelane-smoke-multi-'));
  const work = join(root, 'work');
  const alpha = join(work, 'alpha');
  const beta = join(work, 'beta');
  const notes = join(work, 'notes');
  await mkdir(work);
  for (const [dir, slug] of [
    [alpha, 'acme/alpha'],
    [beta, 'acme/beta'],
    [notes, ''],
  ]) {
    await mkdir(dir);
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 'smoke@example.com']);
    git(dir, ['config', 'user.name', 'Smoke']);
    await writeFile(join(dir, 'README.md'), `# ${dir.split('/').pop()}\n`);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    if (slug) git(dir, ['remote', 'add', 'origin', `https://github.com/${slug}.git`]);
  }

  // CI has no Cline install. A stub on PATH is enough for the wizard and doctor;
  // the task itself runs the fake agent written below.
  const bin = join(root, 'bin');
  await mkdir(bin);
  const stub = join(bin, 'cline');
  await writeFile(stub, '#!/bin/sh\nexit 0\n');
  await chmod(stub, 0o755);
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ''}`;

  const { inspectWorkPath } = await import('../bridge/src/repo.mjs');
  const direct = inspectWorkPath('./alpha', work);
  const folder = inspectWorkPath('work', root);
  const discovery = [
    ['a relative checkout is that GitHub repo', direct.kind === 'repo' && direct.path === alpha && direct.remote?.slug === 'acme/alpha'],
    ['a folder lists only the GitHub repos', folder.kind === 'directory' && folder.repos.map((repo) => repo.name).join(',') === 'alpha,beta'],
  ];

  const { runWizard } = await import('./wizard.mjs');
  const envPath = join(root, '.env');
  const wizard = await runWizard({
    seatDir: join(root, 'seat'),
    prompter: scripted([
      ['Which agent CLI should Gatelane run?', 'cline'],
      ['Token', '123:abc'],
      ['Path to the work repo', 'work'],
      ['GitHub repos in this folder', [alpha, beta]],
      ['Where should queue commits go?', 'local'],
      ['Where should the thinking happen', 'openrouter'],
      ['OpenRouter API key', 'sk-or-testkey'],
    ]),
    fetchImpl: fakeFetch(),
    envPath,
    cwd: root,
  });
  const values = wizard.values ?? {};
  discovery.push(
    ['the wizard saved both repos', wizard.written && values.AGENT_WORKSPACE === work && values.AGENT_REPOS === `${alpha}|${beta}`],
    ['a non-GitHub repo was not offered', wizard.written && !String(values.AGENT_REPOS ?? '').includes(notes)],
  );
  if (!wizard.written || !values.QUEUE_REPO) {
    for (const [name, ok] of discovery) console.log(`  ${ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${name}`);
    console.log(`  wizard stopped: ${wizard.reason || 'no queue repo'}`);
    return discovery.filter(([, ok]) => !ok).length || 1;
  }

  const queueFile = join(values.QUEUE_REPO, values.QUEUE_FILE || 'QUEUE.md');
  await writeFile(queueFile, QUEUE);
  const { doctor } = await import('./doctor.mjs');
  const report = await doctor({ envPath, fetchImpl: fakeFetch() });
  const doctorFailures = report.filter((item) => !item.ok);
  discovery.push(['doctor accepts the saved setup', doctorFailures.length === 0]);

  for (const repo of [alpha, beta]) {
    const bare = join(root, `${repo.split('/').pop()}.git`);
    git(root, ['init', '-q', '--bare', bare]);
    git(repo, ['remote', 'set-url', 'origin', bare]);
    git(repo, ['push', '-q', '-u', 'origin', 'main']);
  }

  const agent = join(root, 'fake-cline');
  await writeFile(
    agent,
    '#!/usr/bin/env node\n' +
      "const fs = require('node:fs');\n" +
      "fs.mkdirSync('alpha', { recursive: true });\n" +
      "fs.writeFileSync('alpha/hello.txt', 'hello from alpha\\n');\n" +
      "console.log('wrote alpha/hello.txt');\n",
  );
  await chmod(agent, 0o755);

  values.CLINE_COMMAND = agent;
  values.GATE_COMMAND = 'test -f hello.txt';
  values.GATE_BY_REPO = JSON.stringify({ [alpha]: 'test -f hello.txt', [beta]: 'true' });
  values.TASK_TIMEOUT_MINUTES = '1';
  values.SORT_TIME = '23:59';

  const messages = ['status', 'start next'];
  const { server, sent } = fakeTelegram(messages);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const { createBridge } = await import('../bridge/src/bridge.mjs');
  const { createWorkspaceGit } = await import('../bridge/src/workspace.mjs');
  const { createTelegram } = await import('../bridge/src/telegram.mjs');
  const bridge = createBridge({
    values,
    telegram: createTelegram({
      token: values.TELEGRAM_BOT_TOKEN,
      chatId: values.TELEGRAM_CHAT_ID,
      apiBase: `http://127.0.0.1:${port}`,
    }),
    llm: { chat: async () => ({ ok: true, text: '1', model: 'smoke' }) },
    git: createWorkspaceGit({ values }),
    source: null,
    log: () => {},
  });
  for (let i = 0; i < 3; i += 1) await bridge.poll({ timeoutSeconds: 1 });
  const deadline = Date.now() + 15_000;
  while (!sent.some((message) => /Finished: /.test(message)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  messages.push('ship it');
  for (let i = 0; i < 3; i += 1) await bridge.poll({ timeoutSeconds: 1 });
  server.close();

  const queueAfter = await readFile(queueFile, 'utf8');
  const alphaFile = fileAt(alpha, 'main:hello.txt');
  const betaFile = fileAt(beta, 'main:hello.txt');
  const betaBranch = git(beta, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const betaTask = git(beta, ['branch', '--list', 'agent/*']).trim();

  const checks = [
    ...discovery,
    ['the bot answered status', sent.some((message) => /approved 1/.test(message))],
    ['the task ran in alpha only', sent.some((message) => /Finished: /.test(message) && / in alpha/.test(message))],
    ['alpha\'s gate passed', sent.some((message) => /alpha: passed \(test -f hello.txt\)/.test(message))],
    ['the greeting landed on alpha\'s main', /hello from alpha/.test(alphaFile)],
    ['beta was not changed', betaFile === ''],
    ['beta is back on main', betaBranch === 'main' && betaTask === ''],
    ['the task is in Done', /Done \d{4}-\d{2}-\d{2}: merged `agent\//.test(queueAfter)],
  ];

  let failures = 0;
  for (const [name, ok] of checks) {
    if (!ok) failures += 1;
    console.log(`  ${ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${name}`);
  }
  console.log('');
  if (failures) {
    console.log('  --- what the bot said ---');
    for (const message of sent) console.log(`  > ${message.split('\n')[0]}`);
    if (doctorFailures.length) {
      console.log('  --- doctor ---');
      for (const item of doctorFailures) console.log(`  > ${item.label}: ${item.detail} (${item.fix})`);
    }
    console.log(`  ${failures} check(s) failed. The folder is at ${root}`);
  } else {
    console.log('  End to end: two GitHub checkouts, one task, only the repo that changed is shipped.');
  }
  return failures;
}

function scripted(answers) {
  const answerFor = (label) => {
    for (const [match, value] of answers) {
      if (label.includes(match)) return value;
    }
    return undefined;
  };
  return {
    close() {},
    line() {},
    blank() {},
    step() {},
    info() {},
    ok() {},
    warn() {},
    fail() {},
    async ask(label, { defaultValue = '' } = {}) {
      const value = answerFor(label);
      return value === undefined ? defaultValue : value;
    },
    async secret(label) {
      const value = answerFor(label);
      if (value === undefined) throw new Error(`unexpected secret prompt: ${label}`);
      return value;
    },
    async choice(label, options, { defaultValue } = {}) {
      const value = answerFor(label);
      return value === undefined ? (defaultValue ?? options[0].value) : value;
    },
    async chooseMany(label, options, { defaultValues = [] } = {}) {
      const value = answerFor(label);
      if (value === undefined) return defaultValues.length ? defaultValues : options.map((option) => option.value);
      const wanted = Array.isArray(value) ? value : [value];
      return options.filter((option) => wanted.includes(option.value)).map((option) => option.value);
    },
    async yesNo(label, { defaultValue = true } = {}) {
      const value = answerFor(label);
      return value === undefined ? defaultValue : value;
    },
    async confirm() {
      return true;
    },
  };
}

function fakeFetch() {
  return async (url) => {
    const string = String(url);
    const respond = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    });
    if (string.includes('getMe')) return respond({ ok: true, result: { username: 'smoke_bot', first_name: 'Smoke' } });
    if (string.includes('getUpdates')) {
      return respond({ ok: true, result: [{ update_id: 1, message: { chat: { id: 4242, type: 'private', first_name: 'Sam' } } }] });
    }
    if (string.includes('/key')) return respond({ data: { label: 'smoke' } });
    if (string.includes('/models')) return respond({ data: [{ id: 'deepseek/deepseek-v4.1-flash-1017' }] });
    if (string.includes('/v1/free')) {
      return respond({ ok: true, free: true, allowedExtra: 0, maxBridges: 1, usedExtra: 0, blocked: false });
    }
    return respond({}, 404);
  };
}

async function runModelSyncSmoke() {
  console.log('\n  Daily best-model sync\n');
  const root = await mkdtemp(join(tmpdir(), 'gatelane-smoke-models-'));
  const home = join(root, 'home');
  const queue = join(root, 'queue');
  await mkdir(queue, { recursive: true });
  const freeEnv = join(root, '.env');
  const paidEnv = join(home, '.config', 'gatelane', 'bridges', 'smoke1', '.env');
  await mkdir(dirname(paidEnv), { recursive: true });
  const { writeEnvFile, readEnvFile } = await import('../bridge/src/env.mjs');
  const { runModelSync } = await import('../bridge/src/model-sync.mjs');
  const values = {
    QUEUE_REPO: queue,
    AGENT_REPO: queue,
    OPENROUTER_CODING_MODEL: 'old/model',
    OPENROUTER_SORT_MODEL: 'old/model',
    AUTO_MODEL_SYNC: 'true',
    MODEL_SYNC_TIME: '03:00',
  };
  await writeEnvFile(freeEnv, values, []);
  await writeEnvFile(paidEnv, { ...values, AGENT_REPO: '/other' }, []);

  const respond = (body, status = 200) => ({ ok: status === 200, status, text: async () => body });
  const ld = JSON.stringify({
    '@type': 'ItemList',
    name: 'Top LLMs by weekly token usage on OpenRouter',
    itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Smoke Top', item: 'https://openrouter.ai/smoke/top-model' }],
  });
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes('openrouter.ai/rankings')) return respond(`<script type="application/ld+json">${ld}</script>`);
    if (target.includes('/api/v1/models')) {
      return respond(JSON.stringify({ data: [{ id: 'smoke/top-model' }] }));
    }
    return respond('', 404);
  };
  const calls = [];
  const result = await runModelSync({
    values,
    envPath: freeEnv,
    queueRoot: queue,
    home,
    configEnv: {},
    now: new Date(2026, 11, 27, 3, 1),
    fetchImpl,
    runCommand: (command, args) => {
      calls.push([command, ...args]);
      return { status: 0 };
    },
  });
  const free = (await readEnvFile(freeEnv)).values;
  const paid = (await readEnvFile(paidEnv)).values;
  const second = await runModelSync({
    values,
    envPath: freeEnv,
    queueRoot: queue,
    home,
    configEnv: {},
    now: new Date(2026, 11, 27, 4, 0),
    fetchImpl,
    runCommand: () => ({ status: 0 }),
  });
  const badFetch = await runModelSync({
    values: { ...values, QUEUE_REPO: join(root, 'q2') },
    envPath: join(root, 'missing.env'),
    queueRoot: queue,
    home,
    configEnv: {},
    force: true,
    now: new Date(2026, 11, 27, 5, 0),
    fetchImpl: async () => respond('down', 503),
    runCommand: () => ({ status: 0 }),
  });
  const checks = [
    ['the #1 model was read and chosen', result.ok && result.model === 'smoke/top-model'],
    ['the free bridge env switched coding and sorting', free.OPENROUTER_CODING_MODEL === 'smoke/top-model' && free.OPENROUTER_SORT_MODEL === 'smoke/top-model'],
    ['the paid bridge env switched too', paid.OPENROUTER_CODING_MODEL === 'smoke/top-model' && paid.OPENROUTER_SORT_MODEL === 'smoke/top-model'],
    ['Hermes model.default was set', calls.some((row) => row.join(' ').includes('config set model.default smoke/top-model'))],
    ['a second run the same day is skipped', second.ok && second.skipped],
    ['a failed ranking read does not change the model', !badFetch.ok && free.OPENROUTER_CODING_MODEL === 'smoke/top-model'],
  ];
  let failures = 0;
  for (const [name, ok] of checks) {
    if (!ok) failures += 1;
    console.log(`  ${ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${name}`);
  }
  console.log('');
  if (!failures) console.log('  End to end: rankings -> model -> every bridge env, Cline and Hermes; failure changes nothing.');
  return failures;
}

async function main() {
  const single = await runSingle();
  const multi = await runMulti();
  const models = await runModelSyncSmoke();
  if (single || multi || models) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`smoke failed: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
