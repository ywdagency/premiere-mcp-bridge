// Tools that measure project files in the Node server. They read; edits stay with the plugin commands.
import { readdir, stat } from 'node:fs/promises';
import { extname, relative, sep } from 'node:path';
import * as z from 'zod/v4';
import protocol from '../build/lib/bridge-protocol.cjs';
import { resolveProjectFile } from './file-authorization.mjs';
import { bestLag, bestShift, isSameSound, percentile, quietRuns } from './audio-analysis.mjs';
import { SAMPLE_RATE, WINDOWS_PER_SECOND, probeFile, readLevels, readLoudness, readSamples } from './media-probe.mjs';
const { BridgeError } = protocol;

const TICKS = 254016000000n;
const WINDOW_TICKS = TICKS / BigInt(WINDOWS_PER_SECOND);
const TIME_LIMIT_MS = 50000; // MCP clients commonly stop waiting after a minute.
const MAX_CLIPS = 200;
const MAX_SECONDS = 7200;
const seconds = (ticks) => Number(ticks) / Number(TICKS);
const round = (value, digits = 3) => Number(value.toFixed(digits));

export function toolSuccess(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
}
export function toolFailure(error, operationId) {
  return { ...toolSuccess({ ok: false, ...(operationId ? { operationId } : {}), error: {
    code: error.code ?? 'BRIDGE_ERROR',
    message: error.code ? error.message : 'The local bridge failed. Check Premiere and the open project folder.',
    ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}),
  } }), isError: true };
}

async function projectFolder(bridge, signal) {
  const access = await bridge.call('get_file_access', { includePath: true }, signal);
  const root = access.source === 'active-project' && access.granted ? access.folder?.nativePath : undefined;
  if (typeof root !== 'string')
    throw new BridgeError('PROJECT_FOLDER_UNAVAILABLE', 'No project folder is available. Ask the human to open a project saved in its own folder.');
  return root;
}

/** Media file of a project item, only when it lies inside the project folder. */
function mediaFiles(bridge, projectId, signal) {
  let root;
  const known = new Map();
  const find = async (itemId) => {
    root ??= await projectFolder(bridge, signal);
    const info = await bridge.call('get_item_info', { projectId, itemId, includePath: true }, signal);
    if (info.isSequence || info.multicam || info.merged || typeof info.mediaPath !== 'string' || !info.mediaPath)
      throw new BridgeError('SOURCE_NOT_A_FILE', 'Nested sequences, multicam and merged clips have no single media file to measure.');
    if (info.offline) throw new BridgeError('MEDIA_OFFLINE', 'The source media is offline.');
    const path = relative(root.normalize('NFC'), info.mediaPath.normalize('NFC')).split(sep).join('/');
    if (!path || path.startsWith('../') || path === '..' || path.includes(':') || path.startsWith('/'))
      throw new BridgeError('MEDIA_OUTSIDE_PROJECT', 'The source media is outside the project folder and is not read.');
    return (await resolveProjectFile(root, path)).nativePath;
  };
  return (itemId) => {
    if (!known.has(itemId)) {
      const found = find(itemId);
      found.catch(() => {});
      known.set(itemId, found);
    }
    return known.get(itemId);
  };
}

async function audioTrack(bridge, args, trackIndex, signal) {
  const clips = [];
  let offset = 0, frame;
  while (offset !== null) {
    const page = await bridge.call('get_sequence_clips',
      { sequenceId: args.sequenceId, mediaType: 'audio', trackIndex, offset, limit: 20 }, signal);
    if (!page.activeSequence) throw new BridgeError('SEQUENCE_NOT_FOUND', 'No active sequence. Open the sequence first.');
    if (page.page.totalClips > MAX_CLIPS) throw new BridgeError('EDIT_LIMIT', `This measurement supports at most ${MAX_CLIPS} clips on one track.`);
    frame = BigInt(page.activeSequence.timebaseTicksPerFrame);
    for (const clip of page.clips) clips.push({ index: clip.locator.clipIndex, itemId: clip.projectItemId,
      start: BigInt(clip.timelineStart.ticks), end: BigInt(clip.timelineEnd.ticks), sourceIn: BigInt(clip.sourceIn.ticks),
      plain: clip.speed === 1 && !clip.reversed });
    offset = page.page.nextOffset;
  }
  return { clips, frame };
}
const SPEED_ERROR = () => new BridgeError('UNSUPPORTED_CLIP_SPEED', 'Only 1x forward clips can be measured.');

export async function findSilence(bridge, args, signal) {
  const control = { signal, deadline: Date.now() + TIME_LIMIT_MS };
  const { clips, frame } = await audioTrack(bridge, args, args.trackIndex, signal);
  const from = BigInt(args.startTicks ?? '0'), to = args.endTicks === undefined ? null : BigInt(args.endTicks);
  if (to !== null && to <= from) throw new BridgeError('INVALID_REQUEST', 'endTicks must be after startTicks.');
  const fileOf = mediaFiles(bridge, args.projectId, signal);
  const threshold = args.thresholdDb ?? -40;
  const quiet = [], skipped = [], levels = [];
  let measured = 0, firstError;
  for (const clip of clips) {
    const start = clip.start > from ? clip.start : from, end = to !== null && clip.end > to ? to : clip.end;
    if (start >= end) continue;
    try {
      if (!clip.plain) throw SPEED_ERROR();
      if (seconds(end - start) > MAX_SECONDS) throw new BridgeError('EDIT_LIMIT', 'Measure at most two hours at once.');
      const found = await readLevels(await fileOf(clip.itemId), { start: seconds(clip.sourceIn + start - clip.start),
        duration: seconds(end - start), audioStream: args.audioStream }, control);
      measured++;
      levels.push(found);
      for (const [a, b] of quietRuns(found, threshold)) {
        const run = { start: start + BigInt(a) * WINDOW_TICKS, end: start + BigInt(b) * WINDOW_TICKS };
        if (b === found.length && end - run.end < WINDOW_TICKS) run.end = end;
        const last = quiet.at(-1);
        if (last && last.end === run.start) last.end = run.end; // Silence continuing over a cut.
        else quiet.push(run);
      }
    } catch (error) {
      if (!error.code || ['REQUEST_CANCELLED', 'MEASUREMENT_TIMEOUT', 'FFMPEG_NOT_FOUND', 'PROJECT_FOLDER_UNAVAILABLE', 'BRIDGE_TIMEOUT'].includes(error.code)) throw error;
      firstError ??= error;
      skipped.push({ clipIndex: clip.index, reason: error.code });
    }
  }
  if (!measured) throw firstError ?? new BridgeError('NOTHING_TO_MEASURE', 'No audio clip lies in this range on this track.');
  const minimum = BigInt(args.minSilenceMs ?? 500) * TICKS / 1000n, padding = BigInt(args.paddingMs ?? 100) * TICKS / 1000n;
  const ranges = quiet.filter((run) => run.end - run.start >= minimum)
    // Snap inward so a cut never touches sound.
    .map((run) => ({ start: (run.start + padding + frame - 1n) / frame * frame, end: (run.end - padding) / frame * frame }))
    .filter((run) => run.end > run.start);
  const all = new Float64Array(levels.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of levels) { all.set(part, at); at += part.length; }
  const offset = args.offset ?? 0, limit = args.limit ?? 50, page = ranges.slice(offset, offset + limit);
  return { readOnly: true, projectId: args.projectId, sequenceId: args.sequenceId, trackIndex: args.trackIndex,
    thresholdDb: threshold, quietLevelDb: percentile(all, 0.1), loudLevelDb: percentile(all, 0.9), measuredClips: measured, skippedClips: skipped,
    totalSeconds: round(seconds(ranges.reduce((sum, run) => sum + run.end - run.start, 0n))),
    ranges: page.map((run) => ({ startTicks: String(run.start), endTicks: String(run.end), seconds: round(seconds(run.end - run.start)) })),
    total: ranges.length, nextOffset: offset + page.length < ranges.length ? offset + page.length : null,
    note: 'Measured on this track only. With closeGaps, cut from the last ranges to the first: earlier ranges then keep their times.' };
}

export async function findAudioOffset(bridge, args, signal) {
  const control = { signal, deadline: Date.now() + TIME_LIMIT_MS };
  const pick = async (trackIndex, clipIndex) => {
    const { clips, frame } = await audioTrack(bridge, args, trackIndex, signal);
    const clip = clips.find((c) => c.index === clipIndex);
    if (!clip) throw new BridgeError('CLIP_CHANGED', 'No audio clip exists at this locator.');
    if (!clip.plain) throw SPEED_ERROR();
    if (seconds(clip.end - clip.start) > MAX_SECONDS) throw new BridgeError('EDIT_LIMIT', 'Compare clips of at most two hours.');
    return { ...clip, frame };
  };
  if (args.referenceTrackIndex === args.trackIndex && args.referenceClipIndex === args.clipIndex)
    throw new BridgeError('INVALID_REQUEST', 'Choose two different clips.');
  const reference = await pick(args.referenceTrackIndex, args.referenceClipIndex), clip = await pick(args.trackIndex, args.clipIndex);
  const fileOf = mediaFiles(bridge, args.projectId, signal);
  const pathA = await fileOf(reference.itemId), pathB = await fileOf(clip.itemId);
  const whole = (c, audioStream) => ({ start: seconds(c.sourceIn), duration: seconds(c.end - c.start), audioStream });
  const a = await readLevels(pathA, whole(reference, args.referenceAudioStream), control);
  const b = await readLevels(pathB, whole(clip, args.audioStream), control);
  const found = bestLag(a, b);
  if (!found) throw new BridgeError('NO_AUDIO_MATCH', 'The two clips share no measurable sound. They need at least two seconds of audio.');
  // Refine on raw samples around the loudest shared moment.
  const span = 200, margin = 3;
  let lag = found.lag / WINDOWS_PER_SECOND, precisionMs = 1000 / WINDOWS_PER_SECOND, waveform = null;
  const first = Math.max(0, found.lag + margin), last = Math.min(a.length, b.length + found.lag) - span - margin;
  if (last >= first) {
    let power = 0, best = -1, at = first;
    const energy = (i) => 10 ** (a[i] / 10);
    for (let i = first; i < first + span; i++) power += energy(i);
    for (let i = first; ; i++) {
      if (power > best) { best = power; at = i; }
      if (i >= last) break;
      power += energy(i + span) - energy(i);
    }
    const startB = at - found.lag - margin;
    const partA = await readSamples(pathA, { start: seconds(reference.sourceIn) + at / WINDOWS_PER_SECOND,
      duration: span / WINDOWS_PER_SECOND, audioStream: args.referenceAudioStream }, control);
    const partB = await readSamples(pathB, { start: seconds(clip.sourceIn) + startB / WINDOWS_PER_SECOND,
      duration: (span + 2 * margin) / WINDOWS_PER_SECOND, audioStream: args.audioStream }, control);
    const fine = bestShift(partA, partB);
    waveform = round(fine.correlation, 2);
    if (fine.correlation >= 0.3) { // Different microphones may not match sample by sample.
      lag = (at - startB) / WINDOWS_PER_SECOND - fine.shift / SAMPLE_RATE;
      precisionMs = 1;
    }
  }
  const exact = reference.start + BigInt(Math.round(lag * 1e6)) * (TICKS / 1000000n);
  const { frame } = clip, half = frame / 2n, reliable = isSameSound(found, waveform);
  const aligned = exact < 0n ? null : (exact + half) / frame * frame;
  return { readOnly: true, projectId: args.projectId, sequenceId: args.sequenceId,
    currentStartTicks: String(clip.start), newStartTicks: aligned === null ? null : String(aligned),
    moveSeconds: round(seconds(exact - clip.start), 4), precisionMs,
    correlation: round(found.correlation, 2), waveformCorrelation: waveform,
    distinctness: Number.isFinite(found.distinctness) ? round(found.distinctness, 2) : null,
    reliable,
    note: !reliable ? 'The clips do not clearly hold the same sound. Do not move the clip by this result.' : aligned === null
      ? 'In sync this clip would start before the sequence. Move the reference clip later first, then measure again.'
      : 'Move the clip to newStartTicks with move_clip, and its linked video by the same amount. Positions are rounded to a frame.' };
}

const rate = (text) => { const [n, d = '1'] = String(text ?? '').split('/'); const value = Number(n) / Number(d); return Number.isFinite(value) && value > 0 ? round(value) : null; };
const number = (value) => (value !== undefined && Number.isFinite(Number(value)) ? Number(value) : null);

export async function checkExport(bridge, args, signal) {
  const control = { signal, deadline: Date.now() + TIME_LIMIT_MS };
  const { nativePath } = await resolveProjectFile(await projectFolder(bridge, signal), args.path);
  const before = await stat(nativePath);
  const probe = await probeFile(nativePath, control);
  const streams = probe.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const duration = number(probe.format?.duration);
  const problems = [];
  let loudness = null;
  if (audio.length && args.measureLoudness !== false) {
    loudness = await readLoudness(nativePath, control);
    if (loudness.truePeakDb === null || loudness.truePeakDb <= -60) problems.push('audio_is_silent');
    else if (loudness.truePeakDb > 0) problems.push('audio_clips');
  }
  const after = await stat(nativePath);
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) problems.push('file_still_changing');
  const result = { readOnly: true, path: args.path, sizeBytes: after.size, modifiedAt: after.mtime.toISOString(),
    container: probe.format?.format_name ?? null, durationSeconds: duration, bitRate: number(probe.format?.bit_rate),
    video: video ? { codec: video.codec_name ?? null, profile: video.profile ?? null, width: video.width ?? null, height: video.height ?? null,
      frameRate: rate(video.avg_frame_rate), pixelFormat: video.pix_fmt ?? null, colorSpace: video.color_space ?? null,
      durationSeconds: number(video.duration) } : null,
    audio: audio.slice(0, 32).map((s) => ({ codec: s.codec_name ?? null, sampleRate: number(s.sample_rate), channels: s.channels ?? null,
      durationSeconds: number(s.duration) })),
    loudness };
  if (args.sequenceId !== undefined) {
    const s = await bridge.call('get_sequence_settings', { projectId: args.projectId, sequenceId: args.sequenceId }, signal);
    const frameSeconds = s.ticksPerFrame ? seconds(s.ticksPerFrame) : 0.04;
    const expected = s.endTicks ? seconds(s.endTicks) : null, actual = result.video?.durationSeconds ?? duration;
    const close = (x, y, tolerance) => x !== null && y !== null && Math.abs(x - y) <= tolerance;
    result.comparison = [
      { check: 'duration_seconds', expected: expected === null ? null : round(expected), actual, matches: close(expected, actual, frameSeconds * 1.5) },
      ...(video ? [
        { check: 'frame_size', expected: `${s.width}x${s.height}`, actual: `${video.width}x${video.height}`, matches: s.width === video.width && s.height === video.height },
        { check: 'frame_rate', expected: s.frameRate, actual: result.video.frameRate, matches: close(s.frameRate, result.video.frameRate, 0.02) }] : []),
    ];
    if (!video) problems.push('no_video');
    if (!audio.length) problems.push('no_audio');
    for (const row of result.comparison) if (!row.matches) problems.push(`${row.check}_differs`);
  } else if (!video && !audio.length) problems.push('no_media_streams');
  return { ...result, problems, note: 'The picture itself is not inspected. A sequence comparison assumes the whole sequence was exported.' };
}

// A missing Dynamic Link composition points to its project file, which is not media to relink to.
const PROJECT_FILES = new Set(['.aep', '.aepx', '.prproj']);

/** Same-named files inside the project folder for offline items; bounded, never following links. */
export async function addCandidates(bridge, result, signal) {
  if (!result.items?.length) return result;
  let root;
  try { root = await projectFolder(bridge, signal); }
  catch { return { ...result, searched: false, items: result.items.map((item) => ({ ...item, candidates: [] })) }; }
  const wanted = new Map();
  const linked = (item) => PROJECT_FILES.has(extname(String(item.fileName)).toLowerCase());
  for (const item of result.items) {
    if (linked(item)) continue;
    const key = String(item.fileName).normalize('NFC').toLowerCase();
    if (!wanted.has(key)) wanted.set(key, []);
  }
  const queue = wanted.size ? [['', 0]] : [];
  let seen = 0, complete = true;
  while (queue.length) {
    const [folder, depth] = queue.shift();
    if (signal?.aborted) throw new BridgeError('REQUEST_CANCELLED', 'The request was cancelled.');
    let entries;
    try { entries = await readdir(folder ? `${root}/${folder}` : root, { withFileTypes: true }); } catch { complete = false; continue; }
    for (const entry of entries) {
      if (++seen > 50000) { complete = false; queue.length = 0; break; }
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth >= 12) complete = false;
        else if (!entry.name.startsWith('.')) queue.push([path, depth + 1]);
      } else if (entry.isFile()) {
        const found = wanted.get(entry.name.normalize('NFC').toLowerCase());
        if (found && found.length < 5) found.push(path);
      }
    }
  }
  return { ...result, searched: true, searchComplete: complete, items: result.items.map((item) =>
    (linked(item) ? { ...item, linkedComposition: true, candidates: [] }
      : { ...item, candidates: wanted.get(String(item.fileName).normalize('NFC').toLowerCase()) })) };
}

const id = z.string().min(1).max(128);
const ticks = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
const track = z.number().int().min(0).max(127);
const clipIndex = z.number().int().min(0).max(99999);
const audioStream = z.number().int().min(0).max(31).optional().describe('Zero-based audio stream of the source file; default 0.');

export const MEDIA_TOOLS = [
  { name: 'find_silence', run: findSilence,
    description: 'Measure pauses by loudness on one audio track of the active sequence. Returns frame-aligned ranges for cut_ranges and the quiet/loud levels, to choose a threshold. Edits nothing. Source files must be in the project folder. Needs FFmpeg.',
    fields: { projectId: id, sequenceId: id, trackIndex: track,
      thresholdDb: z.number().min(-90).max(-5).optional().describe('Below this level counts as silence; default -40 dBFS.'),
      minSilenceMs: z.number().int().min(100).max(60000).optional().describe('Shortest pause to report; default 500.'),
      paddingMs: z.number().int().min(0).max(5000).optional().describe('Silence kept on each side of speech; default 100.'),
      startTicks: ticks.optional(), endTicks: ticks.optional(), audioStream,
      offset: z.number().int().min(0).max(100000).optional(), limit: z.number().int().min(1).max(200).optional() } },
  { name: 'find_audio_offset', run: findAudioOffset,
    description: 'Compare the sound of two audio clips of the active sequence (camera and recorder, two takes from one moment) and return where the second clip must start to be in sync. Edits nothing; move with move_clip. Check reliable first. Needs FFmpeg.',
    fields: { projectId: id, sequenceId: id, referenceTrackIndex: track, referenceClipIndex: clipIndex, trackIndex: track, clipIndex,
      referenceAudioStream: audioStream, audioStream } },
  { name: 'check_export', run: checkExport,
    description: 'Check a finished media file in the project folder: duration, frame size and rate, codecs, audio streams, loudness and true peak. With sequenceId compares it to that sequence. Lists problems found. Needs FFmpeg.',
    fields: { projectId: id, path: z.string().min(1).max(1024), sequenceId: id.optional(),
      measureLoudness: z.boolean().optional().describe('Default true; false skips decoding the audio.') } },
];

export function registerMediaTools(bridge, { register }) {
  for (const tool of MEDIA_TOOLS)
    register(`premiere_${tool.name}`, {
      description: tool.description,
      inputSchema: z.object(tool.fields).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (args, extra, scopedBridge = bridge) => {
      try { return toolSuccess(await tool.run(scopedBridge, args, extra.mcpReq.signal)); }
      // File-system errors carry private paths; only bridge-authored messages are returned.
      catch (error) { return toolFailure(error instanceof BridgeError ? error : {}); }
    });
}
