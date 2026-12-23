const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtemp, mkdir, writeFile, realpath, rm, symlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const SECOND = 254016000000n;
const FRAME = SECOND / 25n;
const ffmpeg = ['ffmpeg', 'ffprobe'].every((name) => spawnSync(name, ['-version']).status === 0);
const needsTool = { skip: ffmpeg ? false : 'FFmpeg is not installed' };

/** Speech-like mono sound: noise bursts of irregular length and level, deterministic. */
function speech(length, seed = 1) {
  let state = seed;
  const random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
  const out = new Float64Array(Math.round(length * 8000));
  for (let at = 0; at < out.length;) {
    const loud = Math.floor((0.08 + random() * 0.3) * 8000), gap = Math.floor((0.05 + random() * 0.3) * 8000), level = 0.1 + random() * 0.5;
    for (let i = 0; i < loud && at < out.length; i++) out[at++] = (random() * 2 - 1) * level;
    at += gap;
  }
  return out;
}
function wav(samples) {
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write('RIFF', 0); data.writeUInt32LE(36 + samples.length * 2, 4); data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22); data.writeUInt32LE(8000, 24); data.writeUInt32LE(16000, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((v, i) => data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), 44 + i * 2));
  return data;
}

/** A sequence whose audio tracks hold the given clips; files live in a temporary project folder. */
async function setup(t, tracks = [], extra = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'premiere-media-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const time = (ticks) => ({ ticks: String(ticks), seconds: Number(ticks) / Number(SECOND) });
  const calls = [];
  const bridge = { async call(command, args) {
    calls.push(command);
    if (extra[command]) return extra[command](args);
    if (command === 'get_file_access') return { granted: true, source: 'active-project', folder: { nativePath: root } };
    if (command === 'get_item_info') return { mediaPath: args.itemId.startsWith('/') ? args.itemId : join(root, args.itemId), offline: args.itemId === 'offline.wav' };
    if (command === 'get_sequence_clips') {
      const clips = tracks[args.trackIndex].map((c, clipIndex) => ({ locator: { clipIndex }, projectItemId: c.file, timelineStart: time(c.start),
        timelineEnd: time(c.start + c.length), sourceIn: time(c.sourceIn ?? 0n), speed: c.speed ?? 1, reversed: false }));
      const page = clips.slice(args.offset, args.offset + args.limit);
      return { activeSequence: { timebaseTicksPerFrame: String(FRAME) }, clips: page,
        page: { totalClips: clips.length, nextOffset: args.offset + page.length < clips.length ? args.offset + page.length : null } };
    }
    throw new Error(`Unexpected ${command}`);
  } };
  return { root, bridge, calls, save: (name, samples) => writeFile(join(root, name), wav(samples)) };
}
const ids = { projectId: 'p', sequenceId: 's' };

test('find_silence reports padded, frame-aligned pauses at sequence time and skips unreadable clips', needsTool, async (t) => {
  const { findSilence } = await import('../mcp/media-tools.mjs');
  const f = await setup(t, [[
    { file: 'voice.wav', start: 10n * SECOND, length: 3n * SECOND, sourceIn: SECOND },
    { file: 'offline.wav', start: 13n * SECOND, length: SECOND },
    { file: '/elsewhere/a.wav', start: 14n * SECOND, length: SECOND },
    { file: 'voice.wav', start: 15n * SECOND, length: SECOND, speed: 2 }]]);
  // Sound at 0-2 s, silence 2-3 s, sound 3-4 s of the source.
  const samples = Float64Array.from({ length: 32000 }, (_, i) => (i >= 16000 && i < 24000 ? 0.0005 : 0.3) * Math.sin(i));
  await f.save('voice.wav', samples);
  const result = await findSilence(f.bridge, { ...ids, trackIndex: 0 });
  assert.equal(result.measuredClips, 1);
  assert.deepEqual(result.skippedClips.map((c) => [c.clipIndex, c.reason]), [[1, 'MEDIA_OFFLINE'], [2, 'MEDIA_OUTSIDE_PROJECT'], [3, 'UNSUPPORTED_CLIP_SPEED']]);
  assert.equal(result.total, 1);
  const [range] = result.ranges;
  assert.ok(BigInt(range.startTicks) % FRAME === 0n && BigInt(range.endTicks) % FRAME === 0n);
  assert.ok(BigInt(range.startTicks) >= 11n * SECOND + SECOND / 10n && BigInt(range.startTicks) <= 11n * SECOND + SECOND / 10n + 2n * FRAME);
  assert.ok(BigInt(range.endTicks) <= 12n * SECOND - SECOND / 10n && BigInt(range.endTicks) >= 12n * SECOND - SECOND / 10n - 2n * FRAME);
  assert.ok(result.quietLevelDb < -50 && result.loudLevelDb > -20);
  assert.equal((await findSilence(f.bridge, { ...ids, trackIndex: 0, minSilenceMs: 1500 })).total, 0);
  await assert.rejects(findSilence(f.bridge, { ...ids, trackIndex: 0, startTicks: String(14n * SECOND) }), { code: 'MEDIA_OUTSIDE_PROJECT' });
});

test('a pause continuing over an edit is measured as one', needsTool, async (t) => {
  const { findSilence } = await import('../mcp/media-tools.mjs');
  const f = await setup(t, [[{ file: 'a.wav', start: 0n, length: SECOND }, { file: 'b.wav', start: SECOND, length: SECOND }]]);
  await f.save('a.wav', Float64Array.from({ length: 8000 }, (_, i) => (i < 5600 ? 0.3 : 0) * Math.sin(i)));
  await f.save('b.wav', Float64Array.from({ length: 8000 }, (_, i) => (i >= 2400 ? 0.3 : 0) * Math.sin(i)));
  const result = await findSilence(f.bridge, { ...ids, trackIndex: 0, paddingMs: 0 });
  assert.equal(result.total, 1);
  assert.ok(Math.abs(result.ranges[0].seconds - 0.6) <= 0.08);
});

test('find_audio_offset places a second recording in sync and flags unrelated sound', needsTool, async (t) => {
  const { findAudioOffset } = await import('../mcp/media-tools.mjs');
  const f = await setup(t, [[{ file: 'camera.wav', start: 5n * SECOND, length: 20n * SECOND }],
    [{ file: 'recorder.wav', start: 40n * SECOND, length: 12n * SECOND }, { file: 'other.wav', start: 60n * SECOND, length: 12n * SECOND }]]);
  const camera = speech(20), noise = speech(12, 77);
  await f.save('camera.wav', camera);
  await f.save('recorder.wav', camera.slice(4.4 * 8000, 16.4 * 8000).map((v, i) => v * 0.4 + noise[i] * 0.02));
  await f.save('other.wav', speech(12, 99));
  const args = { ...ids, referenceTrackIndex: 0, referenceClipIndex: 0, trackIndex: 1 };
  const result = await findAudioOffset(f.bridge, { ...args, clipIndex: 0 });
  assert.equal(result.reliable, true);
  assert.equal(result.precisionMs, 1);
  assert.equal(result.newStartTicks, String(5n * SECOND + 44n * SECOND / 10n));
  assert.ok(Math.abs(result.moveSeconds + 30.6) < 0.002);
  const unrelated = await findAudioOffset(f.bridge, { ...args, clipIndex: 1 });
  assert.equal(unrelated.reliable, false);
  assert.match(unrelated.note, /Do not move/);
  const reversed = await findAudioOffset(f.bridge, { ...ids, referenceTrackIndex: 1, referenceClipIndex: 0, trackIndex: 0, clipIndex: 0 });
  assert.equal(reversed.newStartTicks, String(40n * SECOND - 44n * SECOND / 10n));
  await assert.rejects(findAudioOffset(f.bridge, { ...ids, referenceTrackIndex: 1, referenceClipIndex: 0, trackIndex: 1, clipIndex: 0 }), { code: 'INVALID_REQUEST' });
});

test('a similar rhythm alone does not count as the same sound', async () => {
  const { isSameSound } = await import('../mcp/audio-analysis.mjs');
  const same = (correlation, distinctness, waveform) => isSameSound({ correlation, distinctness }, waveform);
  // Measured on real speech: different sentences.
  for (const values of [[0.55, 1.45, 0.05], [0.66, 2.05, 0.05], [0.68, 1.83, 0.03], [0.8, 1.25, 0.05]]) assert.equal(same(...values), false);
  // The same sentence through another microphone, clear or with a waveform that does not line up.
  for (const values of [[0.55, 1.47, 0.42], [0.84, 2.95, 0.41], [0.84, 2.95, 0.1], [0.84, 2.95, null]]) assert.equal(same(...values), true);
});

test('check_export reads the file, compares it to the sequence and stays inside the project folder', needsTool, async (t) => {
  const { checkExport } = await import('../mcp/media-tools.mjs');
  const settings = { width: 320, height: 180, frameRate: 25, ticksPerFrame: String(FRAME), endTicks: String(2n * SECOND) };
  const f = await setup(t, [], { get_sequence_settings: () => settings });
  const make = (name, ...audio) => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=2', ...audio,
    '-c:v', 'mpeg4', '-shortest', join(f.root, name)]);
  make('good.mp4', '-f', 'lavfi', '-i', 'sine=440:duration=2', '-c:a', 'aac');
  make('silent.mp4', '-f', 'lavfi', '-i', 'anullsrc=duration=2', '-c:a', 'aac');
  make('mute.mp4');
  const good = await checkExport(f.bridge, { ...ids, path: 'good.mp4' });
  assert.deepEqual(good.problems, []);
  assert.deepEqual([good.video.codec, good.video.width, good.video.frameRate, good.audio[0].codec, good.audio.length], ['mpeg4', 320, 25, 'aac', 1]);
  assert.ok(good.sizeBytes > 0 && Math.abs(good.durationSeconds - 2) < 0.1 && good.loudness.integratedLufs < 0);
  assert.deepEqual((await checkExport(f.bridge, { ...ids, path: 'silent.mp4' })).problems, ['audio_is_silent']);
  assert.deepEqual((await checkExport(f.bridge, { ...ids, path: 'mute.mp4' })).problems, ['no_audio']);
  settings.width = 1920; settings.endTicks = String(3n * SECOND);
  assert.deepEqual((await checkExport(f.bridge, { ...ids, path: 'good.mp4' })).problems, ['duration_seconds_differs', 'frame_size_differs']);

  await writeFile(join(f.root, 'broken.mp4'), 'not a movie');
  await assert.rejects(checkExport(f.bridge, { ...ids, path: 'broken.mp4' }), (e) => e.code === 'MEDIA_UNREADABLE' && !e.message.includes(f.root));
  // A playlist under a media name must not make FFmpeg open other files.
  await writeFile(join(f.root, 'list.mp4'), `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nfile://${join(f.root, 'good.mp4')}\n#EXT-X-ENDLIST\n`);
  await assert.rejects(checkExport(f.bridge, { ...ids, path: 'list.mp4' }), { code: 'MEDIA_UNREADABLE' });
  await writeFile(join(f.root, 'notes.txt'), 'x');
  await assert.rejects(checkExport(f.bridge, { ...ids, path: 'notes.txt' }), { code: 'UNSUPPORTED_MEDIA' });
  await assert.rejects(checkExport(f.bridge, { ...ids, path: 'missing.mp4' }), { code: 'FILE_NOT_FOUND' });
  for (const path of ['../good.mp4', '/etc/hosts', 'a/../good.mp4'])
    await assert.rejects(checkExport(f.bridge, { ...ids, path }), { code: 'INVALID_FILE_CHECK' });
  if (process.platform !== 'win32') {
    await symlink(join(f.root, 'good.mp4'), join(f.root, 'link.mp4'));
    await assert.rejects(checkExport(f.bridge, { ...ids, path: 'link.mp4' }), { code: 'LINK_NOT_ALLOWED' });
  }
});

test('missing media gets same-named candidates from the project folder without following links', async (t) => {
  const { addCandidates } = await import('../mcp/media-tools.mjs');
  const f = await setup(t);
  await mkdir(join(f.root, 'footage/day 2'), { recursive: true });
  await writeFile(join(f.root, 'footage/day 2/Take.MOV'), 'x');
  if (process.platform !== 'win32') await symlink(f.root, join(f.root, 'loop'));
  const found = await addCandidates(f.bridge, { items: [{ itemId: 'a', fileName: 'take.mov' }, { itemId: 'b', fileName: 'other.mov' }] });
  assert.deepEqual(found.items.map((i) => i.candidates), [['footage/day 2/Take.MOV'], []]);
  assert.equal(found.searchComplete, true);
  await writeFile(join(f.root, 'titles.aep'), 'x');
  const linked = await addCandidates(f.bridge, { items: [{ itemId: 'c', fileName: 'titles.aep' }] });
  assert.deepEqual(linked.items, [{ itemId: 'c', fileName: 'titles.aep', linkedComposition: true, candidates: [] }]);
  const closed = await setup(t, [], { get_file_access: () => ({ granted: false, source: 'active-project' }) });
  assert.deepEqual((await addCandidates(closed.bridge, { items: [{ itemId: 'a', fileName: 'take.mov' }] })).searched, false);
});

test('media tools are registered as read-only, validate input and never return private paths', async (t) => {
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
  const { createAdapter } = await import('../mcp/adapter.mjs');
  const { MEDIA_TOOLS } = await import('../mcp/media-tools.mjs');
  const f = await setup(t, [], { get_file_access: () => { throw Object.assign(new Error(`EACCES ${f.root}`), { code: 'EACCES' }); } });
  const server = createAdapter({ bridge: f.bridge, readOnly: true }).createServer();
  const client = new Client({ name: 'media-tools-test', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  const { tools } = await client.listTools();
  for (const { name } of MEDIA_TOOLS) assert.equal(tools.find((tool) => tool.name === `premiere_${name}`).annotations.readOnlyHint, true);
  assert.equal((await client.callTool({ name: 'premiere_find_silence', arguments: { ...ids, trackIndex: 0, command: 'x' } })).isError, true);
  assert.equal(f.calls.length, 0);
  const failed = await client.callTool({ name: 'premiere_check_export', arguments: { projectId: 'p', path: 'a.mp4' } });
  assert.equal(failed.isError, true);
  assert.ok(!JSON.stringify(failed).includes(f.root));
  const described = await client.callTool({ name: 'premiere_api_search', arguments: { source: 'capabilities', query: 'check finished export duration' } });
  assert.ok(described.structuredContent.results.some((r) => r.tool === 'premiere_check_export' && r.registeredHere));
});
