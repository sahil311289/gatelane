import assert from 'node:assert/strict';
import { test } from 'node:test';

import { agentSpeech, buildClineArgs, buildPrompt, extractCliUsage, readJsonLines, runCline, tailOutput } from '../src/cline.mjs';

test('the prompt carries the rules, the branch, the gate and the task', () => {
  const prompt = buildPrompt({
    task: 'Add a health endpoint.',
    rules: 'Never commit to main.',
    queueFile: 'QUEUE.md',
    branch: 'agent/health',
    gateCommand: 'npm test',
    extra: 'keep it small',
  });
  assert.match(prompt, /Follow the project rules/);
  assert.match(prompt, /Never commit to main\./);
  assert.match(prompt, /Any cron created in any of the bridges should survive system restarts/);
  assert.match(prompt, /Any cron created in a bridge reports back to that same bridge/);
  assert.match(prompt, /agent\/health/);
  assert.match(prompt, /npm test/);
  assert.match(prompt, /QUEUE\.md/);
  assert.match(prompt, /# Note from the user\nkeep it small/);
  assert.match(prompt, /# The task\nAdd a health endpoint\./);
  assert.doesNotMatch(prompt, /Estimate, then split/);
});

test('a CodeGraph note is rendered as its own section only when provided', () => {
  const prompt = buildPrompt({
    task: 'Add a health endpoint.',
    codeGraph: 'This repository has a CodeGraph index. Use `codegraph_explore` first.',
  });
  assert.match(prompt, /# Code graph\nThis repository has a CodeGraph index\. Use `codegraph_explore` first\./);
  const without = buildPrompt({ task: 'Add a health endpoint.' });
  assert.doesNotMatch(without, /# Code graph/);
});

test('the prompt names the branch evidence folder for screenshots and media', () => {
  const prompt = buildPrompt({
    task: 'Add a health endpoint.',
    queueFile: 'QUEUE.md',
    branch: 'agent/health',
    evidenceDir: '/queue/.evidence/agent/health',
  });
  assert.match(prompt, /# Screenshots and media/);
  assert.match(prompt, /\/queue\/.evidence\/agent\/health/);
  assert.match(prompt, /Never leave media in \/tmp/);
  const without = buildPrompt({ task: 'Add a health endpoint.', queueFile: 'QUEUE.md', branch: 'agent/health' });
  assert.doesNotMatch(without, /# Screenshots and media/);
});

test('a conversation prompt is only the user sentence', () => {
  const prompt = buildPrompt({
    mode: 'chat',
    task: 'why is it taking so long?',
    rules: 'Never commit to main. Run the full report after every edit.',
    queueFile: 'QUEUE.md',
    branch: 'agent/never-used',
    gateCommand: 'npm test',
    queueText: 'approved 1 · in progress 0 · done 2 · backlog 2',
    history: [
      { role: 'user', text: 'Mark 1 as done' },
      { role: 'assistant', text: 'Marked approved task 1 done.' },
    ],
  });
  assert.equal(prompt, 'why is it taking so long?');
});

test('a picked task is estimated, and split into named chunks when it is too big', () => {
  const prompt = buildPrompt({
    task: 'Rebuild the export pipeline.',
    queueFile: 'QUEUE.md',
    branch: 'agent/export',
    picked: true,
  });
  assert.match(prompt, /# Estimate, then split/);
  assert.match(prompt, /Estimate this task before you edit/);
  assert.match(prompt, /chunks named A\., B\., C/);
  assert.match(prompt, /one at a time/);
  assert.match(prompt, /first one that is not done/);
  assert.match(prompt, /# The task\nRebuild the export pipeline\./);
});

test('the args are the documented cline flags', () => {
  const args = buildClineArgs({
    prompt: 'do it',
    cwd: '/repo',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    provider: 'openrouter',
    apiKey: 'sk-or-x',
    system: 'be brief',
    timeoutSeconds: 600,
  });
  assert.deepEqual(args, [
    '--cwd', '/repo',
    '--provider', 'openrouter',
    '--model', 'deepseek/deepseek-v4.1-flash-1017',
    '--key', 'sk-or-x',
    '--system', 'be brief',
    '--auto-approve', 'true',
    '--json',
    '--timeout', '600',
    'do it',
  ]);
  const acting = buildClineArgs({ prompt: 'edit it', act: true, system: 'Edit the code.' });
  assert.equal(acting[acting.indexOf('--system') + 1], 'Edit the code.');
  assert.ok(acting.includes('--act'));
  assert.ok(acting.indexOf('--act') < acting.indexOf('--json'));

  const thinking = buildClineArgs({ prompt: 'think', thinking: 'high', compaction: 'basic' });
  assert.equal(thinking[thinking.indexOf('--thinking') + 1], 'high');
  assert.equal(thinking[thinking.indexOf('--compaction') + 1], 'basic');
});

test('a run that exits cleanly is ok and keeps its output', async () => {
  const result = await runCline({
    command: process.execPath,
    args: ['-e', "console.log('hello from cline')"],
    timeoutMs: 10_000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /hello from cline/);
});

test('a non-zero exit is a failure with its code', async () => {
  const result = await runCline({
    command: process.execPath,
    args: ['-e', "console.error('boom'); process.exit(3)"],
    timeoutMs: 10_000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 3);
  assert.match(result.output, /boom/);
  assert.match(result.error, /exited 3/);
});

test('a hung run is killed and reported as timed out', async () => {
  const started = Date.now();
  const result = await runCline({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 60000)'],
    timeoutMs: 1_000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.match(result.error, /stopped after/);
  assert.ok(Date.now() - started < 20_000, 'it does not wait for the child');
});

test('a command that does not exist fails without throwing', async () => {
  const result = await runCline({ command: '/nonexistent/cline', args: [], timeoutMs: 1_000 });
  assert.equal(result.ok, false);
  assert.match(result.error, /ENOENT|spawn/);
});

test('output is trimmed from the top for the chat, and json lines are parsed', () => {
  const long = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');
  const tail = tailOutput(long, 3);
  assert.match(tail, /7 earlier lines/);
  assert.match(tail, /line 10/);

  const events = readJsonLines('{"type":"say","text":"a"}\nnot json\n{"type":"done"}');
  assert.equal(events.length, 2);
  assert.equal(events[1].type, 'done');
});

test('chat keeps the model message and drops the tool trace', () => {
  const output = [
    '{"type":"say","say":"api_req_started","text":"1200 tokens"}',
    '{"type":"say","say":"text","text":"Looking.","partial":true}',
    '{"type":"say","say":"text","text":"Two tasks are waiting. Fix login is still open.","partial":false}',
    '{"type":"say","say":"completion_result","text":"I left the code alone."}',
    'agent says hi',
  ].join('\n');
  const speech = agentSpeech(output);
  assert.match(speech, /Two tasks are waiting/);
  assert.match(speech, /I left the code alone/);
  assert.doesNotMatch(speech, /Looking\./);
  assert.doesNotMatch(speech, /tokens/);
  assert.doesNotMatch(speech, /agent says hi/);
  assert.equal(agentSpeech('agent says hi'), 'agent says hi');
});

test('CLI usage events give totals, peak context and call count', () => {
  const output = [
    JSON.stringify({ type: 'agent_event', event: { type: 'usage', inputTokens: 3000, outputTokens: 80, totalInputTokens: 3000, totalOutputTokens: 80, totalCost: 0.0002 } }),
    JSON.stringify({ type: 'agent_event', event: { type: 'usage', inputTokens: 9000, outputTokens: 50, reasoningTokenCount: 20, totalInputTokens: 12000, totalOutputTokens: 130, totalCost: 0.0005 } }),
  ].join('\n');
  const usage = extractCliUsage(output);
  assert.equal(usage.ok, true);
  assert.equal(usage.inputTokens, 12000);
  assert.equal(usage.outputTokens, 130);
  assert.equal(usage.peakInputTokens, 9000);
  assert.equal(usage.reasoningTokens, 20);
  assert.equal(usage.calls, 2);
  assert.equal(usage.cost, 0.0005);
  assert.equal(extractCliUsage('no json here').ok, false);
});

test('chat keeps a Cline 3 text event and a submit_and_exit summary', () => {
  const output = [
    JSON.stringify({ type: 'agent_event', event: { type: 'content_start', contentType: 'text', text: 'Looking.' } }),
    JSON.stringify({ type: 'agent_event', event: { type: 'content_end', contentType: 'text', text: 'The login form now checks the empty email.' } }),
    JSON.stringify({ type: 'agent_event', event: { type: 'tool', toolName: 'submit_and_exit', input: { summary: 'Checked the empty email and left the rest of the form alone.' } } }),
  ].join('\n');
  const speech = agentSpeech(output);
  assert.match(speech, /empty email/);
  assert.match(speech, /left the rest of the form alone/);
  assert.doesNotMatch(speech, /^Looking\./m);
});
