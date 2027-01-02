#!/usr/bin/env node
// `make wizard` - every value Gatelane needs, asked for in order and checked as
// you type, ending in a working .env. Re-runnable: existing answers are offered
// as defaults, so changing one thing does not mean answering everything again.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

import { startBridge } from '../bridge/src/daemon.mjs';
import { ensureBridgeHermesProfile, ensureCronTicker } from '../bridge/src/hermes-profile.mjs';
import { fetchTopModel } from '../bridge/src/model-sync.mjs';
import { prepareEvidenceForBranch } from '../bridge/src/evidence.mjs';
import { ensureHarness, harnessDirFor } from '../bridge/src/harness.mjs';
import {
  CODEGRAPH_PACKAGE,
  codeGraphMcpSettingsPath,
  ensureCodeGraphHermesMcp,
  ensureCodeGraphMcp,
  hasCodeGraphIndex,
  indexCodeGraphRepo,
  installCodeGraph,
  syncCodeGraphRepo,
} from '../bridge/src/codegraph.mjs';
import { engineFor, engineForUrl, LOCAL_ENGINES, suggestBaseFor } from '../bridge/src/local.mjs';
import { installLocalEngineService, waitForEngine } from '../bridge/src/local-service.mjs';
import { ensureLocalModel, startOllamaCompose } from '../bridge/src/local-setup.mjs';
import { maskSecret } from '../bridge/src/secrets.mjs';
import { bridgeEnvPath, ensureInstallId, gatelaneHome, listPaidBridges, newBridgeId } from '../bridge/src/instances.mjs';
import { getAllowance, holdPaidSeat, licenseBase, paidSeatCount, registerFree, rememberFreeMark, seatDirectory, startCheckout } from '../bridge/src/license.mjs';
import { makePrompter, bold, dim, green, red } from '../bridge/src/prompt.mjs';
import { readEnvFile, writeEnvFile, envSummary } from '../bridge/src/env.mjs';
import { REASONING_OPTIONS, reasoningEffort } from '../bridge/src/reasoning.mjs';
import { VOICE_MODEL_MANIFEST_URL, ensureVoiceModel } from '../bridge/src/voice.mjs';
import { ensureVoicePackages } from '../bridge/src/voice-setup.mjs';
import { computerUseEnabled, enableComputerUseToolset, ensureComputerUse } from '../bridge/src/computer-use-setup.mjs';
import { ensurePrerequisites } from '../bridge/src/prereq-setup.mjs';
import {
  detectGateCommand,
  detectLanguages,
  findQueueFile,
  looksLikeQueue,
  queueSections,
  QUEUE_TEMPLATE,
} from '../bridge/src/detect.mjs';
import {
  ensureRepo,
  githubRemote,
  inspectWorkPath,
  joinRepoList,
  parseGateMap,
  parseRepoInput,
  recommendedQueuePath,
  workRepos as savedWorkRepos,
} from '../bridge/src/repo.mjs';
import { ensureQueueRemote, githubCliReady, readRemoteUrl } from '../bridge/src/git.mjs';
import { readRules as readWorkflowRules } from '../bridge/src/rules.mjs';
import {
  checkGithubRepo,
  checkJira,
  checkLocalModel,
  checkOpenRouter,
  getMe,
  listOpenRouterModels,
  waitForChatId,
} from '../bridge/src/probe.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STEPS = 10;

// Fallback only when OpenRouter's rankings cannot be read during setup. The
// default offered in the wizard is the #1 model by weekly tokens from the
// public rankings page, checked against the live model list first.
export const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1214';

export const OPENROUTER_SHORTLIST = [
  { id: DEFAULT_MODEL, hint: 'cheapest per task' },
  { id: 'anthropic/claude-sonnet-4.5', hint: 'strong all-rounder when a task is hard' },
  { id: 'openai/gpt-5', hint: 'long files, careful refactors' },
  { id: 'google/gemini-2.5-pro', hint: 'cheap reasoning, large context' },
  { id: 'qwen/qwen3-coder', hint: 'code-first, good value' },
  { id: 'deepseek/deepseek-chat', hint: 'cheapest usable' },
];

function commandPath(name, runCommand = spawnSync) {
  const which = process.platform === 'win32' ? 'where' : 'which';
  const out = runCommand(which, [name], { encoding: 'utf8' });
  if (out?.status !== 0) return '';
  return String(out.stdout ?? '').split('\n')[0].trim();
}

function commandDetail(result) {
  const text = String(result?.stderr || result?.stdout || result?.error?.message || '').trim();
  return text ? ` (${text.split('\n')[0]})` : '';
}

// Optional: index the work repos with local CodeGraph and wire its MCP server
// into the Cline CLI. Declining leaves the setup exactly as it was; a failed
// index only warns, the agent falls back to grep.
async function offerCodeGraph({ prompter, repos, agentBackend, hermesCommand, runCommand, home, configEnv }) {
  const wanted = await prompter.yesNo('Build a local code-graph index for faster code search (CodeGraph)?', {
    defaultValue: false,
    help: 'Indexes each work repo under .codegraph/ so the agent can query symbols and call paths instead of grepping. Needs npm; local only, no cloud account.',
  });
  if (!wanted) return { asked: true, indexed: [], refreshed: [], settings: '' };

  if (!commandPath('codegraph', runCommand)) {
    const install = await prompter.yesNo(`CodeGraph is not installed. Install ${CODEGRAPH_PACKAGE} with npm now?`, {
      defaultValue: true,
    });
    if (!install) {
      prompter.warn('CodeGraph skipped. Install it with npm i -g @colbymchenry/codegraph, then run make wizard again.');
      return { asked: true, indexed: [], refreshed: [], settings: '' };
    }
    prompter.info('Installing CodeGraph...');
    const installed = installCodeGraph({ runCommand, env: configEnv });
    if (installed?.status !== 0) {
      prompter.fail(`Could not install CodeGraph${commandDetail(installed)}.`);
      return { asked: true, indexed: [], refreshed: [], settings: '', error: 'install-failed' };
    }
    prompter.ok('Installed CodeGraph.');
  }

  const indexed = [];
  const refreshed = [];
  for (const repo of repos) {
    const name = basename(repo);
    if (hasCodeGraphIndex(repo)) {
      prompter.info(`Refreshing ${name} code graph...`);
      const result = syncCodeGraphRepo(repo, { runCommand, env: configEnv });
      if (result?.status === 0) {
        refreshed.push(repo);
        prompter.ok(`${name}: code graph already indexed`);
      } else {
        prompter.warn(`${name}: could not refresh the code graph${commandDetail(result)}; the existing index stays.`);
      }
      continue;
    }
    prompter.info(`Indexing ${name} with CodeGraph...`);
    const result = indexCodeGraphRepo(repo, { runCommand, env: configEnv });
    if (result?.status === 0) {
      indexed.push(repo);
      prompter.ok(`${name}: code graph indexed`);
    } else {
      prompter.warn(`${name}: code graph index failed${commandDetail(result)}. The agent still works with grep.`);
    }
  }

  let settings = '';
  if (agentBackend === 'cline') {
    settings = codeGraphMcpSettingsPath({ home, env: configEnv });
    const wired = await ensureCodeGraphMcp(settings);
    if (wired.ok) prompter.ok(`Cline MCP server ready: ${wired.path}`);
    else prompter.warn(`Could not write Cline MCP settings: ${wired.error}`);
  } else {
    const wired = ensureCodeGraphHermesMcp({
      runCommand,
      command: hermesCommand || 'hermes',
      env: configEnv,
    });
    if (wired.ok) prompter.ok(`Hermes MCP server ready: ${wired.server}`);
    else {
      prompter.warn(`Could not wire the CodeGraph MCP server into Hermes: ${wired.error}`);
      prompter.info('Run `hermes mcp add codegraph --command codegraph --args serve --mcp --no-telemetry` once.');
    }
  }
  return { asked: true, indexed, refreshed, settings };
}

// Point the installed Hermes CLI at the model this bridge was just configured
// with. The API key stays in .env and is passed to the child process at run
// time, so it is never copied into another file.
async function setupHermesAgent({ prompter, values, runCommand }) {
  const command = String(values.HERMES_COMMAND || 'hermes').trim() || 'hermes';
  const order = String(values.MODEL_ORDER || 'openrouter').split(',').map((part) => part.trim()).filter(Boolean);
  const provider = order[0] === 'local' ? '' : values.CLINE_PROVIDER || 'openrouter';
  const model = values.OPENROUTER_CODING_MODEL || values.LOCAL_LLM_MODEL || '';
  const sets = [];
  if (provider) sets.push(['provider', 'model.provider', provider]);
  if (model) sets.push(['model', 'model.default', model]);
  for (const [label, key, value] of sets) {
    let result;
    try {
      result = runCommand(command, ['config', 'set', key, value], { encoding: 'utf8' });
    } catch (error) {
      result = { status: 1, stderr: error?.message ?? String(error) };
    }
    if (result?.status === 0) prompter.ok(`Hermes ${label} set to ${value}.`);
    else {
      const detail = String(result?.stderr || result?.stdout || '').trim();
      prompter.warn(`Could not set Hermes ${key}${detail ? `: ${detail.split('\n')[0]}` : ''}.`);
    }
  }
  if (values.OPENROUTER_API_KEY) {
    prompter.info('The bridge passes OPENROUTER_API_KEY from .env to Hermes on every run.');
  }
}

export async function runWizard({
  prompter,
  fetchImpl = fetch,
  cwd = process.cwd(),
  envPath = join(ROOT, '.env'),
  runCommand = spawnSync,
  sleep,
  log = console.log,
  skipBridgeChoice = false,
  takenTokens = new Set(),
  home = homedir(),
  configEnv = process.env,
  licenseUrl,
  maxPolls = 200,
  seatDir = seatDirectory(),
  installEngineService = installLocalEngineService,
  ensureVoiceModelImpl = ensureVoiceModel,
  // Where the login service is written. Tests point it at a temp folder.
  serviceHome = home,
  engineWaitMs = 90_000,
} = {}) {
  if (!prompter) throw new Error('runWizard needs a prompter');

  const existing = await readEnvFile(envPath);
  const values = { ...existing.values };
  const order = [...existing.order];

  if (!skipBridgeChoice && values.TELEGRAM_BOT_TOKEN) {
    const choice = await prompter.choice(
      'This machine already has a bridge',
      [
        { value: 'edit', label: 'Change this bridge' },
        { value: 'add', label: 'Add another bridge' },
      ],
      { defaultValue: 'edit' },
    );
    if (choice === 'add') {
      return addAnotherBridge({
        prompter, fetchImpl, cwd, runCommand, sleep, log, home, configEnv, licenseUrl, maxPolls,
        freeEnvPath: envPath,
        seatDir,
      });
    }
  }

  prompter.line(bold('\n  Gatelane setup'));
  prompter.line(dim('  Eight questions. Every answer is checked before it is saved.'));
  prompter.line(dim(`  Writing ${envPath}`));

  // 1. tools ---------------------------------------------------------------
  prompter.step(1, STEPS, 'The tools and the agent');
  const savedAgent = String(values.AGENT_CLI ?? '').trim().toLowerCase();
  const agentChoice = await prompter.choice(
    'Which agent CLI should Gatelane run?',
    [
      { value: 'hermes', label: 'Hermes', hint: 'the hermes CLI (hermes-agent.nousresearch.com)' },
      { value: 'cline', label: 'Cline', hint: 'the cline CLI (npm i -g cline)' },
    ],
    { defaultValue: savedAgent === 'cline' ? 'cline' : 'hermes' },
  );
  const agentBackend = agentChoice === 'cline' ? 'cline' : 'hermes';
  values.AGENT_CLI = agentBackend;
  const agentKey = agentBackend === 'hermes' ? 'HERMES_COMMAND' : 'CLINE_COMMAND';
  if (!String(values[agentKey] ?? '').trim()) values[agentKey] = agentBackend;
  const agentBin = String(values[agentKey] || agentBackend).trim();
  const nodeVersion = process.version.replace(/^v/, '');
  const found = {
    node: nodeVersion,
    git: commandPath('git', runCommand),
    agent: commandPath(agentBin, runCommand),
  };
  for (const name of ['node', 'git']) {
    if (found[name]) prompter.ok(name === 'node' ? `node v${nodeVersion}` : `${name} at ${found[name]}`);
    else prompter.fail(`${name} not found on PATH`);
  }
  if (found.agent) prompter.ok(`${agentBackend} at ${found.agent}`);
  else prompter.fail(`${agentBackend} not found on PATH`);
  if (!found.node) {
    prompter.fail('Node 20 or newer is required. Install it from nodejs.org, then run make wizard again.');
    return { written: false, reason: 'node-missing' };
  }
  const missing = [];
  if (!found.git) missing.push('git');
  if (!found.agent) missing.push(agentBackend);
  if (missing.length) {
    const prereq = await ensurePrerequisites({ agentBackend, prompter, runCommand });
    if (!prereq.ok) {
      const goOn = await prompter.yesNo('Continue anyway and fix it later?', { defaultValue: false });
      if (!goOn) return { written: false, reason: `missing:${prereq.missing.join(',')}` };
    }
  }

  if (agentBackend === 'hermes') {
    values.COMPUTER_USE = String(
      await prompter.yesNo('Give the agent control of this computer with CUADriver (Computer Use)?', {
        defaultValue: (values.COMPUTER_USE ?? 'true') !== 'false',
        help: 'Lets the agent see the screen and use the mouse and keyboard in the background. Local and free; installed through Hermes (cua-driver). macOS asks for Accessibility and Screen Recording.',
      }),
    );
    if (values.COMPUTER_USE === 'true') {
      const cua = await ensureComputerUse({
        prompter,
        runCommand,
        hermesCommand: agentBin,
        env: configEnv,
      });
      if (!cua.ok) {
        values.COMPUTER_USE = 'false';
        if (cua.reason !== 'unsupported') {
          prompter.info('Computer Use turned off for now; run make wizard again once CUADriver is installed.');
        }
      }
    }
  } else {
    values.COMPUTER_USE = 'false';
    prompter.info('Computer Use is a Hermes tool; skipped because Cline is the agent.');
  }

  // 2. bot token -----------------------------------------------------------
  prompter.step(2, STEPS, 'Telegram bot token');
  prompter.info('BotFather in Telegram: /newbot, then copy the token it gives you.');
  let token = values.TELEGRAM_BOT_TOKEN ?? '';
  if (token) {
    const keep = await prompter.yesNo(`Keep the token already saved (${maskSecret(token)})?`, { defaultValue: true });
    if (!keep) token = '';
  }
  while (!token) {
    const candidate = await prompter.secret('Token', {
      validate: (v) => (v.includes(':') ? null : 'A bot token looks like 123456789:AA...'),
    });
    prompter.info('Checking with Telegram...');
    const me = await getMe(candidate, { fetchImpl });
    if (!me.ok) {
      prompter.fail(`Telegram says: ${me.error}`);
      continue;
    }
    if (takenTokens.has(candidate)) {
      prompter.fail('That bot is already used by another bridge on this machine. Create a new one with BotFather.');
      continue;
    }
    prompter.ok(`This is @${me.username || me.name}.`);
    token = candidate;
  }
  if (!skipBridgeChoice) {
    const registered = await registerFree({ token, seatDir, fetchImpl, licenseUrl, env: configEnv });
    if (!registered.ok) {
      prompter.fail(`${registered.error} Nothing was written.`);
      return { written: false, reason: 'license-down' };
    }
    if (!registered.free) {
      prompter.fail('This machine already has its free bridge. Another bot is $50 a month. Choose Add another bridge so it can be paid for.');
      return { written: false, reason: 'free-taken' };
    }
    await rememberFreeMark(seatDir, token);
  }
  values.TELEGRAM_BOT_TOKEN = token;
  prompter.info(`Bot token ${maskSecret(token)}`);

  // 3. chat id -------------------------------------------------------------
  prompter.step(3, STEPS, 'Your chat id');
  prompter.info('Only this chat can talk to the bot, so a leaked token cannot spend your money.');
  let chatId = '';
  const knownChat = values.TELEGRAM_CHAT_ID ?? '';
  if (knownChat) {
    const keep = await prompter.yesNo(`Keep chat id ${knownChat}?`, { defaultValue: true });
    if (keep) chatId = knownChat;
  }
  if (!chatId) {
    const how = await prompter.choice(
      'How should I get it?',
      [
        { value: 'wait', label: 'Read it from your next message', hint: 'recommended' },
        { value: 'type', label: 'I will type it' },
      ],
      { defaultValue: 'wait' },
    );
    if (how === 'wait') {
      prompter.info('Open your bot in Telegram and send it any message now.');
      prompter.info('Waiting up to 90 seconds...');
      const seen = await waitForChatId(token, { fetchImpl, sleep });
      if (seen.ok) {
        chatId = seen.chatId;
        prompter.ok(`Found chat ${chatId}${seen.chatTitle ? ` (${seen.chatTitle})` : ''}.`);
      } else {
        prompter.warn(`Could not read it: ${seen.error}`);
      }
    }
    while (!chatId) {
      chatId = await prompter.ask('Chat id', {
        help: 'A number. Group chats are negative, e.g. -1001234567890.',
        validate: (v) => (/^-?\d+$/.test(v) ? null : 'Chat ids are numbers'),
      });
    }
  }
  values.TELEGRAM_CHAT_ID = chatId;

  // 4. repo ----------------------------------------------------------------
  prompter.step(4, STEPS, 'The repos the agent works in');
  prompter.info('A checkout, or a folder of GitHub repos. Absolute or relative. Gatelane does not clone them.');
  let chosen = [];
  let workspace = '';
  let cloneParent = '';
  while (!chosen.length) {
    const typed = await prompter.ask('Path to the work repo', {
      defaultValue: [values.AGENT_WORKSPACE, values.AGENT_REPO].find((value) => value && value !== 'undefined') || '',
      help: 'A checkout (absolute or relative), or a folder. A folder lists the GitHub repos inside it so you can pick one or more.',
      validate: (v) =>
        parseRepoInput(v, cwd).kind === 'github'
          ? 'Use a local path: git clone it yourself, then give me the folder'
          : null,
    });
    // Belt and braces: the check is repeated outside the prompt so a GitHub slug
    // can never reach the clone path for the work repo.
    if (parseRepoInput(typed, cwd).kind === 'github') {
      prompter.fail('The work repo must already be on this machine. Clone it yourself, then enter its path.');
      continue;
    }
    const inspected = inspectWorkPath(typed, cwd);
    if (!inspected.ok) {
      prompter.fail(inspected.error);
      const retry = await prompter.yesNo('Try another path?', { defaultValue: true });
      if (!retry) return { written: false, reason: 'no-repo' };
      continue;
    }
    if (inspected.kind === 'directory') {
      const previous = savedWorkRepos(values).filter((path) => inspected.repos.some((repo) => repo.path === path));
      const selected = await prompter.chooseMany(
        'GitHub repos in this folder',
        inspected.repos.map((repo) => ({ value: repo.path, label: repo.label, hint: repo.slug })),
        { defaultValues: previous },
      );
      if (!selected.length) {
        prompter.fail('Pick at least one repo.');
        continue;
      }
      chosen = selected;
      workspace = inspected.path;
    } else {
      chosen = [inspected.path];
      workspace = '';
    }
  }
  const workRepo = chosen[0];
  values.AGENT_REPO = workRepo;
  if (chosen.length > 1) {
    values.AGENT_REPOS = joinRepoList(chosen);
    values.AGENT_WORKSPACE = workspace;
  } else {
    delete values.AGENT_REPOS;
    delete values.AGENT_WORKSPACE;
  }
  const languages = [...new Set(chosen.flatMap((repo) => detectLanguages(repo)))];
  if (chosen.length === 1) {
    const slug = githubRemote(workRepo)?.slug;
    prompter.ok(`${workRepo}${slug ? ` — ${slug}` : ''}${languages.length ? ` (${languages.join(', ')})` : ''}`);
  } else {
    prompter.ok(chosen.map((repo) => basename(repo)).join(', '));
    if (languages.length) prompter.info(languages.join(', '));
  }

  if (chosen.length > 1) {
    const saved = parseGateMap(values.GATE_BY_REPO);
    const gates = {};
    prompter.info('Each repo has its own gate. A red gate blocks the commit.');
    for (const repo of chosen) {
      gates[repo] = saved[repo] || detectGateCommand(repo) || 'true';
      prompter.info(`${basename(repo)}: ${gates[repo]}`);
    }
    const keep = await prompter.yesNo('Use these gate commands?', { defaultValue: true });
    if (!keep) {
      for (const repo of chosen) {
        gates[repo] = await prompter.ask(`Gate for ${basename(repo)}`, {
          defaultValue: gates[repo],
          validate: (v) => (v.trim() ? null : 'A gate command is required; use "true" to skip gates'),
        });
      }
    }
    values.GATE_BY_REPO = JSON.stringify(gates);
    values.GATE_COMMAND = gates[workRepo];
  } else {
    delete values.GATE_BY_REPO;
    const suggestedGate = detectGateCommand(workRepo) || values.GATE_COMMAND || 'npm test';
    prompter.info('This command must pass before anything is committed.');
    values.GATE_COMMAND = await prompter.ask('Gate command', {
      defaultValue: suggestedGate,
      validate: (v) => (v.trim() ? null : 'A gate command is required; use "true" to skip gates'),
    });
  }

  // 5. queue ---------------------------------------------------------------
  prompter.step(5, STEPS, 'Where the task queue lives');
  prompter.info('A queue in its own repo keeps task edits out of your code history.');
  const existingSameRepo = Boolean(values.QUEUE_FILE) && !values.QUEUE_REPO;
  const queueHow = await prompter.choice(
    'Where should the queue file live?',
    [
      { value: 'separate', label: 'In its own repo', hint: 'recommended: queue commits stay separate' },
      { value: 'same', label: 'Inside the work repo', hint: 'simplest, but queue edits land in code commits' },
    ],
    { defaultValue: existingSameRepo ? 'same' : 'separate' },
  );

  let queueRoot = workRepo;
  if (queueHow === 'separate') {
    const recommended = recommendedQueuePath(workspace || workRepo);
    prompter.info(`Recommended: ${recommended} - next to your work repo, one cd .. away.`);
    let queueDir = '';
    while (!queueDir) {
      const typed = await prompter.ask('Queue repo (path or owner/repo)', {
        defaultValue: values.QUEUE_REPO || recommended,
        help: 'Enter accepts the recommended spot next to the work repo; a new folder is created and git-initialised.',
      });
      const parsed = parseRepoInput(typed, cwd);
      if (parsed.kind === 'github' && !cloneParent) {
        prompter.info('A queue repo on GitHub uses the git credentials this machine already has.');
        cloneParent = await prompter.ask('Clone into which folder?', {
          defaultValue: join(process.env.HOME ?? '', 'gatelane-repos'),
        });
      }
      if (parsed.kind === 'github') prompter.info(`Cloning ${parsed.slug}...`);

      // A new local folder is offered, never assumed: say yes and it is created.
      let canCreate = false;
      if (parsed.kind === 'local' && !existsSync(parsed.path)) {
        canCreate = await prompter.yesNo(`Create ${parsed.path} and git init it?`, {
          defaultValue: true,
        });
        if (!canCreate) continue;
      }
      const resolved = ensureRepo(typed, { cwd, parentDir: cloneParent, runCommand, create: canCreate });
      if (!resolved.ok) {
        prompter.fail(resolved.error);
        const retry = await prompter.yesNo('Try another queue repo?', { defaultValue: true });
        if (!retry) return { written: false, reason: 'no-queue-repo' };
        continue;
      }
      if (resolved.cloned) prompter.ok(`Cloned into ${resolved.path}`);
      if (resolved.created) prompter.ok(`Created ${resolved.path} as a git repo`);
      queueDir = resolved.path;
    }
    values.QUEUE_REPO = queueDir;
    queueRoot = queueDir;
    const remoteName = values.GIT_REMOTE || 'origin';
    const originUrl = readRemoteUrl(queueDir, remoteName, { runCommand });
    const savedPush = String(values.QUEUE_PUSH ?? '').trim().toLowerCase();
    const pushOff = savedPush === 'false' || savedPush === '0' || savedPush === 'no' || savedPush === 'off';
    const pushOn = savedPush === 'true' || savedPush === '1' || savedPush === 'yes' || savedPush === 'on';
    prompter.info('On this machine, queue commits never leave the folder. Origin lets another checkout pull the same list.');
    const destination = await prompter.choice(
      'Where should queue commits go?',
      [
        { value: 'local', label: 'On this machine', hint: 'nothing is pushed' },
        { value: 'origin', label: 'Push them to origin', hint: 'creates a private GitHub repo when origin is missing' },
      ],
      { defaultValue: pushOff ? 'local' : (pushOn || originUrl || githubCliReady({ runCommand }) ? 'origin' : 'local') },
    );
    if (destination === 'origin') {
      values.QUEUE_PUSH = 'true';
      if (originUrl) {
        prompter.ok(`${remoteName} is ${originUrl}`);
      } else {
        prompter.info('Creating a private GitHub repo for this queue...');
        const linked = ensureQueueRemote(queueDir, { remote: remoteName, runCommand });
        if (linked.ok) {
          prompter.ok(
            linked.created
              ? `Created a private repo. ${remoteName} is ${linked.url}`
              : `${remoteName} is ${linked.url}`,
          );
        } else {
          prompter.fail(linked.error);
          const stay = await prompter.yesNo('Keep the queue on this machine instead?', { defaultValue: true });
          if (!stay) return { written: false, reason: 'no-queue-remote' };
          values.QUEUE_PUSH = 'false';
          prompter.ok('Queue commits stay on this machine.');
        }
      }
    } else {
      values.QUEUE_PUSH = 'false';
      prompter.ok('Queue commits stay on this machine.');
    }
  } else {
    delete values.QUEUE_REPO;
    delete values.QUEUE_PUSH;
  }

  prompter.info('Four sections: Approved for Execution, In Progress, Done, Backlog.');
  const detectedQueue = findQueueFile(queueRoot);
  if (detectedQueue) {
    prompter.ok(`Found ${detectedQueue} in ${queueRoot}`);
    values.QUEUE_FILE = detectedQueue;
    const counts = queueSections(await readFile(join(queueRoot, detectedQueue), 'utf8'));
    prompter.info(
      `approved ${counts.approved} · in progress ${counts.inProgress} · done ${counts.done} · backlog ${counts.backlog}`,
    );
  } else {
    prompter.warn(`No queue file found in ${queueRoot}.`);
    const plan = await prompter.choice(
      'What should I do?',
      [
        { value: 'create', label: 'Create QUEUE.md with the four sections' },
        { value: 'name', label: 'Use a file I will name' },
      ],
      { defaultValue: 'create' },
    );
    if (plan === 'create') {
      values.QUEUE_FILE = 'QUEUE.md';
      const path = join(queueRoot, 'QUEUE.md');
      if (!existsSync(path)) {
        await writeFile(path, QUEUE_TEMPLATE);
        prompter.ok('Wrote QUEUE.md.');
      } else {
        prompter.info('QUEUE.md already exists, leaving it alone.');
      }
    } else {
      values.QUEUE_FILE = await prompter.ask('Queue file name', { defaultValue: 'README.md' });
      const text = await readFile(join(queueRoot, values.QUEUE_FILE), 'utf8').catch(() => '');
      if (!looksLikeQueue(text)) {
        prompter.warn(`${values.QUEUE_FILE} does not have all four sections yet; the agent will say so.`);
      }
    }
  }

  // 6. task source ---------------------------------------------------------
  prompter.step(6, STEPS, 'Where tasks come from');
  prompter.info('The queue file needs no account. GitHub and Jira can be read and updated.');
  const sourceKind = await prompter.choice(
    'Where do the tasks live?',
    [
      { value: 'file', label: 'The queue file', hint: 'default; no account anywhere' },
      { value: 'github', label: 'GitHub issues', hint: 'status labels, and a Projects board if you use one' },
      { value: 'jira', label: 'Jira', hint: 'a JQL search you control' },
    ],
    { defaultValue: (values.TASK_SOURCE || 'file').toLowerCase() },
  );
  values.TASK_SOURCE = sourceKind;

  if (sourceKind === 'github') {
    let ghToken = values.GITHUB_TOKEN ?? '';
    if (ghToken) {
      const keep = await prompter.yesNo(`Keep the GitHub token already saved (${maskSecret(ghToken)})?`, { defaultValue: true });
      if (!keep) ghToken = '';
    }
    if (!ghToken) {
      ghToken = await prompter.secret('GitHub token', {
        help: 'A fine-grained token with issues: write on the repo you work in.',
        validate: (v) => (v.length > 20 ? null : 'That does not look like a GitHub token'),
      });
    }
    values.GITHUB_TOKEN = ghToken;
    prompter.info(`GitHub token ${maskSecret(ghToken)}`);
    values.GITHUB_REPO = await prompter.ask('Repo to read tasks from (owner/name)', {
      defaultValue: values.GITHUB_REPO || values.AGENT_REPO.split('/').slice(-2).join('/'),
      validate: (v) => (/^[\w.-]+\/[\w.-]+$/.test(v) ? null : 'Use owner/name'),
    });
    prompter.info('Checking the token against that repo...');
    const repoCheck = await checkGithubRepo(values.GITHUB_TOKEN, values.GITHUB_REPO, { fetchImpl });
    if (!repoCheck.ok) prompter.warn(`GitHub says: ${repoCheck.error}`);
    else prompter.ok(`${repoCheck.fullName}${repoCheck.private ? ' (private)' : ''}`);

    values.GITHUB_LABEL_APPROVED = await prompter.ask('Label that means approved', {
      defaultValue: values.GITHUB_LABEL_APPROVED || 'gatelane:approved',
    });
    values.GITHUB_LABEL_IN_PROGRESS = await prompter.ask('Label while it runs', {
      defaultValue: values.GITHUB_LABEL_IN_PROGRESS || 'gatelane:in-progress',
    });
    values.GITHUB_LABEL_DONE = await prompter.ask('Label when it is done', {
      defaultValue: values.GITHUB_LABEL_DONE || 'gatelane:done',
    });
    values.GITHUB_PROJECT_NUMBER = await prompter.ask('Projects v2 board number (blank = labels only)', {
      defaultValue: values.GITHUB_PROJECT_NUMBER || '',
    });
    if (values.GITHUB_PROJECT_NUMBER) {
      values.GITHUB_PROJECT_STATUS_FIELD = await prompter.ask('Board status field', {
        defaultValue: values.GITHUB_PROJECT_STATUS_FIELD || 'Status',
      });
      values.GITHUB_PROJECT_IN_PROGRESS = await prompter.ask('Board column while it runs', {
        defaultValue: values.GITHUB_PROJECT_IN_PROGRESS || 'In Progress',
      });
      values.GITHUB_PROJECT_DONE = await prompter.ask('Board column when done', {
        defaultValue: values.GITHUB_PROJECT_DONE || 'Done',
      });
    }
  }

  if (sourceKind === 'jira') {
    values.JIRA_BASE_URL = await prompter.ask('Jira base URL', {
      defaultValue: values.JIRA_BASE_URL || 'https://your-site.atlassian.net',
      validate: (v) => (/^https?:\/\//.test(v) ? null : 'Needs http:// or https://'),
    });
    values.JIRA_EMAIL = await prompter.ask('Jira email', { defaultValue: values.JIRA_EMAIL || '' });
    let jiraToken = values.JIRA_API_TOKEN ?? '';
    if (jiraToken) {
      const keep = await prompter.yesNo(`Keep the Jira token already saved (${maskSecret(jiraToken)})?`, { defaultValue: true });
      if (!keep) jiraToken = '';
    }
    if (!jiraToken) {
      jiraToken = await prompter.secret('Jira API token', {
        help: 'id.atlassian.com > Security > API tokens',
      });
    }
    values.JIRA_API_TOKEN = jiraToken;
    prompter.info(`Jira token ${maskSecret(jiraToken)}`);
    prompter.info('Checking the Jira credentials...');
    const jiraCheck = await checkJira(values.JIRA_BASE_URL, values.JIRA_EMAIL, values.JIRA_API_TOKEN, {
      fetchImpl,
    });
    if (!jiraCheck.ok) prompter.warn(`Jira says: ${jiraCheck.error}`);
    else prompter.ok(`Signed in as ${jiraCheck.account}`);

    values.JIRA_JQL = await prompter.ask('JQL for approved tasks', {
      defaultValue: values.JIRA_JQL || 'assignee = currentUser() AND status = "Approved" ORDER BY created ASC',
    });
    values.JIRA_PROJECT_KEY = await prompter.ask('Jira project key for new tasks (blank = no add)', {
      defaultValue: values.JIRA_PROJECT_KEY || '',
    });
    values.JIRA_JQL_BACKLOG = await prompter.ask('JQL for the backlog (approve picks from here)', {
      defaultValue:
        values.JIRA_JQL_BACKLOG ||
        'assignee = currentUser() AND status = "Backlog" ORDER BY created ASC',
    });
    values.JIRA_STATUS_APPROVED = await prompter.ask('Status that means approved', {
      defaultValue: values.JIRA_STATUS_APPROVED || 'Approved',
    });
    values.JIRA_STATUS_IN_PROGRESS = await prompter.ask('Status while it runs', {
      defaultValue: values.JIRA_STATUS_IN_PROGRESS || 'In Progress',
    });
    values.JIRA_STATUS_DONE = await prompter.ask('Status when done', {
      defaultValue: values.JIRA_STATUS_DONE || 'Done',
    });
  }

  // 7. model ---------------------------------------------------------------
  prompter.step(7, STEPS, 'The models');
  const currentMode =
    values.MODEL_ORDER ||
    (values.LOCAL_LLM_BASE_URL && !values.OPENROUTER_API_KEY ? 'local' : 'openrouter');
  const mode = await prompter.choice(
    'Where should the thinking happen?',
    [
      { value: 'openrouter', label: 'OpenRouter', hint: 'hosted models, one key, pay per use' },
      { value: 'local', label: 'A local model', hint: 'runs on your machine, free after setup' },
      { value: 'both', label: 'Both', hint: 'local first, OpenRouter as the fallback' },
    ],
    { defaultValue: currentMode === 'local,openrouter' ? 'both' : currentMode },
  );

  if (mode === 'openrouter' || mode === 'both') {
    prompter.info('Routing for this key. Set it at openrouter.ai before you paste the key:');
    prompter.info('Cost tier: Medium.');
    prompter.info('Default provider sort: Price (cheapest).');
    prompter.info('Default service tier: default. Allowed service tiers: default, flex, priority.');
    const popular = await fetchTopModel({ fetchImpl });
    const defaultModel = popular.ok ? popular.model : DEFAULT_MODEL;
    prompter.info(
      popular.ok
        ? `Default model: ${defaultModel} (OpenRouter's #1 model by weekly tokens).`
        : `Default model: ${defaultModel}.`,
    );
    let key = values.OPENROUTER_API_KEY ?? '';
    let keyLimit = null;
    if (key) {
      const keep = await prompter.yesNo(`Keep the OpenRouter key already saved (${maskSecret(key)})?`, { defaultValue: true });
      if (!keep) key = '';
      else {
        const saved = await checkOpenRouter(key, { fetchImpl });
        if (saved.ok) keyLimit = saved.limit;
      }
    }
    while (!key) {
      const candidate = await prompter.secret('OpenRouter API key', {
        help: 'openrouter.ai/keys. Set the routing above on that key, then paste it.',
        validate: (v) => (v.startsWith('sk-or-') ? null : 'OpenRouter keys start with sk-or-'),
      });
      prompter.info('Checking the key...');
      const check = await checkOpenRouter(candidate, { fetchImpl });
      if (!check.ok) {
        prompter.fail(`OpenRouter says: ${check.error}`);
        continue;
      }
      prompter.ok(`Key accepted${check.freeTier ? ' (free tier)' : ''}.`);
      key = candidate;
      keyLimit = check.limit;
    }
    values.OPENROUTER_API_KEY = key;
    prompter.info(`OpenRouter key ${maskSecret(key)}`);

    const budgetDefault =
      values.OPENROUTER_KEY_LIMIT || (keyLimit == null || keyLimit === '' ? '' : String(keyLimit));
    const budget = await prompter.ask('Optional budget in USD for this key', {
      defaultValue: budgetDefault,
      help: 'Blank means no cap. A number is the most this key may spend. Set that same number as the key credit limit at openrouter.ai/keys. OpenRouter is what stops the key.',
      validate: (v) => {
        const text = String(v ?? '').trim();
        if (!text) return null;
        return /^\d+(\.\d{1,2})?$/.test(text) ? null : 'A dollar amount, or blank for no cap';
      },
    });
    const cap = String(budget ?? '').trim();
    if (cap) {
      values.OPENROUTER_KEY_LIMIT = cap;
      if (keyLimit == null || keyLimit === '') {
        prompter.info(`Set this key's credit limit to $${cap} at openrouter.ai/keys. That is the cap that stops spending.`);
      } else if (Number(keyLimit) !== Number(cap)) {
        prompter.warn(`OpenRouter caps this key at $${keyLimit}. Change that limit to $${cap}, or the number on the key is the one that stops spending.`);
      } else {
        prompter.ok(`OpenRouter already caps this key at $${cap}.`);
      }
    } else {
      delete values.OPENROUTER_KEY_LIMIT;
      prompter.info('No budget. The key spends until its OpenRouter credits run out.');
    }

    const live = await listOpenRouterModels({ fetchImpl });
    const shortlist = [...OPENROUTER_SHORTLIST];
    if (!shortlist.some((m) => m.id === defaultModel)) {
      shortlist.unshift({
        id: defaultModel,
        hint: popular.ok ? "OpenRouter's #1 model by weekly tokens today" : 'the default',
      });
    }
    const pick = async (label, current) => {
      const picked = await prompter.choice(
        label,
        [
          ...shortlist.map((m) => ({ value: m.id, label: m.id, hint: m.hint })),
          { value: '__custom__', label: 'Another model id', hint: 'anything on openrouter.ai/models' },
        ],
        { defaultValue: current || defaultModel },
      );
      const value =
        picked === '__custom__'
          ? await prompter.ask('Model id', { defaultValue: current || defaultModel })
          : picked;
      if (live.ok && live.models.length && !live.models.includes(value)) {
        prompter.warn(`${value} is not in the live list today; double-check the id.`);
      }
      return value;
    };

    values.OPENROUTER_CODING_MODEL = await pick('Model that writes the code', values.OPENROUTER_CODING_MODEL || values.OPENROUTER_MODEL);
    values.OPENROUTER_SORT_MODEL = await pick('Model that sorts the tasks when you say sort now', values.OPENROUTER_SORT_MODEL || values.OPENROUTER_CODING_MODEL);
    values.REASONING_EFFORT = await prompter.choice(
      'Reasoning effort for coding and chat',
      REASONING_OPTIONS,
      { defaultValue: reasoningEffort(values) },
    );
    prompter.info('Sorting and task titles use the same model with reasoning off, so they answer quickly.');
    const syncDefault = !['off', 'false', '0', 'no'].includes(String(values.AUTO_MODEL_SYNC ?? 'true').trim().toLowerCase());
    const autoSync = await prompter.yesNo(
      "Check OpenRouter's rankings every day and switch every bridge to the most popular model?",
      { defaultValue: syncDefault },
    );
    values.AUTO_MODEL_SYNC = autoSync ? 'true' : 'false';
    if (autoSync) {
      values.MODEL_SYNC_TIME = await prompter.ask('Time each day to check the rankings and switch models (HH:MM)', {
        defaultValue: values.MODEL_SYNC_TIME || '03:00',
        help: 'Runs at most once a day after this local time. Every bridge on this machine switches its coding, sorting, Cline and Hermes model to the #1 model by weekly tokens on OpenRouter rankings.',
        validate: (v) => (/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(v ?? '').trim()) ? null : 'HH:MM, e.g. 03:00'),
      });
    } else {
      delete values.MODEL_SYNC_TIME;
    }
  }

  if (mode === 'local' || mode === 'both') {
    let baseUrl = values.LOCAL_LLM_BASE_URL ?? '';
    const savedEngine = engineForUrl(baseUrl);
    const picked = engineFor(
      await prompter.choice(
        'Which local engine?',
        [
          ...LOCAL_ENGINES.map((engine) => ({ value: engine.value, label: engine.label, hint: engine.note })),
          { value: 'other', label: 'Another OpenAI-compatible server', hint: 'LM Studio, vLLM, llama.cpp, ...' },
        ],
        { defaultValue: savedEngine?.value || 'ollama' },
      ),
    );
    if (picked) {
      prompter.info(`${picked.label}: ${picked.start}.`);
      prompter.info(`Its OpenAI base URL is ${picked.base}${picked.docs ? ` — ${picked.docs}` : ''}.`);
    } else {
      prompter.info('Ollama listens on http://localhost:11434. `make local` starts one with Docker.');
    }
    // A saved URL wins on a re-run, unless the engine itself changed.
    const engineChanged = Boolean(picked && savedEngine && picked.value !== savedEngine.value);
    if (!baseUrl || engineChanged) {
      baseUrl = await prompter.ask('Local model server URL', {
        defaultValue: picked?.base || baseUrl || 'http://localhost:11434',
        validate: (v) => (/^https?:\/\//.test(v) ? null : 'Needs http:// or https://'),
      });
    }
    let model = values.LOCAL_LLM_MODEL ?? '';
    let presentModels = [];
    let serverUp = false;
    for (;;) {
      const check = await checkLocalModel(baseUrl, '', { fetchImpl });
      if (!check.ok) {
        prompter.warn(`Nothing answered at ${baseUrl}: ${check.error}`);
        const suggestion = suggestBaseFor(baseUrl);
        if (suggestion) prompter.info(`That server keeps its API at ${suggestion} — use that base URL.`);
        // Nothing listening at all: we can start it and keep it up (no sudo). If
        // something answers but not with a model list, leave that server alone.
        if (picked?.service && !/^HTTP \d+/.test(String(check.error))) {
          const binPath = commandPath(picked.service.command, runCommand);
          if (!binPath) {
            let startedWithDocker = false;
            if (picked.value === 'ollama') {
              const dockerPath = commandPath('docker', runCommand);
              if (dockerPath) {
                const viaDocker = await prompter.yesNo(
                  'Start Ollama with Docker now (make local) and keep it running after a restart?',
                  { defaultValue: true },
                );
                if (viaDocker) {
                  prompter.info('Starting Ollama (docker compose). The first run pulls the engine and qwen2.5-coder:7b...');
                  const up = await startOllamaCompose({
                    dockerPath,
                    stackDir: join(ROOT, 'stack'),
                    runCommand,
                  });
                  if (!up.ok) {
                    prompter.warn(`Docker could not start Ollama: ${up.error}`);
                  } else {
                    prompter.ok('Started Ollama (docker compose).');
                    startedWithDocker = true;
                    const ready = await waitForEngine({ baseUrl, fetchImpl, sleep, timeoutMs: engineWaitMs });
                    if (ready.ok) {
                      prompter.ok(`Answering after ${Math.round(ready.waitedMs / 1000)}s.`);
                      continue; // back round the loop, now with a model list to pick from
                    }
                    prompter.warn(`It did not answer within ${Math.round((ready.waitedMs || 0) / 1000)}s: ${ready.error}`);
                  }
                }
              }
            }
            if (!startedWithDocker) prompter.info(`${picked.label} is not on PATH yet: ${picked.start}.`);
          } else {
            const keep = await prompter.yesNo(
              `Start ${picked.label} now and keep it running after a restart? (no sudo)`,
              { defaultValue: true },
            );
            if (keep) {
              const installed = await installEngineService({ engine: picked, binPath, runCommand, home: serviceHome });
              if (!installed.ok) {
                prompter.warn(`${picked.label} could not be started: ${installed.error}`);
              } else {
                prompter.ok(`Started ${picked.label} (${installed.label}); it comes back at login.`);
                const ready = await waitForEngine({ baseUrl, fetchImpl, sleep, timeoutMs: engineWaitMs });
                if (ready.ok) {
                  prompter.ok(`Answering after ${Math.round(ready.waitedMs / 1000)}s.`);
                  continue; // back round the loop, now with a model list to pick from
                }
                prompter.warn(`It did not answer within ${Math.round((ready.waitedMs || 0) / 1000)}s: ${ready.error}`);
              }
            }
          }
        }
        const retry = await prompter.yesNo('Try that URL again?', { defaultValue: true });
        if (!retry) break;
        baseUrl = await prompter.ask('Local model server URL', { defaultValue: suggestion || baseUrl });
        continue;
      }
      serverUp = true;
      presentModels = Array.isArray(check.models) ? check.models : [];
      if (check.models.length) {
        prompter.ok(`Server is up with ${check.models.length} model(s).`);
        const options = check.models.slice(0, 20).map((id) => ({ value: id, label: id }));
        options.push({ value: '__custom__', label: 'Type a model id' });
        const chosen = await prompter.choice('Which local model?', options, {
          defaultValue: model || check.models[0],
        });
        model = chosen === '__custom__' ? await prompter.ask('Model id', { defaultValue: model }) : chosen;
      } else {
        model = await prompter.ask('Model id', { defaultValue: model || 'qwen2.5-coder:7b' });
      }
      break;
    }
    values.LOCAL_LLM_BASE_URL = baseUrl;
    values.LOCAL_LLM_MODEL = model;
    if (picked && model) {
      await ensureLocalModel({
        engine: picked,
        model,
        present: presentModels.includes(model),
        baseUrl,
        prompter,
        findCommand: (name) => commandPath(name, runCommand),
        runCommand,
        fetchImpl,
      });
    } else if (model && serverUp && !presentModels.includes(model)) {
      prompter.warn(`The server at ${baseUrl} did not list ${model}; load it there before the first task.`);
    }
    if (picked?.warm && model) prompter.info(`Load it before your first task: ${picked.warm(model)}`);
  }

  values.MODEL_ORDER = mode === 'both' ? 'local,openrouter' : mode;

  // 8. rules ---------------------------------------------------------------
  prompter.step(8, STEPS, 'The rules');
  prompter.info('Everything here is a value in .env, and this step shows what you picked last time.');
  const currentRules = readWorkflowRules(values);

  values.MAX_CONCURRENT_TASKS = await prompter.ask('How many tasks may be open at once', {
    defaultValue: String(currentRules.maxConcurrentTasks),
    help: '1 is the safe default: two agents in one repo fight over the working tree.',
    validate: (v) => (/^\d+$/.test(v) && Number(v) >= 1 ? null : 'A whole number, 1 or more'),
  });
  values.MAX_BRIDGES = await prompter.ask('How many bridges may this machine run', {
    defaultValue: String(currentRules.maxBridges),
    help: '1 is the free bridge. A higher number is only how many this machine may start. Each one after the first still needs a seat.',
    validate: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 20 ? null : 'A whole number from 1 to 20'),
  });
  values.AUTO_START_NEXT = String(
    await prompter.yesNo('Start the next approved task on its own when one finishes?', {
      defaultValue: currentRules.autoStartNext,
    }),
  );
  values.AUTO_UPDATE_MINUTES = '0';
  prompter.info('Tasks run when you message the bot. Nothing starts itself on a timer.');
  values.MERGE_REQUIRES_APPROVAL = String(
    await prompter.yesNo('Require "ship it" before a finished branch is merged?', {
      defaultValue: currentRules.mergeRequiresApproval,
    }),
  );
  values.AUTO_SHIP = String(!(values.MERGE_REQUIRES_APPROVAL === 'true'));
  values.REQUIRE_GATE = String(
    await prompter.yesNo('Is a task only done when its gate passes?', {
      defaultValue: currentRules.requireGate,
    }),
  );
  values.CONVENTIONAL_COMMITS = String(
    await prompter.yesNo('Prefix commit messages with feat:/fix:/chore:?', {
      defaultValue: currentRules.conventionalCommits,
    }),
  );
  values.PR_MODE = String(
    await prompter.yesNo('Open a pull request instead of merging locally?', {
      defaultValue: currentRules.prMode,
    }),
  );
  values.MAX_TASKS_PER_DAY = await prompter.ask('Daily cap on tasks (0 = no cap)', {
    defaultValue: String(currentRules.maxTasksPerDay),
    help: 'A runaway auto-update loop stops here.',
    validate: (v) => (/^\d+$/.test(v) ? null : 'Whole number, 0 for no cap'),
  });
  values.MAX_RUN_MINUTES_PER_DAY = await prompter.ask('Daily cap on agent minutes (0 = no cap)', {
    defaultValue: String(currentRules.maxRunMinutesPerDay),
    help: 'Minutes are what a run costs in wall time.',
    validate: (v) => (/^\d+$/.test(v) ? null : 'Whole number, 0 for no cap'),
  });
  const money = (v) => (/^\d+([.,]\d{1,2})?$/.test(String(v).trim()) ? null : 'A dollar amount like 2 or 2.50, 0 for no limit');
  prompter.info('The spend is what your provider says the key spent today. A local model costs nothing.');
  values.DAILY_SOFT_USD = await prompter.ask('Daily spend soft limit in USD (0 = no limit)', {
    defaultValue: values.DAILY_SOFT_USD || '2',
    help: 'At the soft limit the chat asks you to slow down for the rest of the day. Tasks still run.',
    validate: money,
  });
  const softUsd = Number(String(values.DAILY_SOFT_USD).replace(',', '.')) || 0;
  values.DAILY_HARD_USD = await prompter.ask('Daily spend hard limit in USD (0 = no limit)', {
    defaultValue: values.DAILY_HARD_USD || '5',
    help: 'At the hard limit the day stops: nothing new starts, and it picks up tomorrow at 00:00.',
    validate: (v) => {
      const problem = money(v);
      if (problem) return problem;
      const hardUsd = Number(String(v).replace(',', '.')) || 0;
      if (softUsd > 0 && hardUsd > 0 && hardUsd < softUsd) return 'The hard limit has to be at least the soft one';
      return null;
    },
  });
  values.BRANCH_PREFIX = await prompter.ask('Branch prefix for task branches', {
    defaultValue: currentRules.branchPrefix,
    validate: (v) => (v.trim() ? null : 'A prefix is required, e.g. agent/'),
  });

  // 9. behaviour -----------------------------------------------------------
  prompter.step(9, STEPS, 'Behaviour');
  values.TASK_TIMEOUT_MINUTES = await prompter.ask('Minutes one task may run', {
    defaultValue: values.TASK_TIMEOUT_MINUTES || '0',
    help: '0 means no time limit: the task runs until it is done.',
    validate: (v) => (/^\d+$/.test(v) ? null : 'Whole minutes (0 for no limit)'),
  });
  values.CHAT_TIMEOUT_MINUTES = await prompter.ask('Minutes one chat message may work', {
    defaultValue: values.CHAT_TIMEOUT_MINUTES || '0',
    help: '0 means no time limit: the turn keeps working until the job is done or it needs an answer.',
    validate: (v) => (/^\d+$/.test(v) ? null : 'Whole minutes (0 for no limit)'),
  });
  values.SESSION_MAX_TURNS = await prompter.ask('Chat turns before starting a fresh session', {
    defaultValue: values.SESSION_MAX_TURNS || '25',
    help: 'A long session re-sends its whole transcript on every model call. 25 turns keeps context small; 0 never rotates.',
    validate: (v) => (/^\d+$/.test(v) ? null : 'A whole number (0 turns rotation off)'),
  });
  values.SESSION_MAX_INPUT_TOKENS = await prompter.ask('Input tokens in one request before a fresh session', {
    defaultValue: values.SESSION_MAX_INPUT_TOKENS || '100000',
    help: 'As soon as a model request carries more than this, the next message starts a fresh session with a short recap. 0 turns it off.',
    validate: (v) => (/^\d+$/.test(v) ? null : 'A whole number'),
  });
  values.CHAT_MAX_OUTPUT_TOKENS = await prompter.ask('Maximum output tokens per chat model call', {
    defaultValue: values.CHAT_MAX_OUTPUT_TOKENS || '16000',
    help: 'Caps a runaway reply or reasoning burst. 0 leaves the model default.',
    validate: (v) => (/^\d+$/.test(v) ? null : 'A whole number'),
  });
  const agentLabel = agentBackend === 'hermes' ? 'Hermes' : 'Cline';
  values.CLI_MAX_OUTPUT_TOKENS = await prompter.ask(`Maximum output tokens per ${agentLabel} CLI model call`, {
    defaultValue: values.CLI_MAX_OUTPUT_TOKENS || values.CHAT_MAX_OUTPUT_TOKENS || '16000',
    help:
      agentBackend === 'hermes'
        ? 'Saved for Hermes task and chat runs alongside the chat cap.'
        : 'Applied to the Cline provider settings file on bridge start, so task and CLI chat calls get the same cap.',
    validate: (v) => (/^\d+$/.test(v) ? null : 'A whole number'),
  });
  values.VOICE_TRANSCRIBE = String(
    await prompter.yesNo('Transcribe voice notes locally with whisper.cpp?', {
      defaultValue: (values.VOICE_TRANSCRIBE ?? 'true') !== 'false',
    }),
  );
  if (values.VOICE_TRANSCRIBE === 'true') {
    const voicePackages = await ensureVoicePackages({
      prompter,
      runCommand,
      find: (name) => commandPath(name, runCommand),
      platform: process.platform,
    });
    if (!voicePackages.ok && voicePackages.turnOff) {
      values.VOICE_TRANSCRIBE = 'false';
      prompter.info('Voice transcription turned off for now; run make wizard again once the tools are installed.');
    }
  }
  if (values.VOICE_TRANSCRIBE === 'true') {
    values.VOICE_MODEL = await prompter.ask('Whisper ggml model (tiny.en, base.en, small.en)', {
      defaultValue: values.VOICE_MODEL || 'base.en',
      help: 'Downloaded once from the free gatelane-models GitHub repo into ~/.config/gatelane/models. No transcription API is called.',
      validate: (v) => (/^[A-Za-z0-9._-]+$/.test(v) ? null : 'Letters, digits, dots, underscores or dashes'),
    });
    values.VOICE_LANGUAGE = await prompter.ask('Voice note language (two-letter code, e.g. en)', {
      defaultValue: values.VOICE_LANGUAGE || 'en',
      help: 'English base.en is fastest; use auto only with a multilingual model.',
      validate: (v) => (/^(?:auto|[a-z]{2,3})$/i.test(v.trim()) ? null : 'A language code like en, or auto'),
    });
    values.VOICE_MODEL_MANIFEST = values.VOICE_MODEL_MANIFEST || VOICE_MODEL_MANIFEST_URL;
    prompter.info(`Downloading the Whisper ${values.VOICE_MODEL} model once (it is cached for later runs)...`);
    const voiceModel = await ensureVoiceModelImpl({ values, home, fetchImpl });
    if (voiceModel.ok) {
      prompter.ok(
        voiceModel.cached
          ? `Whisper model ready: ${voiceModel.path}`
          : `Downloaded Whisper model to ${voiceModel.path}`,
      );
    } else {
      prompter.warn(`Could not download the Whisper model yet: ${voiceModel.error || 'download failed'}`);
      prompter.info('It will be tried again automatically on the first voice note.');
    }
  } else {
    values.VOICE_MODEL = values.VOICE_MODEL || '';
    values.VOICE_LANGUAGE = values.VOICE_LANGUAGE || '';
    values.VOICE_MODEL_MANIFEST = values.VOICE_MODEL_MANIFEST || '';
  }
  const compactionOptions = [
    { value: 'basic', label: 'basic', hint: 'deterministic, no extra model call (default)' },
    { value: 'agentic', label: 'agentic', hint: 'asks a model to summarise; costs tokens' },
    { value: 'off', label: 'off', hint: 'no compaction' },
  ];
  values.CHAT_COMPACTION_STRATEGY = await prompter.choice('Chat context compaction', compactionOptions, {
    defaultValue: values.CHAT_COMPACTION_STRATEGY || 'basic',
  });
  if (agentBackend === 'cline') {
    values.CLINE_COMPACTION = await prompter.choice('Task (CLI) context compaction', compactionOptions, {
      defaultValue: values.CLINE_COMPACTION || 'basic',
    });
  } else {
    values.CLINE_COMPACTION = values.CLINE_COMPACTION || 'basic';
  }
  values.KEEP_GOING_NUDGES = await prompter.ask('Keep-going nudges on a cloud model', {
    defaultValue: values.KEEP_GOING_NUDGES || 'unlimited',
    help: 'How many times a turn that stopped early is continued. "unlimited" keeps going until it finishes or asks; 0 turns it off.',
    validate: (v) => (/^(?:unlimited|\d+)$/i.test(v.trim()) ? null : 'unlimited or a whole number'),
  });
  values.RESUME_COOLDOWN_MINUTES = await prompter.ask('Minutes before the same unfinished work is auto-resumed again', {
    defaultValue: values.RESUME_COOLDOWN_MINUTES || '180',
    help: 'Stops a stale In Progress task from being resumed on every bridge restart. 0 always resumes.',
    validate: (v) => (/^\d+$/.test(v) ? null : 'A whole number'),
  });
  prompter.info('Reply "sort now" in the chat when you want the queue reordered.');
  values.NOTIFY_GATES = String(
    await prompter.yesNo('Post the gate output in the chat?', {
      defaultValue: (values.NOTIFY_GATES ?? 'true') !== 'false',
    }),
  );
  values.NOTIFY_DIFF = String(
    await prompter.yesNo('Post the diff as a file too?', {
      defaultValue: (values.NOTIFY_DIFF ?? 'false') === 'true',
    }),
  );
  values.EVIDENCE_DIR = '.evidence';
  prompter.info('Screenshots, videos and recordings go to .evidence/ in the queue repo, one folder per branch, gitignored, and posted straight to the chat.');
  values.LOG_LEVEL = await prompter.choice(
    'Log level',
    ['debug', 'info', 'warn', 'error'].map((v) => ({ value: v, label: v })),
    { defaultValue: values.LOG_LEVEL || 'info' },
  );
  values.BRANCH_PREFIX = values.BRANCH_PREFIX || 'agent/';
  values.GIT_REMOTE = values.GIT_REMOTE || 'origin';
  values.GIT_BASE_BRANCH = values.GIT_BASE_BRANCH || 'main';

  // 8. write ---------------------------------------------------------------
  prompter.step(10, STEPS, 'Save and check');
  prompter.line('');
  for (const [label, value] of envSummary(values)) {
    prompter.line(`   ${String(label).padEnd(18)} ${value}`);
  }
  const confirmed = await prompter.confirm('write');
  if (!confirmed) {
    prompter.warn('Nothing written.');
    return { written: false, reason: 'cancelled' };
  }
  if (skipBridgeChoice) {
    const held = await holdPaidSeat({
      token: values.TELEGRAM_BOT_TOKEN,
      seatDir,
      fetchImpl,
      licenseUrl,
      env: configEnv,
    });
    if (!held.ok) {
      prompter.fail(held.error || 'This bridge needs a seat. Nothing was written.');
      return { written: false, reason: 'unpaid' };
    }
  }
  await writeEnvFile(envPath, values, order);
  prompter.ok(`Saved ${envPath} (mode 0600).`);
  if (agentBackend === 'hermes') {
    await setupHermesAgent({ prompter, values, runCommand });
    const profile = ensureBridgeHermesProfile(values, {
      home,
      runCommand,
      command: String(values.HERMES_COMMAND || 'hermes').trim() || 'hermes',
      bridgeEnvPath: envPath,
    });
    if (profile.ok) prompter.ok(`Hermes profile ${profile.name} ready: crons made in this bridge report back here.`);
    else prompter.warn(`Could not set up the bridge's Hermes profile: ${profile.error}`);
    if (profile.ok && profile.computerUse) {
      if (profile.computerUse.ok) prompter.ok(`Computer Use enabled in Hermes profile ${profile.name}.`);
      else prompter.warn(`Could not enable Computer Use in Hermes profile ${profile.name}: ${profile.computerUse.detail || 'enable failed'}`);
    }
    if (computerUseEnabled(values)) {
      const hostEnv = { ...configEnv };
      delete hostEnv.HERMES_HOME;
      const host = enableComputerUseToolset({
        runCommand,
        hermesCommand: String(values.HERMES_COMMAND || 'hermes').trim() || 'hermes',
        env: hostEnv,
      });
      if (host.ok) prompter.ok('Computer Use enabled in the default Hermes profile.');
      else prompter.warn(`Could not enable Computer Use in Hermes: ${host.detail || 'enable failed'}`);
    }
    const ticker = ensureCronTicker({ root: ROOT, home, runCommand });
    if (ticker.ok) prompter.ok('Bridge cron ticker installed (starts at boot).');
    else prompter.warn(`Could not install the bridge cron ticker: ${ticker.error}`);
  }
  const evidence = await prepareEvidenceForBranch(values).catch((error) => ({ error: error?.message ?? String(error) }));
  if (evidence.dir) {
    prompter.ok(
      `Evidence folder ready: ${evidence.dir}${evidence.added ? ' (added to .gitignore)' : ''}`,
    );
  } else {
    prompter.warn(`Could not create the evidence folder: ${evidence.error}`);
  }
  const harness = await ensureHarness(harnessDirFor(values));
  if (harness.ok) {
    prompter.ok(
      harness.created.length
        ? `Harness ready: ${harness.dir} (${harness.created.length} starter files)`
        : `Harness ready: ${harness.dir}`,
    );
  } else {
    prompter.warn(`Could not create the harness folder: ${harness.error}`);
  }
  const codeGraph = await offerCodeGraph({
    prompter,
    repos: chosen,
    agentBackend,
    hermesCommand: String(values.HERMES_COMMAND || 'hermes').trim() || 'hermes',
    runCommand,
    home,
    configEnv,
  });
  log(`gatelane: wrote ${envPath}`);
  return { written: true, envPath, values, evidenceDir: evidence.dir || '', harnessDir: harness.dir || '', codeGraph };
}

export async function addAnotherBridge({
  prompter,
  fetchImpl = fetch,
  cwd = process.cwd(),
  runCommand = spawnSync,
  sleep,
  log = console.log,
  home = homedir(),
  configEnv = process.env,
  licenseUrl,
  maxPolls = 200,
  freeEnvPath = join(ROOT, '.env'),
  seatDir = seatDirectory(),
} = {}) {
  const dir = gatelaneHome(home, configEnv);
  const installId = await ensureInstallId(seatDir);
  const paid = (await listPaidBridges(dir)).filter((bridge) => bridge.token);
  const free = await readEnvFile(freeEnvPath);
  if (free.values.TELEGRAM_BOT_TOKEN) {
    const registered = await registerFree({
      token: free.values.TELEGRAM_BOT_TOKEN,
      seatDir,
      fetchImpl,
      licenseUrl,
      env: configEnv,
    });
    if (!registered.ok) {
      prompter.fail(`${registered.error} Nothing was created.`);
      return { written: false, reason: 'license-down' };
    }
    if (!registered.free) {
      prompter.fail('The bridge in this checkout is not the free bridge this machine registered. Nothing was created.');
      return { written: false, reason: 'free-mismatch' };
    }
    await rememberFreeMark(seatDir, free.values.TELEGRAM_BOT_TOKEN);
  }
  const taken = new Set(paid.map((bridge) => bridge.token));
  if (free.values.TELEGRAM_BOT_TOKEN) taken.add(free.values.TELEGRAM_BOT_TOKEN);
  // `needed` is how many extra bridges this machine would have after this one, which
  // is also the seat quantity. The free bridge is not one of them. Seat files in the
  // real home count even when GATELANE_HOME points somewhere else. MAX_BRIDGES does
  // not grant these.
  let needed = Math.max(paid.length, await paidSeatCount(seatDir)) + 1;
  const base = String(licenseUrl ?? licenseBase(configEnv)).replace(/\/$/, '');
  if (!base) {
    prompter.fail('A second bridge is $50 a month. The license service URL is not set, so nothing was created.');
    return { written: false, reason: 'license-url' };
  }
  let allowance;
  try {
    allowance = await getAllowance(base, installId, fetchImpl);
  } catch (error) {
    prompter.fail(`Could not reach the license service (${error?.message || error}). Nothing was created.`);
    return { written: false, reason: 'license-down' };
  }
  if (!allowance.ok) {
    prompter.fail(allowance.error || 'The license service refused this machine. Nothing was created.');
    return { written: false, reason: 'license-refused' };
  }
  needed = Math.max(needed, (Number(allowance.usedExtra) || 0) + 1);
  if (allowance.blocked || allowance.allowedExtra < needed) {
    const opened = await openSeatCheckout({ prompter, fetchImpl, base, installId, needed, sleep, maxPolls });
    if (!opened) return { written: false, reason: 'unpaid' };
    try {
      allowance = await getAllowance(base, installId, fetchImpl);
    } catch (error) {
      prompter.fail(`Could not reach the license service (${error?.message || error}). Nothing was created.`);
      return { written: false, reason: 'license-down' };
    }
    if (!allowance.ok || allowance.blocked || allowance.allowedExtra < needed) {
      prompter.fail('The seat is not on this machine yet. Nothing was created.');
      return { written: false, reason: 'unpaid' };
    }
  }
  const serverMax = allowance.maxBridges || 1 + allowance.allowedExtra;
  const totalAfter = needed + 1;
  if (totalAfter > serverMax) {
    prompter.fail(`This machine may run ${serverMax} bridges. Nothing was created.`);
    return { written: false, reason: 'cap' };
  }
  const allowed = readWorkflowRules({ MAX_BRIDGES: free.values.MAX_BRIDGES ?? configEnv.MAX_BRIDGES }).maxBridges;
  if (totalAfter > allowed && existsSync(freeEnvPath)) {
    await writeEnvFile(freeEnvPath, { ...free.values, MAX_BRIDGES: String(totalAfter) }, free.order);
    prompter.info(`MAX_BRIDGES is now ${totalAfter} so this bridge can start. The seat is what allows it.`);
  }
  const id = newBridgeId();
  const envPath = bridgeEnvPath(dir, id);
  await mkdir(dirname(envPath), { recursive: true });
  const result = await runWizard({
    prompter,
    fetchImpl,
    cwd,
    envPath,
    runCommand,
    sleep,
    log,
    skipBridgeChoice: true,
    takenTokens: taken,
    home,
    configEnv,
    licenseUrl,
    maxPolls,
    seatDir,
  });
  return result.written ? { ...result, instanceId: id } : result;
}

async function openSeatCheckout({ prompter, fetchImpl, base, installId, needed, sleep, maxPolls }) {
  let checkout;
  try {
    checkout = await startCheckout(base, installId, needed, fetchImpl);
  } catch (error) {
    prompter.fail(`Could not start payment (${error?.message || error}). Nothing was created.`);
    return false;
  }
  if (!checkout.ok) {
    prompter.fail(checkout.error || 'Payment could not be started. Nothing was created.');
    return false;
  }
  if (checkout.alreadyAllowed) return true;
  prompter.line('');
  prompter.line('  Another bridge is $50 per month. Pay here, then this wizard continues:');
  prompter.line(`  ${checkout.url}`);
  if (checkout.portalUrl) prompter.line(`  Manage the subscription: ${checkout.portalUrl}`);
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    let allowance;
    try {
      allowance = await getAllowance(base, installId, fetchImpl);
    } catch {
      allowance = { ok: false };
    }
    if (allowance.ok && !allowance.blocked && allowance.allowedExtra >= needed) return true;
    if (attempt === maxPolls - 1) break;
    prompter.info('Waiting for Stripe to confirm the payment...');
    await wait(3000);
  }
  prompter.fail('Payment was not confirmed. Nothing was written. Run make wizard again after it shows as paid.');
  return false;
}

async function main() {
  const prompter = makePrompter();
  try {
    const result = await runWizard({ prompter });
    if (!result.written) {
      prompter.warn(`Setup stopped: ${result.reason}`);
      process.exitCode = 1;
      return;
    }
    prompter.blank();
    prompter.line(bold('  Checking the whole setup...'));
    const doctor = spawnSync(process.execPath, [join(ROOT, 'scripts/doctor.mjs')], {
      stdio: 'inherit',
      env: { ...process.env, GATELANE_ENV: result.envPath },
    });
    if (doctor.status !== 0) {
      prompter.warn('Doctor found problems above. Fix them, then run make doctor.');
      process.exitCode = 1;
      return;
    }
    const start = await prompter.yesNo('Start Gatelane now?', { defaultValue: true });
    if (start) {
      const started = startBridge(result.instanceId ? { id: result.instanceId, envFile: result.envPath } : {});
      if (!started.ok) {
        prompter.fail(started.error);
        process.exitCode = 1;
        return;
      }
      const pid = started.pid ? ` (pid ${started.pid})` : '';
      prompter.ok(
        started.already ? `Already running in the background${pid}.` : `Running in the background${pid}.`,
      );
      prompter.info(
        started.persistent
          ? 'It starts again at login, and reconnects if the network, hub, or session drops.'
          : `It reconnects if the network, hub, or session drops. It will not come back after a restart${started.warning ? `: ${started.warning}` : '.'}`,
      );
      prompter.info(`Log: ${started.logPath}`);
      prompter.info(`Stop it with: ${started.stop}`);
      return;
    }
    prompter.line(`\n  ${green('Ready.')} Run ${bold('make dev')} when you want it up.`);
    prompter.line(dim('  Rather not run it yourself? A managed option exists:'));
    prompter.line(dim('  https://calendar.app.google/6YbMgQQ2rw7WRaS39  (https://gatelane.net)'));
  } finally {
    prompter.close();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    console.error(red(`wizard failed: ${error?.stack ?? error}`));
    process.exitCode = 1;
  });
}
