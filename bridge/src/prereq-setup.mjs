// Setup-time installs for the tools the bridge needs before it can run: git and
// the chosen agent CLI (Hermes or Cline). Uses Homebrew when present, npm for
// Cline, and the official Hermes installer script; anything that cannot be
// installed automatically comes back as a manual command.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { findBrew, findCommand } from './voice-setup.mjs';

export const HERMES_INSTALL_COMMAND = 'curl -fsSL https://hermesagent.com/install.sh | bash';
export const CLINE_NPM_PACKAGE = 'cline';
export const CLINE_BREW_FORMULA = 'cline';

export function missingPrerequisites({ agentBackend = 'hermes', locate } = {}) {
  const missing = [];
  if (!locate('git')) missing.push('git');
  const agent = agentBackend === 'cline' ? 'cline' : 'hermes';
  if (!locate(agent)) missing.push(agent);
  return missing;
}

// One install plan per missing tool, or a manual command when this machine has
// no installer for it. Tests read these commands directly.
export function prereqInstallPlan({
  missing = [],
  agentBackend = 'hermes',
  brewPath = '',
  npmPath = '',
  platform = process.platform,
} = {}) {
  const plans = [];
  const apt = platform === 'linux' ? 'sudo apt-get install -y' : '';
  for (const name of missing) {
    if (name === 'git') {
      if (brewPath) {
        plans.push({ name, label: 'git', command: brewPath, args: ['install', 'git'], display: 'brew install git' });
      } else {
        plans.push({ name, label: 'git', manual: `${apt ? `${apt} git` : 'brew install git'}`, installable: false });
      }
      continue;
    }
    if (name === 'cline') {
      if (npmPath) {
        plans.push({
          name,
          label: 'Cline',
          command: npmPath,
          args: ['install', '-g', CLINE_NPM_PACKAGE],
          display: `npm install -g ${CLINE_NPM_PACKAGE}`,
        });
      } else if (brewPath) {
        plans.push({
          name,
          label: 'Cline',
          command: brewPath,
          args: ['install', CLINE_BREW_FORMULA],
          display: `brew install ${CLINE_BREW_FORMULA}`,
        });
      } else {
        plans.push({ name, label: 'Cline', manual: `npm i -g ${CLINE_NPM_PACKAGE}`, installable: false });
      }
      continue;
    }
    if (name === 'hermes') {
      plans.push({
        name,
        label: 'Hermes',
        command: 'bash',
        args: ['-lc', HERMES_INSTALL_COMMAND],
        display: HERMES_INSTALL_COMMAND,
      });
    }
  }
  return plans;
}

function resultDetail(result) {
  if (!result) return '';
  const text = String(result.stderr ?? '').trim() || String(result.stdout ?? '').trim();
  const line = text.split('\n').map((part) => part.trim()).filter(Boolean).slice(-1)[0] || '';
  return line.slice(0, 240) || String(result.error?.message ?? result.error ?? '').slice(0, 240);
}

// After installing Hermes or Cline the binary can land in a directory the
// wizard's current PATH does not include yet (for example ~/.local/bin).
function locateAfterInstall(name, find, runCommand, platform, exists) {
  const direct = find(name);
  if (direct) return direct;
  if (platform !== 'win32') {
    const login = runCommand('bash', ['-lc', `command -v ${name}`], { encoding: 'utf8' });
    const fromLogin = String(login?.stdout ?? '').split('\n')[0].trim();
    if (login?.status === 0 && fromLogin) return fromLogin;
  }
  const homeCandidates = [join(homedir(), '.local', 'bin', name), join(homedir(), '.npm-global', 'bin', name)];
  for (const candidate of homeCandidates) {
    if (exists(candidate)) return candidate;
  }
  return '';
}

export async function ensurePrerequisites({
  agentBackend = 'hermes',
  prompter,
  runCommand = spawnSync,
  find,
  platform = process.platform,
  installImpl,
  exists = existsSync,
  timeoutMs = 15 * 60_000,
} = {}) {
  if (!prompter) throw new Error('ensurePrerequisites needs a prompter');
  const locate = find ?? ((name) => findCommand(name, runCommand, platform));
  let missing = missingPrerequisites({ agentBackend, locate });
  if (!missing.length) return { ok: true, installed: [], missing: [] };

  const brewPath = findBrew({ find: locate, runCommand, platform, exists });
  const npmPath = locate('npm');
  const plans = prereqInstallPlan({ missing, agentBackend, brewPath, npmPath, platform });
  const installable = plans.filter((plan) => plan.installable !== false);
  const labels = missing.map((name) => (name === 'cline' ? 'Cline' : name)).join(', ');
  const manualLines = plans
    .map((plan) => plan.display || plan.manual)
    .filter(Boolean);

  if (!installable.length) {
    prompter.warn(`Missing required tools: ${labels}.`);
    for (const line of manualLines) prompter.info(`Install it with: ${line}`);
    return { ok: false, reason: 'manual', missing, manual: manualLines };
  }

  const install = await prompter.yesNo(`Install the missing tools now (${labels})?`, { defaultValue: true });
  if (!install) {
    prompter.warn(`Missing required tools: ${labels}.`);
    for (const line of manualLines) prompter.info(`Install them later: ${line}`);
    return { ok: false, reason: 'declined', missing, manual: manualLines };
  }

  const installed = [];
  const failed = [];
  for (const plan of installable) {
    prompter.info(`Running ${plan.display} (this can take a minute or two)...`);
    let result;
    try {
      result = installImpl
        ? await installImpl({ command: plan.command, args: plan.args, plan })
        : runCommand(plan.command, plan.args, { encoding: 'utf8', timeout: timeoutMs });
    } catch (error) {
      result = { status: 1, stderr: error?.message ?? String(error) };
    }
    if (result?.status === 0) installed.push(plan.name);
    else failed.push({ name: plan.name, detail: resultDetail(result), display: plan.display });
  }

  missing = missingPrerequisites({
    agentBackend,
    locate: (name) => locateAfterInstall(name, locate, runCommand, platform, exists),
  });
  if (!missing.length) {
    prompter.ok('Required tools ready: git and the agent CLI');
    return { ok: true, installed, missing: [] };
  }
  const failedNames = missing.map((name) => (name === 'cline' ? 'Cline' : name)).join(', ');
  const detail = failed.map((item) => `${item.display}: ${item.detail}`).filter(Boolean)[0] || '';
  prompter.warn(`Could not install ${failedNames}${detail ? `: ${detail}` : ''}.`);
  for (const line of manualLines) prompter.info(`Try manually: ${line}`);
  return { ok: false, reason: 'install-failed', missing, manual: manualLines, error: detail };
}