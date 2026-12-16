// Wizard-side voice tooling check/install. The bridge needs whisper-cli
// (whisper.cpp) and ffmpeg for local voice notes; if either is missing we offer
// to install the missing Homebrew formulas, then verify the binaries are on PATH.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import process from 'node:process';

export const VOICE_PACKAGES = [
  { command: 'whisper-cli', brew: 'whisper.cpp', label: 'whisper.cpp (whisper-cli)' },
  { command: 'ffmpeg', brew: 'ffmpeg', label: 'ffmpeg' },
];

const BREW_FALLBACKS = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew', '/home/linuxbrew/.linuxbrew/bin/brew'];

export function findCommand(name, runCommand = spawnSync, platform = process.platform) {
  const probe = platform === 'win32' ? 'where' : 'which';
  const out = runCommand(probe, [name], { encoding: 'utf8' });
  if (out?.status !== 0) return '';
  return String(out.stdout ?? '').split('\n')[0].trim();
}

export function findBrew({ find, runCommand = spawnSync, platform = process.platform, exists = existsSync } = {}) {
  const locate = find ?? ((name) => findCommand(name, runCommand, platform));
  const onPath = locate('brew');
  if (onPath) return onPath;
  for (const candidate of BREW_FALLBACKS) {
    if (exists(candidate)) return candidate;
  }
  return '';
}

export function voiceInstallCommand(missing = [], { platform = process.platform } = {}) {
  const packages = [...new Set((missing ?? []).map((item) => item?.brew).filter(Boolean))];
  if (!packages.length) return '';
  if (platform === 'darwin' || platform === 'linux') return `brew install ${packages.join(' ')}`;
  return packages.join(', ');
}

function resultDetail(result) {
  if (!result) return '';
  const text = String(result.stderr ?? '').trim() || String(result.stdout ?? '').trim();
  const line = text.split('\n').map((part) => part.trim()).filter(Boolean).slice(-1)[0] || '';
  return line.slice(0, 240) || String(result.error?.message ?? result.error ?? '').slice(0, 240);
}

export async function ensureVoicePackages({
  prompter,
  runCommand = spawnSync,
  find,
  platform = process.platform,
  installImpl,
  exists = existsSync,
} = {}) {
  if (!prompter) throw new Error('ensureVoicePackages needs a prompter');
  const locate = find ?? ((name) => findCommand(name, runCommand, platform));
  const missingNow = () => VOICE_PACKAGES.filter((item) => !locate(item.command));
  let missing = missingNow();
  if (!missing.length) {
    prompter.ok('voice tools ready: whisper-cli and ffmpeg');
    return { ok: true, installed: [], missing: [] };
  }
  const manual = voiceInstallCommand(missing, { platform });
  const labels = missing.map((item) => item.label).join(', ');
  const brewPath = findBrew({ find: locate, runCommand, platform, exists });
  if (!brewPath) {
    prompter.warn(`Missing voice tools: ${labels}.`);
    prompter.info(`Install Homebrew from https://brew.sh, then run: ${manual || labels}`);
    const turnOff = await prompter.yesNo('Turn voice transcription off until those packages are installed?', {
      defaultValue: true,
    });
    return { ok: false, reason: 'no-brew', missing: missing.map((item) => item.command), manual, turnOff };
  }
  const install = await prompter.yesNo(`Install ${labels} with Homebrew now?`, { defaultValue: true });
  if (!install) {
    prompter.warn(`Missing voice tools: ${labels}.`);
    prompter.info(`Install them later: ${manual}`);
    const turnOff = await prompter.yesNo('Turn voice transcription off until then?', { defaultValue: true });
    return { ok: false, reason: 'declined', missing: missing.map((item) => item.command), manual, turnOff };
  }
  const packages = [...new Set(missing.map((item) => item.brew).filter(Boolean))];
  const args = ['install', ...packages];
  prompter.info(`Running ${manual} (this can take a minute or two)…`);
  let result;
  try {
    result = installImpl
      ? await installImpl({ command: brewPath, args })
      : runCommand(brewPath, args, { encoding: 'utf8', timeout: 15 * 60_000 });
  } catch (error) {
    result = { status: 1, stderr: error?.message ?? String(error) };
  }
  missing = missingNow();
  if (!missing.length) {
    const where = VOICE_PACKAGES.map((item) => `${item.command} at ${locate(item.command)}`).join(', ');
    prompter.ok(`voice tools installed: ${where}`);
    return { ok: true, installed: packages, missing: [] };
  }
  const failed = missing.map((item) => item.label).join(', ');
  const detail = resultDetail(result);
  prompter.warn(`Homebrew could not install ${failed}${detail ? `: ${detail}` : ''}.`);
  prompter.info(`Try manually: ${manual}`);
  const turnOff = await prompter.yesNo('Turn voice transcription off until those packages are installed?', {
    defaultValue: true,
  });
  return {
    ok: false,
    reason: 'install-failed',
    missing: missing.map((item) => item.command),
    manual,
    turnOff,
    error: detail,
  };
}
