#!/usr/bin/env node
// `make smoke` - the whole loop, end to end, with no network and no real bot:
// a fake Telegram server, a throwaway git repo with a bare remote, and a fake
// `cline` that edits a file. It proves queue -> agent -> gate -> commit -> push ->
// reply -> ship -> merge, the same code paths a real run takes.

import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

async function main() {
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
  let agentOnMain = '';
  try {
    agentOnMain = git(repo, ['show', 'main:hello.txt']);
  } catch {
    agentOnMain = '';
  }

  const checks = [
    ['the bot answered status', sent.some((m) => /approved 1/.test(m))],
    ['the task ran', sent.some((m) => /Finished: /.test(m))],
    ['the gate passed', sent.some((m) => /gate: passed/.test(m))],
    ['the branch was pushed', /agent\/add-a-greeting-file/.test(branches)],
    ['the task is in Done', /Done \d{4}-\d{2}-\d{2}: merged `agent\/add-a-greeting-file/.test(queueAfter)],
    ['in progress is clear', /Nothing in progress\./.test(queueAfter)],
    ['the work landed on main', /hello from the smoke test/.test(agentOnMain)],
    ['the history has the merge', /Merge agent\/add-a-greeting-file/.test(log)],
    ['every reply is reported', sent.length >= 6],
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
    process.exitCode = 1;
    return;
  }
  console.log('  End to end: queue, agent, gate, commit, push, ship, merge. All good.');
}

main().catch((error) => {
  console.error(`smoke failed: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
