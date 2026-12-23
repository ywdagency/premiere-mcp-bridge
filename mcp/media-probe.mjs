// Fixed ffmpeg/ffprobe invocations over one already-authorized file. No shell and no caller-supplied options.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import protocol from '../build/lib/bridge-protocol.cjs';
const { BridgeError } = protocol;

export const SAMPLE_RATE = 8000;
export const WINDOWS_PER_SECOND = 100;
const WINDOW = SAMPLE_RATE / WINDOWS_PER_SECOND;
const FLOOR_DB = -96;
const EXTENSIONS = new Set(['.mov', '.mp4', '.m4v', '.mxf', '.mkv', '.webm', '.avi', '.mts', '.m2ts', '.mpg', '.mpeg', '.3gp',
  '.wav', '.mp3', '.m4a', '.aac', '.aif', '.aiff', '.flac', '.ogg']);
// Containers only: playlists and concat scripts could name other files or network addresses.
const INPUT = ['-protocol_whitelist', 'file,pipe',
  '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mxf,avi,mpegts,mpeg,wav,w64,mp3,aac,aiff,flac,ogg'];

async function findTool(name) {
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  const folders = [process.env.PREMIERE_MCP_FFMPEG_DIR, ...(process.env.PATH ?? '').split(delimiter),
    ...(process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'])];
  for (const folder of folders) {
    if (!folder || !isAbsolute(folder)) continue;
    const path = join(folder, file);
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch { /* Try the next folder. */ }
  }
  throw new BridgeError('FFMPEG_NOT_FOUND',
    `Audio measurement and export checks need ${name}. Install FFmpeg, or set PREMIERE_MCP_FFMPEG_DIR to its folder.`);
}

async function run(name, args, { signal, deadline, onData }) {
  const tool = await findTool(name);
  if (signal?.aborted) throw new BridgeError('REQUEST_CANCELLED', 'The request was cancelled.');
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new BridgeError('MEASUREMENT_TIMEOUT', 'The measurement took too long. Use a shorter range.');
  return new Promise((resolve, reject) => {
    const child = spawn(tool, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let errors = '', reason;
    const stop = (error) => { reason ??= error; child.kill('SIGKILL'); };
    const timer = setTimeout(() => stop(new BridgeError('MEASUREMENT_TIMEOUT',
      'The measurement took too long. Use a shorter range.')), remaining);
    const abort = () => stop(new BridgeError('REQUEST_CANCELLED', 'The request was cancelled.'));
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk) => { try { onData(chunk); } catch (error) { stop(error); } });
    child.stderr.on('data', (chunk) => { errors = (errors + chunk).slice(-16384); });
    const finish = (settle) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); settle(); };
    child.on('error', () => finish(() => reject(new BridgeError('MEDIA_UNREADABLE', `${name} could not be started.`))));
    child.on('close', (code) => finish(() => {
      if (reason) reject(reason);
      // Tool messages contain private paths, so they are never echoed.
      else if (code !== 0) reject(new BridgeError('MEDIA_UNREADABLE', 'The file or its requested audio stream could not be read. It may be incomplete or have no audio.'));
      else resolve(errors);
    }));
  });
}

export function assertMediaExtension(path) {
  if (!EXTENSIONS.has(extname(path).toLowerCase()))
    throw new BridgeError('UNSUPPORTED_MEDIA', 'This is not a supported audio or video container.');
}

/** Mono 8 kHz samples of one audio stream, streamed to onSamples(Int16Array). */
async function decode(path, { start = 0, duration, audioStream = 0 }, onSamples, control) {
  assertMediaExtension(path);
  let carry = Buffer.alloc(0);
  await run('ffmpeg', ['-nostdin', '-v', 'error', ...INPUT, '-ss', start.toFixed(6), '-t', duration.toFixed(6),
    '-i', `file:${path}`, '-map', `0:a:${audioStream}`, '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1'], {
    ...control,
    onData(chunk) {
      const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const count = bytes.length >> 1, samples = new Int16Array(count);
      for (let i = 0; i < count; i++) samples[i] = bytes.readInt16LE(i * 2);
      carry = Buffer.from(bytes.subarray(count * 2));
      onSamples(samples);
    },
  });
}

export async function readSamples(path, range, control) {
  const parts = [];
  await decode(path, range, (samples) => parts.push(samples), control);
  const all = new Float64Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}

/** RMS level in dBFS for every 10 ms. */
export async function readLevels(path, range, control) {
  const levels = [];
  let sum = 0, filled = 0;
  await decode(path, range, (samples) => {
    for (const sample of samples) {
      sum += sample * sample;
      if (++filled === WINDOW) {
        const rms = Math.sqrt(sum / WINDOW) / 32768;
        levels.push(rms > 0 ? Math.max(FLOOR_DB, 20 * Math.log10(rms)) : FLOOR_DB);
        sum = 0; filled = 0;
      }
    }
  }, control);
  return Float64Array.from(levels);
}

export async function probeFile(path, control) {
  assertMediaExtension(path);
  let text = '';
  await run('ffprobe', ['-v', 'error', ...INPUT, '-show_entries',
    'format=format_name,duration,bit_rate:stream=codec_type,codec_name,profile,width,height,avg_frame_rate,pix_fmt,color_space,duration,bit_rate,sample_rate,channels:stream_disposition=attached_pic',
    '-of', 'json', `file:${path}`], { ...control, onData(chunk) {
    text += chunk;
    if (text.length > 1000000) throw new BridgeError('MEDIA_UNREADABLE', 'The file reports too many streams.');
  } });
  try { return JSON.parse(text); }
  catch { throw new BridgeError('MEDIA_UNREADABLE', 'The file description could not be read.'); }
}

/** Integrated loudness and true peak of the first audio stream. */
export async function readLoudness(path, control) {
  const report = await run('ffmpeg', ['-nostdin', '-nostats', '-hide_banner', ...INPUT, '-i', `file:${path}`, '-map', '0:a:0',
    '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { ...control, onData() {} });
  const summary = report.slice(report.lastIndexOf('Summary:'));
  const value = (pattern) => { const found = pattern.exec(summary); return found && Number.isFinite(Number(found[1])) ? Number(found[1]) : null; };
  return { integratedLufs: value(/\bI:\s*(-?[\d.]+) LUFS/), truePeakDb: value(/\bPeak:\s*(-?[\d.]+) dBFS/) };
}
