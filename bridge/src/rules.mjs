// The workflow rules, in one place. Everything here is a value in .env, asked for
// by the wizard, shown again on a re-run with what you picked last time as the
// default. Nothing here is compiled in: change a rule by re-running the wizard.

export const RULE_DEFAULTS = {
  MAX_CONCURRENT_TASKS: '1',
  MAX_BRIDGES: '1',
  AUTO_START_NEXT: 'false',
  AUTO_UPDATE_MINUTES: '0',
  AUTO_SHIP: 'false',
  MERGE_REQUIRES_APPROVAL: 'true',
  REQUIRE_GATE: 'true',
  BRANCH_PREFIX: 'agent/',
  CONVENTIONAL_COMMITS: 'true',
  PR_MODE: 'false',
  MAX_TASKS_PER_DAY: '0',
  MAX_RUN_MINUTES_PER_DAY: '0',
};

const asBool = (value, fallback) => {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === '') return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
};

const asInt = (value, fallback, { min = 0 } = {}) => {
  const n = Number(String(value ?? '').trim());
  return Number.isInteger(n) && n >= min ? n : fallback;
};

// One normalised view of the rules, so no caller has to parse booleans by hand.
export function readRules(values = {}) {
  return {
    maxConcurrentTasks: asInt(values.MAX_CONCURRENT_TASKS, 1, { min: 1 }),
    maxBridges: asInt(values.MAX_BRIDGES, 1, { min: 1 }),
    autoStartNext: asBool(values.AUTO_START_NEXT, false),
    autoUpdateMinutes: asInt(values.AUTO_UPDATE_MINUTES, 0, { min: 0 }),
    autoShip: asBool(values.AUTO_SHIP, false),
    mergeRequiresApproval: asBool(values.MERGE_REQUIRES_APPROVAL, true),
    requireGate: asBool(values.REQUIRE_GATE, true),
    branchPrefix: String(values.BRANCH_PREFIX || RULE_DEFAULTS.BRANCH_PREFIX),
    conventionalCommits: asBool(values.CONVENTIONAL_COMMITS, true),
    prMode: asBool(values.PR_MODE, false),
    maxTasksPerDay: asInt(values.MAX_TASKS_PER_DAY, 0, { min: 0 }),
    maxRunMinutesPerDay: asInt(values.MAX_RUN_MINUTES_PER_DAY, 0, { min: 0 }),
  };
}

// How many bridges this machine may run. One is the free bridge. A larger number
// is a self-hosted allowance: the wizard creates the extra ones without a seat,
// which is what the owner's own machine uses to run three.
export function maxBridges(values = {}) {
  return readRules(values).maxBridges;
}

// `start` asks before opening another task. One at a time is the default because
// two agents in one repo fight over the working tree.
export function canStartAnother({ rules, openTasks = 0, target = 'next' }) {
  const open = Number(openTasks) || 0;
  if (open >= rules.maxConcurrentTasks) {
    return {
      ok: false,
      reason:
        rules.maxConcurrentTasks === 1
          ? 'one task at a time is the rule; wait for this one or finish it'
          : `${open} tasks are already open and the limit is ${rules.maxConcurrentTasks}`,
    };
  }
  void target;
  return { ok: true, open };
}

// The automatic update cadence: 0 means only when asked. Otherwise the next task
// may start on its own once the interval has passed since the last one.
export function dueForAutoUpdate({ lastRunAt = 0, now = Date.now(), everyMinutes = 0 } = {}) {
  const every = Number(everyMinutes) || 0;
  if (every <= 0) return { due: false, reason: 'automatic updates are off' };
  const since = Number(lastRunAt) || 0;
  if (!since) return { due: true, reason: 'nothing has run yet' };
  const minutes = (Number(now) - since) / 60_000;
  if (minutes < every) {
    return { due: false, reason: `next update in ${Math.ceil(every - minutes)} min` };
  }
  return { due: true, reason: `last run ${Math.round(minutes)} min ago` };
}

// What the chat says when you ask how it is set up.
export function describeRules(rules) {
  return [
    `tasks at a time: ${rules.maxConcurrentTasks}`,
    `start the next one automatically: ${rules.autoStartNext ? 'yes' : 'no'}`,
    'tasks start when you message, not on a timer',
    `merge without asking: ${rules.autoShip ? 'yes' : 'no'}`,
    `gate must pass: ${rules.requireGate ? 'yes' : 'no'}`,
    `branches: ${rules.branchPrefix}`,
    `conventional commit messages: ${rules.conventionalCommits ? 'yes' : 'no'}`,
    `pull requests instead of a local merge: ${rules.prMode ? 'yes' : 'no'}`,
    `daily cap: ${rules.maxTasksPerDay > 0 ? `${rules.maxTasksPerDay} tasks` : 'no task cap'} / ${rules.maxRunMinutesPerDay > 0 ? `${rules.maxRunMinutesPerDay} min` : 'no time cap'}`,
  ].join('\n');
}
