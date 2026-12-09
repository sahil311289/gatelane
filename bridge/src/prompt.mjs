// Terminal prompts for the wizard: no dependencies, no colours when they would
// only make a log file harder to read.

import { createInterface } from 'node:readline/promises';
import process from 'node:process';

const useColour = process.stdout.isTTY && !process.env.NO_COLOR;

const paint = (code) => (s) => (useColour ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const bold = paint('1');
export const dim = paint('2');
export const green = paint('32');
export const yellow = paint('33');
export const red = paint('31');
export const cyan = paint('36');

export function makePrompter({ input = process.stdin, output = process.stdout } = {}) {
  const rl = createInterface({ input, output, terminal: Boolean(input.isTTY) });

  const write = (line = '') => output.write(`${line}\n`);

  const prompter = {
    close() {
      rl.close();
    },

    line(text = '') {
      write(text);
    },

    blank() {
      write();
    },

    step(n, total, title) {
      write(`\n${cyan(`[${n}/${total}]`)} ${bold(title)}`);
    },

    info(text) {
      write(`      ${dim(text)}`);
    },

    ok(text) {
      write(`      ${green('✓')} ${text}`);
    },

    warn(text) {
      write(`      ${yellow('!')} ${text}`);
    },

    fail(text) {
      write(`      ${red('✗')} ${text}`);
    },

    // A line with a default you can accept with Enter.
    async ask(label, { defaultValue = '', help = '', validate } = {}) {
      if (help) write(`      ${dim(help)}`);
      for (;;) {
        const suffix = defaultValue ? dim(` [${defaultValue}]`) : '';
        const answer = (await rl.question(`  ${bold(label)}${suffix}: `)).trim();
        const value = answer === '' ? defaultValue : answer;
        if (validate) {
          const problem = validate(value);
          if (problem) {
            prompter.fail(problem);
            continue;
          }
        }
        return value;
      }
    },

    // Same, but the typed characters are hidden. Validity is checked by the
    // caller, which is the only place that knows what a good secret looks like.
    async secret(label, { help = '', validate } = {}) {
      if (help) write(`      ${dim(help)}`);
      for (;;) {
        const answer = await askHidden(rl, output, `  ${bold(label)}: `);
        const value = answer.trim();
        if (validate) {
          const problem = validate(value);
          if (problem) {
            prompter.fail(problem);
            continue;
          }
        }
        return value;
      }
    },

    // Numbered list. Returns the chosen value.
    async choice(label, options, { defaultValue } = {}) {
      write(`  ${bold(label)}`);
      options.forEach((option, index) => {
        const marker = option.value === defaultValue ? green('*') : ' ';
        const hint = option.hint ? dim(` — ${option.hint}`) : '';
        write(`   ${marker} ${index + 1}. ${option.label}${hint}`);
      });
      for (;;) {
        const fallback = String(options.findIndex((o) => o.value === defaultValue) + 1);
        const answer = (await rl.question(`  Choose 1-${options.length}${defaultValue ? ` [${fallback}]` : ''}: `)).trim();
        const picked = answer === '' ? Number(fallback || '1') : Number(answer);
        if (Number.isInteger(picked) && picked >= 1 && picked <= options.length) {
          return options[picked - 1].value;
        }
        prompter.fail(`Enter a number from 1 to ${options.length}.`);
      }
    },

    // Numbered list, more than one answer. "all" selects every option.
    async chooseMany(label, options, { defaultValues = [] } = {}) {
      write(`  ${bold(label)}`);
      const selected = new Set(defaultValues);
      const allDefault = options.length > 0 && options.every((option) => selected.has(option.value));
      const fallbackNumbers = options
        .map((option, index) => (selected.has(option.value) ? String(index + 1) : ''))
        .filter(Boolean)
        .join(',');
      const enterMeans = allDefault || !fallbackNumbers ? 'all' : fallbackNumbers;
      options.forEach((option, index) => {
        const marker = selected.has(option.value) ? green('*') : ' ';
        const hint = option.hint ? dim(` — ${option.hint}`) : '';
        write(`   ${marker} ${index + 1}. ${option.label}${hint}`);
      });
      write(`      ${dim('Numbers separated by commas, or all.')}`);
      for (;;) {
        const answer = (await rl.question(`  Choose [${enterMeans}]: `)).trim();
        const picked = parseSelection(answer === '' ? enterMeans : answer, options);
        if (picked?.length) return picked;
        prompter.fail(`Enter numbers from 1 to ${options.length}, separated by commas, or all.`);
      }
    },

    async yesNo(label, { defaultValue = true } = {}) {
      const hint = defaultValue ? 'Y/n' : 'y/N';
      for (;;) {
        const answer = (await rl.question(`  ${bold(label)} ${dim(`[${hint}]`)}: `)).trim().toLowerCase();
        if (answer === '') return defaultValue;
        if (['y', 'yes'].includes(answer)) return true;
        if (['n', 'no'].includes(answer)) return false;
        prompter.fail('Answer y or n.');
      }
    },

    async confirm(word) {
      const answer = await rl.question(`\n  Type ${bold(word)} to confirm: `);
      return answer.trim().toLowerCase() === word.toLowerCase();
    },
  };

  return prompter;
}

function parseSelection(answer, options) {
  const text = String(answer ?? '').trim();
  if (!text || text.toLowerCase() === 'all' || text === '*') return options.map((option) => option.value);
  const picked = [];
  for (const token of text.split(/[\s,]+/).filter(Boolean)) {
    const index = Number(token);
    if (!Number.isInteger(index) || index < 1 || index > options.length) return null;
    picked.push(options[index - 1].value);
  }
  return [...new Set(picked)];
}

// readline/promises has no hidden input, so the echo is muted around the read
// and redrawn afterwards. On a terminal where this is ignored the secret is
// still never written to disk or logged.
function askHidden(rl, output, prompt) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    const listener = (chunk) => {
      // rewrite the line so the characters are not visible
      if (output.isTTY) {
        output.write(`\r${prompt}`);
      }
      void chunk;
    };
    const wasMuted = rl._writeToOutput;
    rl._writeToOutput = function muted() {};
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.on('data', listener);
    rl.question(prompt).then((answer) => {
      stdin.removeListener('data', listener);
      rl._writeToOutput = wasMuted;
      if (stdin.isTTY) stdin.setRawMode(Boolean(wasRaw));
      output.write('\n');
      resolve(answer);
    });
  });
}
