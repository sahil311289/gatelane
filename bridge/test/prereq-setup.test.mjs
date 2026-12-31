import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runWizard } from '../../scripts/wizard.mjs';
import { readEnvFile, writeEnvFile } from '../src/env.mjs';
import {
  CLINE_NPM_PACKAGE,
  HERMES_INSTALL_COMMAND,
  ensurePrerequisites,
  missingPrerequisites,
  prereqInstallPlan,
} from '../src/prereq-setup.mjs';

function scripted(answers = []) {
  const asked = [];
  const answerFor = (label) => {
    for (const [match, value] of answers) if (label.includes(match)) return value;
    return undefined;
  };
  return {
    asked,
    close() {},
    line() {},
    blank() {},
    step() {},
    info(message) { if (message) asked.push(`info:${message}`); },
    ok(message) { if (message) asked.push(`ok:${message}`); },
    warn(message) { if (message) asked.push(`warn:${message}`); },
    fail(message) { if (message) asked.push(`fail:${message}`); },
    async ask(label, { defaultValue = '' } = {}) { return answerFor(label) ?? defaultValue; },
    async secret(label) { return answerFor(label) ?? ''; },
    async chooseMany(label, options) { return answerFor(label) ?? options.map((o) => o.value); },
    async choice(label, options, { defaultValue } = {}) { return answerFor(label) ?? defaultValue ?? options[0].value; },
    async yesNo(label, { defaultValue = true } = {}) {
      const value = answerFor(label);
      return value === undefined ? defaultValue : value;
    },
    async confirm() { return true; },
  };
}

test('prereqInstallPlan picks brew for git and the installer script for Hermes', () => {
  const plans = prereqInstallPlan({
    missing: ['git', 'hermes'],
    agentBackend: 'hermes',
    brewPath: '/opt/homebrew/bin/brew',
  });
  assert.equal(plans[0].command, '/opt/homebrew/bin/brew');
  assert.deepEqual(plans[0].args, ['install', 'git']);
  assert.equal(plans[1].command, 'bash');
  assert.deepEqual(plans[1].args, ['-lc', HERMES_INSTALL_COMMAND]);
});

test('prereqInstallPlan installs Cline with npm when available, brew otherwise', () => {
  const withNpm = prereqInstallPlan({
    missing: ['cline'],
    agentBackend: 'cline',
    npmPath: '/usr/local/bin/npm',
    brewPath: '/opt/homebrew/bin/brew',
  });
  assert.equal(withNpm[0].command, '/usr/local/bin/npm');
  assert.deepEqual(withNpm[0].args, ['install', '-g', CLINE_NPM_PACKAGE]);

  const withBrew = prereqInstallPlan({
    missing: ['cline'],
    agentBackend: 'cline',
    brewPath: '/opt/homebrew/bin/brew',
  });
  assert.deepEqual(withBrew[0].args, ['install', 'cline']);
});

test('prereqInstallPlan reports a manual command when nothing can install git', () => {
  const plans = prereqInstallPlan({ missing: ['git'], brewPath: '', platform: 'linux' });
  assert.equal(plans[0].installable, false);
  assert.match(plans[0].manual, /apt-get install -y git/);
});

test('ensurePrerequisites installs missing git and Hermes and verifies they are on PATH', async () => {
  const present = new Set();
  const calls = [];
  const locate = (name) => {
    if (name === 'brew') return '/opt/homebrew/bin/brew';
    return present.has(name) ? `/usr/local/bin/${name}` : '';
  };
  const runCommand = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'bash') return { status: 1, stdout: '', stderr: '' };
    if (cmd.endsWith('brew')) {
      present.add('git');
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const installImpl = async ({ plan }) => {
    if (plan.name === 'git') present.add('git');
    if (plan.name === 'hermes') present.add('hermes');
    return { status: 0, stdout: '', stderr: '' };
  };
  const prompter = scripted();
  const result = await ensurePrerequisites({
    agentBackend: 'hermes',
    prompter,
    find: locate,
    runCommand,
    installImpl,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.installed, ['git', 'hermes']);
  assert.deepEqual(result.missing, []);
  assert.equal(calls.length, 0, 'injected installer is used instead of runCommand');
  assert.match(prompter.asked.join('\n'), /Running brew install git/);
  assert.match(prompter.asked.join('\n'), /Running curl -fsSL/);
});

test('ensurePrerequisites uses the Hermes install command through bash', async () => {
  const calls = [];
  const present = new Set(['git']);
  const locate = (name) => (present.has(name) ? `/usr/local/bin/${name}` : '');
  const result = await ensurePrerequisites({
    agentBackend: 'hermes',
    prompter: scripted(),
    find: (name) => locate(name) || (name === 'brew' ? '' : ''),
    runCommand: (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'bash' && args[1].includes('curl')) {
        present.add('hermes');
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0], ['bash', ['-lc', HERMES_INSTALL_COMMAND]]);
});

test('ensurePrerequisites does not run anything when the user declines', async () => {
  const prompter = scripted([['Install the missing tools now', false]]);
  const result = await ensurePrerequisites({
    agentBackend: 'hermes',
    prompter,
    find: (name) => (name === 'git' ? '/usr/bin/git' : name === 'brew' ? '/opt/homebrew/bin/brew' : ''),
    runCommand: () => assert.fail('no install command should run'),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'declined');
  assert.deepEqual(result.missing, ['hermes']);
  assert.match(prompter.asked.join('\n'), /Install them later: curl -fsSL/);
});

test('missingPrerequisites checks git and the selected agent only', () => {
  const have = new Set(['git']);
  assert.deepEqual(missingPrerequisites({ agentBackend: 'cline', locate: (n) => (have.has(n) ? n : '') }), ['cline']);
  assert.deepEqual(missingPrerequisites({ agentBackend: 'hermes', locate: (n) => (have.has(n) ? n : '') }), ['hermes']);
});

test('the wizard installs missing prerequisites during setup before asking for the token', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'gatelane-repo-'));
  const repo = join(repoDir, 'repo');
  await mkdir(repo, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const seatDir = join(home, 'seat');
  await mkdir(seatDir, { recursive: true });
  let gitInstalled = false;
  const installs = [];
  const runCommand = (cmd, args, opts = {}) => {
    if (cmd === 'which' || cmd === 'where') {
      const name = args[0];
      if (name === 'git') {
        return gitInstalled
          ? { status: 0, stdout: '/opt/homebrew/bin/git\n', stderr: '' }
          : { status: 1, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: `/usr/bin/${name}\n`, stderr: '' };
    }
    if (String(cmd).endsWith('brew') && args[0] === 'install') {
      installs.push(args);
      gitInstalled = true;
      return { status: 0, stdout: '', stderr: '' };
    }
    return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
  };
  const fetchImpl = async (url) => {
    const text = String(url);
    const respond = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    });
    if (text.includes('api.telegram.org')) return respond({ ok: true, result: [] });
    if (text.includes('/v1/free')) return respond({ ok: true, free: true, allowedExtra: 0, maxBridges: 1, blocked: false });
    if (text.includes('openrouter.ai/rankings')) return respond({});
    if (text.includes('openrouter.ai/api/v1/key')) return respond({ data: { label: 'mine' } });
    if (text.includes('openrouter.ai/api/v1/models')) {
      return respond({ data: [{ id: 'anthropic/claude-sonnet-4.5' }, { id: 'deepseek/deepseek-v4.1-flash-1214' }] });
    }
    if (text.includes('/models')) return respond({ data: [] });
    return respond({}, 404);
  };
  await writeEnvFile(
    envPath,
    {
      TELEGRAM_BOT_TOKEN: '123:kept',
      TELEGRAM_CHAT_ID: '99',
      AGENT_REPO: repo,
      QUEUE_FILE: 'README.md',
      GATE_COMMAND: 'npm test',
      OPENROUTER_API_KEY: 'sk-or-kept',
      OPENROUTER_CODING_MODEL: 'openai/gpt-5',
      OPENROUTER_SORT_MODEL: 'openai/gpt-5',
      MODEL_ORDER: 'openrouter',
      TASK_TIMEOUT_MINUTES: '30',
    },
    [],
  );
  await writeFile(
    join(repo, 'README.md'),
    '### Approved for Execution\n1. a\n### In Progress\nNothing in progress.\n### Done\n### Backlog\n',
  );
  const prompter = scripted([]);
  const result = await runWizard({
    prompter,
    fetchImpl,
    envPath,
    seatDir,
    runCommand,
  });
  assert.equal(result.written, true, `wizard wrote env (reason: ${result.reason})`);
  assert.deepEqual(installs[0], ['install', 'git']);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.QUEUE_FILE, 'README.md');
});