#!/usr/bin/env node
// `make doctor` - checks a setup without changing it. Every failure prints the
// exact fix, because the point is to not spend an evening guessing.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, statfs } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

import { readEnvFile } from '../bridge/src/env.mjs';
import { isGitRepo, queueSections, looksLikeQueue } from '../bridge/src/detect.mjs';
import { queuePushEnabled } from '../bridge/src/git.mjs';
import { workRepos } from '../bridge/src/repo.mjs';
import { checkLocalModel, checkOpenRouter, getMe, normalizeBaseUrl } from '../bridge/src/probe.mjs';
import { engineForUrl } from '../bridge/src/local.mjs';
import { localServiceStatus } from '../bridge/src/local-service.mjs';
import { normalizeReasoning, REASONING_LEVELS } from '../bridge/src/reasoning.mjs';
import { checkComputerUse, checkComputerUsePermissions, computerUseEnabled } from '../bridge/src/computer-use-setup.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function which(name) {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  const out = spawnSync(probe, [name], { encoding: 'utf8' });
  return out.status === 0 ? String(out.stdout).split('\n')[0].trim() : '';
}

export async function doctor({ envPath = join(ROOT, '.env'), fetchImpl = fetch } = {}) {
  const results = [];
  const record = (ok, label, detail = '', fix = '') => {
    results.push({ ok, label, detail, fix });
  };

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  record(nodeMajor >= 20, `node ${process.version}`, '', nodeMajor >= 20 ? '' : 'Install Node 20+ from nodejs.org');

  try {
    const fs = await statfs(ROOT);
    const freeGb = (Number(fs.bavail) * Number(fs.bsize)) / 1e9;
    record(
      freeGb >= 1,
      'free disk space',
      `${freeGb.toFixed(1)} GB`,
      freeGb >= 1 ? '' : 'Free disk space before running agents; a full disk drops state saves and agent writes',
    );
  } catch {
    // a platform without statfs is not a failure
  }

  const preloaded = existsSync(envPath) ? (await readEnvFile(envPath)).values : {};
  const agent = String(preloaded.AGENT_CLI ?? '').trim().toLowerCase() === 'cline' ? 'cline' : 'hermes';
  const agentTool =
    agent === 'hermes'
      ? String(preloaded.HERMES_COMMAND ?? '').trim() || 'hermes'
      : String(preloaded.CLINE_COMMAND ?? '').trim() || 'cline';
  const agentFix = agent === 'hermes' ? 'Install Hermes: https://hermes-agent.nousresearch.com/docs' : 'Install Cline: npm i -g cline';
  for (const [tool, fix] of [
    ['git', 'Install git: https://git-scm.com'],
    [agentTool, agentFix],
  ]) {
    const path = which(tool);
    record(Boolean(path), `${tool} ${path || 'not found'}`, '', path ? '' : fix);
  }

  if (!existsSync(envPath)) {
    record(false, '.env exists', envPath, 'Run make wizard');
    return results;
  }
  record(true, '.env exists', envPath);

  const { values } = await readEnvFile(envPath);

  const voiceOn = !['false', '0', 'no', 'off'].includes(String(values.VOICE_TRANSCRIBE ?? 'true').trim().toLowerCase());
  if (voiceOn) {
    for (const [key, fallback, formula] of [
      ['WHISPER_COMMAND', 'whisper-cli', 'whisper.cpp'],
      ['FFMPEG_COMMAND', 'ffmpeg', 'ffmpeg'],
    ]) {
      const name = String(values[key] || fallback).trim() || fallback;
      const path = which(name);
      record(
        Boolean(path),
        `voice ${fallback} ${path || 'not found'}`,
        '',
        path ? '' : `Install it: brew install ${formula} (or rerun make wizard), or set VOICE_TRANSCRIBE=false`,
      );
    }
  } else {
    record(true, 'voice transcription', 'off');
  }

  const voiceReplyOn = ['true', '1', 'yes', 'on'].includes(String(values.VOICE_REPLY ?? '').trim().toLowerCase());
  if (voiceReplyOn) {
    const fallback = process.platform === 'darwin' ? 'say' : 'espeak-ng';
    const name = String(values.VOICE_TTS_COMMAND || fallback).trim() || fallback;
    const path = which(name);
    record(
      Boolean(path),
      `voice reply ${name} ${path || 'not found'}`,
      '',
      path ? '' : 'Install local text-to-speech (say on macOS, espeak-ng on Linux), or set VOICE_REPLY=false and use "voice on" in chat when it is available',
    );
  }

  const computerUseOn = computerUseEnabled(values);
  if (computerUseOn) {
    const status = checkComputerUse({ hermesCommand: agentTool });
    record(
      status.ok,
      `computer use ${status.installed ? status.version || 'cua-driver' : 'not installed'}`,
      status.installed ? status.path : '',
      status.ok ? '' : 'Run: hermes computer-use install (or rerun make wizard)',
    );
    const perms = checkComputerUsePermissions({ hermesCommand: agentTool });
    if (perms.checked) {
      const detail = `${perms.accessibility === true ? 'accessibility' : 'no accessibility'}, ${perms.screenRecording === true ? 'screen recording' : 'no screen recording'}`;
      record(perms.ok, 'computer use permissions', detail, perms.ok ? '' : 'Run: hermes computer-use permissions grant');
    }
  } else {
    record(true, 'computer use', 'off');
  }

  const token = values.TELEGRAM_BOT_TOKEN ?? '';
  if (!token) {
    record(false, 'TELEGRAM_BOT_TOKEN set', '', 'Run make wizard, step 2');
  } else {
    const me = await getMe(token, { fetchImpl });
    record(me.ok, `bot token ${me.ok ? `@${me.username}` : 'rejected'}`, me.ok ? '' : me.error, me.ok ? '' : 'Check the token with BotFather, then rerun make wizard');
  }

  const chatId = values.TELEGRAM_CHAT_ID ?? '';
  record(/^-?\d+$/.test(chatId), 'TELEGRAM_CHAT_ID is a number', chatId || 'empty', chatId ? '' : 'Run make wizard, step 3');

  const repos = workRepos(values);
  const repo = repos[0] || '';
  let repoOk = false;
  if (repos.length <= 1) {
    repoOk = Boolean(repo) && isGitRepo(repo);
    record(repoOk, 'AGENT_REPO is a git repo', repo || 'empty', repoOk ? '' : 'Run make wizard, step 4, and point it at the repo the agent should work in');
  } else {
    repoOk = true;
    for (const path of repos) {
      const ok = isGitRepo(path);
      if (!ok) repoOk = false;
      record(ok, `work repo ${basename(path)}`, path, ok ? '' : 'Each selected folder has to be a git checkout');
    }
  }

  const queueRepo = values.QUEUE_REPO ?? '';
  if (queueRepo) {
    const queueOk = isGitRepo(queueRepo);
    record(queueOk, 'QUEUE_REPO is a git repo', queueRepo, queueOk ? '' : 'Run make wizard, step 5, or point it at a real clone');
    if (queueOk) {
      const remote = values.GIT_REMOTE || 'origin';
      if (!queuePushEnabled(values)) {
        record(true, 'queue commits', 'stay on this machine');
      } else {
        const probe = spawnSync('git', ['-C', queueRepo, 'remote', 'get-url', remote], { encoding: 'utf8' });
        const url = probe.status === 0 ? String(probe.stdout ?? '').trim() : '';
        record(
          Boolean(url),
          `queue remote ${remote}`,
          url || 'missing',
          url ? '' : 'Re-run make wizard, step 5, and push to origin, or set QUEUE_PUSH=false to keep commits on this machine',
        );
      }
    }
  }
  const queueRoot = queueRepo || repo;

  if (repoOk) {
    const queueName = values.QUEUE_FILE || 'README.md';
    const queuePath = join(queueRoot, queueName);
    if (!existsSync(queuePath)) {
      record(false, `queue file ${queueName}`, 'missing', 'Run make wizard, step 5, to create one');
    } else {
      const text = await readFile(queuePath, 'utf8');
      const ok = looksLikeQueue(text);
      const counts = queueSections(text);
      record(
        ok,
        `queue file ${queueName}`,
        ok
          ? `approved ${counts.approved} · in progress ${counts.inProgress} · done ${counts.done} · backlog ${counts.backlog}`
          : 'missing one of the four sections',
        ok ? '' : 'Add the headings: Approved for Execution, In Progress, Done, Backlog',
      );
      if (counts.inProgress !== null && counts.inProgress > 1) {
        record(false, 'In Progress cap', `${counts.inProgress} tasks open`, 'Keep one task in progress at a time');
      }
    }
  }

  record(Boolean((values.GATE_COMMAND ?? '').trim()), 'GATE_COMMAND set', values.GATE_COMMAND || 'empty', values.GATE_COMMAND ? '' : 'Run make wizard, step 4');

  if (String(values.PR_MODE || '').toLowerCase() === 'true') {
    const ghPath = which('gh');
    record(Boolean(ghPath), `gh ${ghPath || 'not found'}`, '', ghPath ? '' : 'PR_MODE needs the GitHub CLI: https://cli.github.com');
  }

  const order = (values.MODEL_ORDER || 'openrouter').split(',').map((s) => s.trim()).filter(Boolean);
  for (const provider of order) {
    if (provider === 'openrouter') {
      const key = values.OPENROUTER_API_KEY ?? '';
      if (!key) {
        record(false, 'OpenRouter key', 'empty', 'Run make wizard, step 6, or choose the local model');
        continue;
      }
      const check = await checkOpenRouter(key, { fetchImpl });
      record(check.ok, `OpenRouter key ${check.ok ? 'accepted' : 'rejected'}`, check.ok ? check.label || '' : check.error, check.ok ? '' : 'Replace the key at openrouter.ai/keys');
      const cap = String(values.OPENROUTER_KEY_LIMIT ?? '').trim();
      if (check.ok && cap) {
        const live = check.limit == null || check.limit === '' ? null : Number(check.limit);
        const wanted = Number(cap);
        const matches = live != null && !Number.isNaN(live) && live === wanted;
        record(
          matches,
          'OpenRouter key budget',
          matches ? `$${cap}` : live == null ? 'no limit on the key' : `key limit $${live}, .env $${cap}`,
          matches ? '' : `Set the key credit limit to $${cap} at openrouter.ai/keys`,
        );
      }
      // The wizard writes OPENROUTER_CODING_MODEL. OPENROUTER_MODEL is only read
      // so an older .env still passes.
      const codingModel = String(values.OPENROUTER_CODING_MODEL || values.OPENROUTER_MODEL || '').trim();
      record(
        Boolean(codingModel),
        'OpenRouter coding model',
        codingModel || 'empty',
        codingModel ? '' : 'Set OPENROUTER_CODING_MODEL in .env (make wizard, the models step)',
      );
    }
    if (provider === 'local') {
      const base = values.LOCAL_LLM_BASE_URL ?? '';
      if (!base) {
        record(false, 'Local model URL', 'empty', 'Run make wizard, step 6, or start it with make local');
        continue;
      }
      const check = await checkLocalModel(base, values.LOCAL_LLM_MODEL ?? '', { fetchImpl });
      const engine = engineForUrl(base);
      record(
        check.ok,
        `local model at ${normalizeBaseUrl(base)}${engine ? ` (${engine.label})` : ''}`,
        check.ok ? `${check.models.length} model(s)` : check.error,
        check.ok ? '' : `Start the server${engine ? ` (${engine.start})` : ' (make local)'} and check the model name`,
      );
      const service = await localServiceStatus({ engine });
      if (service.installed) {
        record(
          service.running,
          `${engine.label} service`,
          service.running ? `running (${service.label})` : 'installed, not running',
          service.running
            ? ''
            : `Start it again: ${process.platform === 'darwin' ? `launchctl bootstrap gui/$(id -u) ${service.path}` : `systemctl --user enable --now ${service.label}.service`} · log: ${service.logPath}`,
        );
      }
    }
  }

  const source = (values.TASK_SOURCE || 'file').toLowerCase();
  record(['file', 'github', 'jira'].includes(source), 'TASK_SOURCE', source, '');
  if (source === 'github') {
    record(Boolean(values.GITHUB_TOKEN), 'GITHUB_TOKEN set', '', values.GITHUB_TOKEN ? '' : 'Run make wizard, step 6');
    record(/^[\w.-]+\/[\w.-]+$/.test(values.GITHUB_REPO || ''), 'GITHUB_REPO owner/name', values.GITHUB_REPO || 'empty', '');
  }
  if (source === 'jira') {
    record(Boolean(values.JIRA_BASE_URL), 'JIRA_BASE_URL set', values.JIRA_BASE_URL || 'empty', '');
    record(Boolean(values.JIRA_API_TOKEN), 'JIRA_API_TOKEN set', '', values.JIRA_API_TOKEN ? '' : 'Run make wizard, step 6');
  }

  const timeoutRaw = String(values.TASK_TIMEOUT_MINUTES ?? '').trim();
  record(
    !timeoutRaw || /^\d+$/.test(timeoutRaw),
    'TASK_TIMEOUT_MINUTES',
    Number(timeoutRaw) > 0 ? `${timeoutRaw} min` : 'no limit (runs until done)',
    !timeoutRaw || /^\d+$/.test(timeoutRaw) ? '' : 'A whole number of minutes, or 0 for no limit',
  );

  const effort = String(values.REASONING_EFFORT ?? '').trim().toLowerCase();
  record(
    !effort || REASONING_LEVELS.includes(effort),
    'REASONING_EFFORT',
    effort || `${normalizeReasoning('')} (default)`,
    !effort || REASONING_LEVELS.includes(effort) ? '' : `Use one of ${REASONING_LEVELS.join(', ')}`,
  );

  const turns = String(values.SESSION_MAX_TURNS ?? '').trim();
  record(
    !turns || /^\d+$/.test(turns),
    'SESSION_MAX_TURNS',
    turns || '25 (default)',
    !turns || /^\d+$/.test(turns) ? '' : 'A whole number (0 turns rotation off)',
  );

  const maxInput = String(values.SESSION_MAX_INPUT_TOKENS ?? '').trim();
  record(
    !maxInput || /^\d+$/.test(maxInput),
    'SESSION_MAX_INPUT_TOKENS',
    maxInput || '100000 (default)',
    !maxInput || /^\d+$/.test(maxInput) ? '' : 'A whole number (0 turns the cap off)',
  );

  const maxOutput = String(values.CHAT_MAX_OUTPUT_TOKENS ?? '').trim();
  record(
    !maxOutput || /^\d+$/.test(maxOutput),
    'CHAT_MAX_OUTPUT_TOKENS',
    maxOutput || '16000 (default)',
    !maxOutput || /^\d+$/.test(maxOutput) ? '' : 'A whole number (0 = model default)',
  );

  const cliOutput = String(values.CLI_MAX_OUTPUT_TOKENS ?? '').trim();
  record(
    !cliOutput || /^\d+$/.test(cliOutput),
    'CLI_MAX_OUTPUT_TOKENS',
    cliOutput || `${values.CHAT_MAX_OUTPUT_TOKENS || '16000'} (from chat cap)`,
    !cliOutput || /^\d+$/.test(cliOutput) ? '' : 'A whole number (0 = model default)',
  );

  for (const key of ['CHAT_COMPACTION_STRATEGY', 'CLINE_COMPACTION']) {
    const value = String(values[key] ?? '').trim().toLowerCase();
    const ok = !value || ['basic', 'agentic', 'off'].includes(value);
    record(ok, key, value || 'basic (default)', ok ? '' : 'Use basic, agentic or off');
  }

  const resumeCooldown = String(values.RESUME_COOLDOWN_MINUTES ?? '').trim();
  record(
    !resumeCooldown || /^\d+$/.test(resumeCooldown),
    'RESUME_COOLDOWN_MINUTES',
    resumeCooldown || '180 (default)',
    !resumeCooldown || /^\d+$/.test(resumeCooldown) ? '' : 'A whole number (0 always resumes)',
  );

  return results;
}

function print(list) {
  let failures = 0;
  for (const item of list) {
    if (!item.ok) failures += 1;
    const mark = item.ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
    console.log(`  ${mark} ${item.label}${item.detail ? ` - ${item.detail}` : ''}`);
    if (!item.ok && item.fix) console.log(`      fix: ${item.fix}`);
  }
  console.log('');
  console.log(failures === 0 ? '  Everything checks out.' : `  ${failures} thing${failures === 1 ? '' : 's'} to fix above.`);
  return failures;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  console.log('\n  Gatelane doctor\n');
  const list = await doctor({ envPath: process.env.GATELANE_ENV || join(ROOT, '.env') });
  process.exitCode = print(list) === 0 ? 0 : 1;
}
