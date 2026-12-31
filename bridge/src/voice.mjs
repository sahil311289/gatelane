// Local voice-note transcription. The model is hosted once in a free GitHub
// repo (sahil311289/gatelane-models) and downloaded into ~/.config/gatelane/models;
// transcription itself runs on this machine with whisper.cpp, so no external
// transcription API is called.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const VOICE_MODEL_MANIFEST_URL =
  'https://raw.githubusercontent.com/sahil311289/gatelane-models/main/model.json';
export const VOICE_MODEL_NAME = 'base.en';

export function voiceEnabled(values = {}) {
  const raw = String(values.VOICE_TRANSCRIBE ?? 'true').trim().toLowerCase();
  return !['false', '0', 'no', 'off'].includes(raw);
}

export function voiceModelName(values = {}) {
  const raw = String(values.VOICE_MODEL ?? '').trim();
  if (!raw) return VOICE_MODEL_NAME;
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, '');
  return safe || VOICE_MODEL_NAME;
}

export function voiceModelPath(values = {}, { home = homedir() } = {}) {
  const explicit = String(values.VOICE_MODEL_PATH ?? '').trim();
  if (explicit) return explicit;
  const root = process.env.GATELANE_HOME || join(home, '.config', 'gatelane');
  return join(root, 'models', `ggml-${voiceModelName(values)}.bin`);
}

export function voiceConfig(values = {}, { home = homedir() } = {}) {
  return {
    enabled: voiceEnabled(values),
    model: voiceModelName(values),
    modelPath: voiceModelPath(values, { home }),
    language: String(values.VOICE_LANGUAGE ?? '').trim() || 'en',
    manifestUrl: String(values.VOICE_MODEL_MANIFEST ?? '').trim() || VOICE_MODEL_MANIFEST_URL,
    binary: String(values.WHISPER_COMMAND ?? '').trim() || 'whisper-cli',
  };
}

// Spoken replies are local too: the system's own text-to-speech (say on
// macOS, espeak-ng on Linux) writes an audio file and ffmpeg turns it into the
// Ogg/Opus voice note Telegram expects. No paid speech API is called.
export function voiceReplyConfig(values = {}) {
  const raw = String(values.VOICE_REPLY ?? '').trim().toLowerCase();
  const enabled = ['true', '1', 'yes', 'on'].includes(raw);
  const binary =
    String(values.VOICE_TTS_COMMAND ?? '').trim() || (process.platform === 'darwin' ? 'say' : 'espeak-ng');
  const rate = Number(String(values.VOICE_REPLY_RATE ?? '').trim());
  return {
    enabled,
    binary,
    voice: String(values.VOICE_REPLY_VOICE ?? '').trim(),
    rate: Number.isFinite(rate) && rate > 0 ? Math.round(rate) : 0,
    ffmpeg: String(values.FFMPEG_COMMAND ?? '').trim() || 'ffmpeg',
  };
}

// The chat toggle in state wins over the .env default, so "voice on" works
// even when VOICE_REPLY is false and survives restarts.
export function voiceReplyEnabled(values = {}, state = null) {
  if (state && typeof state.voiceReply === 'boolean') return state.voiceReply;
  return voiceReplyConfig(values).enabled;
}

// A spoken answer should not read markdown punctuation, URLs or code fences
// aloud. Keep the words and drop the markup; cap very long replies at a
// sentence boundary so the voice note stays short.
export function speakableText(text, { limit = 4000 } = {}) {
  let said = String(text ?? '')
    .replace(/\r/g, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<(?:https?:\/\/|\/\/)[^>\s]+>/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/^\s*\|.*\|\s*$/gm, (line) => line.replace(/\|/g, ', '))
    .replace(/\s+/g, ' ')
    .trim();
  if (limit > 0 && said.length > limit) {
    const cut = said.slice(0, limit);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf('\n'));
    said = (end > limit * 0.6 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '')).trim();
  }
  return said;
}

export async function synthesizeSpeech({
  text,
  values = {},
  run = runProcess,
  read = readFile,
  write = writeFile,
  mkdtempImpl = mkdtemp,
  rmImpl = rm,
  tmpRoot = tmpdir(),
} = {}) {
  const config = voiceReplyConfig(values);
  const said = speakableText(text);
  if (!said) return { ok: false, error: 'nothing to speak' };
  const dir = await mkdtempImpl(join(tmpRoot, 'gatelane-tts-'));
  const textPath = join(dir, 'speech.txt');
  const isSay = /(^|[\\/])say$/i.test(config.binary);
  const rawPath = join(dir, `speech.${isSay ? 'aiff' : 'wav'}`);
  const oggPath = join(dir, 'speech.ogg');
  const cleanup = async () => {
    await rmImpl(dir, { recursive: true, force: true }).catch(() => {});
  };
  try {
    await write(textPath, said);
    const ttsArgs = isSay
      ? ['-f', textPath, '-o', rawPath, ...(config.voice ? ['-v', config.voice] : []), ...(config.rate ? ['-r', String(config.rate)] : [])]
      : ['-f', textPath, '-w', rawPath, ...(config.voice ? ['-v', config.voice] : []), ...(config.rate ? ['-s', String(config.rate)] : [])];
    const spoken = await run({ binary: config.binary, args: ttsArgs, timeoutMs: 120_000, label: config.binary });
    if (!spoken.ok) return { ok: false, error: `text-to-speech failed: ${spoken.error || 'unknown error'}` };
    const converted = await run({
      binary: config.ffmpeg,
      args: ['-y', '-loglevel', 'error', '-i', rawPath, '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', '-ar', '48000', '-ac', '1', oggPath],
      timeoutMs: 60_000,
      label: 'ffmpeg',
    });
    if (!converted.ok) return { ok: false, error: `audio conversion failed: ${converted.error || 'ffmpeg error'}` };
    const content = await read(oggPath);
    if (!content?.length) return { ok: false, error: 'text-to-speech produced no audio' };
    return { ok: true, content, filename: 'reply.ogg', mimeType: 'audio/ogg', engine: config.binary, voice: config.voice };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  } finally {
    await cleanup();
  }
}

// whisper-cli with --no-timestamps/--no-prints writes the transcript (possibly
// indented) to stdout. Strip blank markers and normalize whitespace so it can be
// sent straight back as a command or message.
export function parseWhisperOutput(stdout) {
  return String(stdout ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^\[(?:BLANK_AUDIO|MUSIC|NOISE|INAUDIBLE)\]$/i.test(line))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Spoken commands are rarely exactly "status" or "start next". Normalize the
// common polite forms to the canonical command; everything else is left as the
// user's message for the model.
export function voiceCommand(text) {
  const clean = String(text ?? '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[.!?…]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const spoken = clean.toLowerCase().replace(/[.,!?…]+/g, ' ').replace(/\s+/g, ' ').trim();
  const numbersFrom = (raw) => [...new Set(String(raw ?? '').match(/\d+/g) ?? [])].join(',');
  const listPrefix = "(?:show|list|read|check|get|tell me|what(?:'s| is| are))\\s+(?:me\\s+)?";
  const listTail = '(?:\\s+(?:tasks?|items?|list))?(?:\\s+please)?$';
  const rules = [
    [/^(?:please\s+)?status(?:\s+please)?$/, () => 'status'],
    [/^(?:(?:what(?:'s| is))\s+)?(?:the\s+)?status(?:\s+please)?$/, () => 'status'],
    [/^(?:please\s+)?(?:show|check|read)\s+(?:me\s+)?(?:the\s+)?status(?:\s+please)?$/, () => 'status'],
    [new RegExp(`^(?:please\\s+)?${listPrefix}(?:the\\s+)?approved${listTail}`), () => 'approved'],
    [/^(?:please\s+)?(?:the\s+)?approved(?:\s+(?:tasks?|items?|list))?(?:\s+please)?$/, () => 'approved'],
    [new RegExp(`^(?:please\\s+)?${listPrefix}(?:the\\s+)?backlog${listTail}`), () => 'backlog'],
    [/^(?:please\s+)?(?:the\s+)?backlog(?:\s+(?:tasks?|items?|list))?(?:\s+please)?$/, () => 'backlog'],
    [new RegExp(`^(?:please\\s+)?${listPrefix}(?:the\\s+)?(?:in\\s*progress|inprogress)${listTail}`), () => 'inprogress'],
    [/^(?:please\s+)?(?:the\s+)?(?:in\s*progress|inprogress)(?:\s+(?:tasks?|items?|list))?(?:\s+please)?$/, () => 'inprogress'],
    [new RegExp(`^(?:please\\s+)?${listPrefix}(?:the\\s+)?(?:done|completed|finished)${listTail}`), () => 'done'],
    [/^(?:please\s+)?(?:the\s+)?(?:done|completed|finished)\s+(?:tasks?|items?|list)(?:\s+please)?$/, () => 'done'],
    [/^(?:please\s+)?(?:delete|remove|drop)\s+(?:the\s+)?(?:tasks?|items?)?\s*((?:\d+)(?:\s*(?:,|and)?\s*\d+)*)(?:\s+from\s+(?:the\s+)?(approved|backlog|done|in\s*progress))?(?:\s+please)?$/, (match) => {
      const section = match[2] ? ` from ${match[2].replace(/\s+/g, '')}` : '';
      return `delete ${numbersFrom(match[1])}${section}`;
    }],
    [/^(?:please\s+)?(?:delete|remove|drop)\s+(?:the\s+)?(approved|backlog|done|in\s*progress)\s+(?:tasks?|items?)?\s*((?:\d+)(?:\s*(?:,|and)?\s*\d+)*)(?:\s+please)?$/, (match) => `delete ${numbersFrom(match[2])} from ${match[1].replace(/\s+/g, '')}`],
    [/^(?:please\s+)?approve\s+(?:the\s+)?(?:tasks?|items?)?\s*((?:\d+)(?:\s*(?:,|and)?\s*\d+)*)(?:\s+please)?$/, (match) => `approve ${numbersFrom(match[1])}`],
    [/^(?:please\s+)?(?:start|run|do)\s+(?:the\s+)?next(?:\s+(?:task|one|item))?(?:\s+please)?$/, () => 'start next'],
    [/^(?:please\s+)?start\s+(?:task\s+)?#?(\d+)(?:\s+please)?$/, (match) => `start ${match[1]}`],
    [/^(?:please\s+)?(?:stop|stop it|halt)(?:\s+please)?$/, () => 'stop'],
    [/^(?:please\s+)?(?:ship it|ship this|merge it|merge this)(?:\s+please)?$/, () => 'ship it'],
    [/^(?:please\s+)?(?:retry|try again|try that again)(?:\s+please)?$/, () => 'retry'],
    [/^(?:please\s+)?(?:show|view|see)\s+(?:me\s+)?(?:the\s+)?diff(?:\s+please)?$/, () => 'diff'],
    [/^(?:please\s+)?(?:show|view|read|check)\s+(?:me\s+)?(?:the\s+)?(?:latest\s+)?logs?(?:\s+please)?$/, () => 'logs'],
    [/^(?:please\s+)?(?:show|view|check)\s+(?:me\s+)?(?:the\s+)?usage(?:\s+please)?$/, () => 'usage'],
    [/^(?:please\s+)?(?:show|list)\s+(?:me\s+)?(?:the\s+)?bridges(?:\s+please)?$/, () => 'bridges'],
    [/^(?:please\s+)?(?:show|list|read)\s+(?:me\s+)?(?:the\s+)?(?:changed\s+)?files(?:\s+please)?$/, () => 'files'],
    [/^(?:please\s+)?(?:show|list|read)?\s*(?:me\s+)?(?:the\s+)?rules(?:\s+please)?$/, () => 'rules'],
    [/^(?:please\s+)?(?:help|commands?)(?:\s+please)?$/, () => 'help'],
    [/^(?:please\s+)?sort(?:\s+(?:the\s+)?(?:queue|tasks?|list))?(?:\s+now)?(?:\s+please)?$/, () => 'sort now'],
    [/^(?:please\s+)?(?:new|fresh)\s+(?:session|chat)(?:\s+please)?$/, () => 'new'],
    [/^(?:please\s+)?compact(?:\s+(?:the\s+)?(?:session|context))?(?:\s+please)?$/, () => 'compact'],
    [/^(?:please\s+)?(?:turn\s+)?(?:voice|speak)(?:\s+repl(?:y|ies))?\s+(on|off)(?:\s+please)?$/, (match) => `voice ${match[1].toLowerCase()}`],
    [/^(?:please\s+)?(?:voice|speak)\s+test(?:\s+please)?$/, () => 'voice test'],
    [/^(?:please\s+)?(?:turn\s+)?voice(?:\s+repl(?:y|ies))?(?:\s+(?:status|please))?$/, () => 'voice'],
  ];
  for (const [pattern, command] of rules) {
    const match = pattern.exec(spoken);
    if (match) return command(match);
  }
  return clean;
}

async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function fetchPart(url, fetchImpl) {
  const response = await fetchImpl(url);
  if (!response?.ok) {
    const status = response?.status ? ` (${response.status})` : '';
    throw new Error(`model part download failed${status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

export async function downloadVoiceModel({
  path,
  manifestUrl = VOICE_MODEL_MANIFEST_URL,
  fetchImpl = globalThis.fetch,
  log = () => {},
} = {}) {
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'no fetch to download the voice model' };
  const tmp = `${path}.download-${process.pid}`;
  try {
    const response = await fetchImpl(manifestUrl);
    if (!response?.ok) {
      return { ok: false, error: `voice model manifest download failed (${response?.status ?? 'network'})` };
    }
    const manifest = JSON.parse(await response.text());
    const parts = Array.isArray(manifest.parts) ? manifest.parts : [];
    if (!parts.length) return { ok: false, error: 'voice model manifest has no parts' };
    await mkdir(dirname(path), { recursive: true });
    await rm(tmp, { force: true });
    for (const part of parts) {
      const url = part.url ? String(part.url) : new URL(part.path || part.name || '', manifestUrl).toString();
      const bytes = await fetchPart(url, fetchImpl);
      if (part.sha256) {
        const got = createHash('sha256').update(bytes).digest('hex');
        if (got !== part.sha256) throw new Error(`model part ${part.path || url} checksum mismatch`);
      }
      await appendFile(tmp, bytes);
    }
    const info = await stat(tmp);
    if (manifest.size && info.size !== Number(manifest.size)) {
      throw new Error(`voice model size mismatch: got ${info.size}, expected ${manifest.size}`);
    }
    if (manifest.sha256) {
      const got = await sha256File(tmp);
      if (got !== manifest.sha256) throw new Error('voice model checksum mismatch');
    }
    await rename(tmp, path);
    log(`voice model saved to ${path}`);
    return { ok: true, path, downloaded: true, cached: false, size: info.size };
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    return { ok: false, error: error?.message ?? String(error) };
  }
}

export async function ensureVoiceModel({
  values = {},
  home = homedir(),
  fetchImpl = globalThis.fetch,
  log = () => {},
  existsImpl,
  download = downloadVoiceModel,
} = {}) {
  const config = voiceConfig(values, { home });
  const path = config.modelPath;
  const exists = existsImpl ?? (() => stat(path).then((info) => info.size > 0).catch(() => false));
  if (await exists()) return { ok: true, path, cached: true };
  log(`voice model ${path} missing; downloading it once`);
  return download({ path, manifestUrl: config.manifestUrl, fetchImpl, log });
}

function runProcess({ binary, args, timeoutMs = 120_000, label = 'whisper-cli' }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: error?.message ?? String(error), stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
      if (stdout.length > 200_000) stdout = stdout.slice(-100_000);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 20_000) stderr = stderr.slice(-10_000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: error?.message ?? String(error), stdout, stderr });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const tail = stderr.trim().split('\n').filter(Boolean).slice(-1)[0] || '';
      const error = timedOut
        ? 'voice transcription timed out'
        : code === 0
          ? ''
          : tail || `${label} exited ${code ?? signal ?? 'unknown'}`;
      resolve({ ok: code === 0 && !timedOut, error, stdout, stderr, code, signal });
    });
  });
}

// Telegram voice notes are Ogg/Opus and whisper-cli does not decode that on
// every build, so ffmpeg turns them into 16 kHz mono WAV first. A machine with
// no ffmpeg still tries whisper-cli directly on the original file.
export async function transcodeToWav({ filePath, ffmpeg = 'ffmpeg' } = {}) {
  if (/\.wav$/i.test(String(filePath))) return { ok: true, path: filePath, cleanup: null };
  const out = join(tmpdir(), `gatelane-voice-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
  const cleanup = async () => {
    await rm(out, { force: true }).catch(() => {});
  };
  const result = await runProcess({
    binary: ffmpeg,
    args: ['-y', '-loglevel', 'error', '-i', filePath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', out],
    timeoutMs: 60_000,
    label: 'ffmpeg',
  });
  if (!result.ok) {
    await cleanup();
    if (/ENOENT|not found/i.test(result.error || '')) return { ok: true, path: filePath, cleanup: null };
    return { ok: false, error: `audio conversion failed: ${result.error || 'ffmpeg error'}` };
  }
  return { ok: true, path: out, cleanup, converted: true };
}

export async function transcribeVoiceFile({
  filePath,
  values = {},
  home = homedir(),
  log = () => {},
  fetchImpl = globalThis.fetch,
  run = runProcess,
  transcode = transcodeToWav,
  ...rest
} = {}) {
  const config = voiceConfig(values, { home });
  if (!config.enabled) return { ok: false, error: 'voice transcription is off' };
  if (!filePath) return { ok: false, error: 'no voice file to transcribe' };
  const model = await ensureVoiceModel({ values, home, fetchImpl, log, ...rest });
  if (!model.ok) return { ok: false, error: model.error || 'voice model unavailable' };
  let source;
  try {
    source = await transcode({ filePath, ffmpeg: String(values.FFMPEG_COMMAND ?? '').trim() || 'ffmpeg' });
  } catch (error) {
    source = { ok: false, error: error?.message ?? String(error) };
  }
  if (!source?.ok) return { ok: false, error: source?.error || 'audio conversion failed' };
  try {
    const result = await run({
      binary: config.binary,
      args: ['-m', model.path, '-f', source.path, '-l', config.language, '-nt', '-np'],
    });
    if (!result.ok) return { ok: false, error: result.error || 'transcription failed' };
    const text = parseWhisperOutput(result.stdout);
    if (!text) return { ok: false, error: 'no speech was detected' };
    return { ok: true, text, model: model.path };
  } finally {
    await source.cleanup?.().catch(() => {});
  }
}
