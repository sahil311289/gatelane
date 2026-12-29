#!/usr/bin/env node
// Runs due cron jobs for every Gatelane bridge Hermes profile. Installed as the
// persistent `dev.gatelane.cron-tick` scheduler so bridge crons fire after a
// reboot even though the host gateway leaves those profiles standalone.

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { tickBridgeProfiles } from '../bridge/src/hermes-profile.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export function main(argv = process.argv.slice(2), { home = homedir(), log = console.log } = {}) {
  const command = argv.includes('--hermes') ? argv[argv.indexOf('--hermes') + 1] : process.env.HERMES_COMMAND || '';
  const result = tickBridgeProfiles({
    home,
    command,
    detached: true,
    log: (line) => log(`${new Date().toISOString()} ${line}`),
  });
  log(`${new Date().toISOString()} bridge cron tick: ${result.profiles.length} profile(s), ${result.ok ? 'ok' : 'errors'}`);
  for (const profile of result.profiles) {
    if (!profile.ok) log(`  ${profile.name}: ${profile.detail}`);
  }
  return result.ok ? 0 : 1;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = main();
}

export { ROOT, join };
