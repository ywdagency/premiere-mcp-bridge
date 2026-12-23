const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { TimelineCommands, PremiereApi, PremiereControl, createDispatcher, validateArgs, COMMAND_LIST } = require('../build/lib/runtime.cjs');

const FRAME = 10n;
const tick = (v) => ({ ticks: String(v), seconds: Number(v),
  add: (o) => tick(BigInt(v) + BigInt(o.ticks)), subtract: (o) => tick(BigInt(v) - BigInt(o.ticks)) });

// Minimal multi-track host: actions only run inside a locked transaction.
function fixture({ linked = false } = {}) {
  let depth = 0, serial = 0;
  const transactions = [];
  const action = (fn) => { assert.ok(depth > 0, 'actions need lockedAccess'); return fn; };
  const item = (id) => ({ getId: () => id, name: id });
  const clips = [];
  function clip(track, start, end, { id = 'media', sourceIn = 1000n, link } = {}) {
    const c = { track, start: BigInt(start), end: BigInt(end), sourceIn: BigInt(sourceIn), id, link: link ?? ++serial,
      speed: 1, disabled: false, name: id, components: [component('AE.ADBE Motion')], transitions: [] };
    c.native = {
      getStartTime: async () => tick(c.start), getEndTime: async () => tick(c.end),
      getInPoint: async () => tick(c.sourceIn), getOutPoint: async () => tick(c.sourceIn + c.end - c.start),
      getProjectItem: async () => item(c.id), getSpeed: async () => c.speed, isSpeedReversed: async () => 0,
      getName: async () => c.name, isDisabled: async () => c.disabled, getTrackIndex: async () => c.track.index,
      getMediaType: async () => c.track.type,
      createSetEndAction: (t) => action(() => { c.end = BigInt(t.ticks); }),
      createSetStartAction: (t) => action(() => { c.sourceIn += BigInt(t.ticks) - c.start; c.start = BigInt(t.ticks); }),
      createMoveAction: (t) => action(() => { c.start += BigInt(t.ticks); c.end += BigInt(t.ticks); }),
      createSetDisabledAction: (v) => action(() => { c.disabled = v; }),
      createSetNameAction: (v) => action(() => { c.name = v; }),
      getComponentChain: async () => chain(c),
      createAddVideoTransitionAction: (tr, o) => action(() => { c.transitions.push(o.start ? 'start' : 'end'); }),
      createRemoveVideoTransitionAction: (pos) => action(() => { c.transitions = c.transitions.filter((t) => t !== pos); }),
    };
    track.clips.push(c); clips.push(c);
    return c;
  }
  function component(matchName) {
    const params = [{ name: 'Scale', value: 100, varying: false, keys: [] }];
    return { matchName, params,
      getMatchName: async () => matchName, getDisplayName: async () => matchName, getParamCount: () => params.length,
      getParam: (i) => { const p = params[i]; return {
        displayName: p.name, isTimeVarying: () => p.varying, areKeyframesSupported: async () => true,
        getStartValue: async () => ({ value: { value: p.value } }),
        getKeyframeListAsTickTimes: () => p.keys.map((k) => tick(k.at)),
        getKeyframePtr: (t) => { const k = p.keys.find((x) => x.at === t.ticks); return { value: { value: k.value }, getTemporalInterpolationMode: async () => k.mode }; },
        createKeyframe: (value) => ({ value: { value } }),
        createSetValueAction: (k) => action(() => { p.value = k.value.value; }),
        createSetTimeVaryingAction: (v) => action(() => { p.varying = v; p.keys = v && p.stopwatch ? [{ at: '7', value: p.value }] : []; }),
        createSetInterpolationAtKeyframeAction: (t, mode) => action(() => { const k = p.keys.find((x) => x.at === t.ticks); assert.ok(k); k.mode = mode; }),
        createRemoveKeyframeAction: (t) => action(() => { p.keys = p.keys.filter((x) => x.at !== t.ticks); }),
        createAddKeyframeAction: (k) => action(() => { p.keys.push({ at: k.position.ticks, value: k.value.value }); }),
      }; } };
  }
  const chain = (c) => ({ getComponentCount: () => c.components.length, getComponentAtIndex: (i) => c.components[i],
    createAppendComponentAction: (x) => action(() => c.components.push(x)),
    createRemoveComponentAction: (x) => action(() => { c.components = c.components.filter((v) => v !== x); }) });
  function makeTrack(type, index) {
    const track = { type, index, name: `${type}${index}`, clips: [], muted: false };
    track.native = { get name() { return track.name; }, isMuted: async () => track.muted,
      setMute: async (v) => { track.muted = v; return true; }, getMediaType: async () => type,
      createSetNameAction: (v) => action(() => { track.name = v; }),
      getTrackItems: (kind) => kind === 2
        ? track.clips.flatMap((c) => c.transitions)
        : track.clips.slice().sort((a, b) => (a.start < b.start ? -1 : 1)).map((c) => c.native) };
    return track;
  }
  const video = [makeTrack('video', 0)], audio = [makeTrack('audio', 0)];
  const all = () => [...video, ...audio];
  const byNative = (native) => clips.find((c) => c.native === native);
  const markers = [];
  const marker = (m) => ({ getName: async () => m.name, getType: async () => m.type, getStart: async () => tick(m.start),
    getDuration: async () => tick(m.duration), getComments: async () => m.comments, getColorIndex: async () => m.color,
    createSetNameAction: (v) => action(() => { m.name = v; }), createSetCommentsAction: (v) => action(() => { m.comments = v; }),
    createSetColorByIndexAction: (v) => action(() => { m.color = v; }), createSetDurationAction: (v) => action(() => { m.duration = v.ticks; }), m });
  let selected = [];
  const sequence = { guid: 'seq-1', name: 'Work', captions: 0,
    getVideoTrackCount: async () => video.length, getAudioTrackCount: async () => audio.length,
    getCaptionTrackCount: async () => sequence.captions,
    getVideoTrack: async (i) => video[i].native, getAudioTrack: async (i) => audio[i].native,
    getTimebase: async () => String(FRAME), getProjectItem: async () => item('sequence-item'),
    setPlayerPosition: async (t) => { sequence.playhead = t; return true; }, getPlayerPosition: async () => sequence.playhead,
    setSelection: (s) => { selected = s.items.slice(); }, clearSelection: async () => { selected = []; },
    getSelection: async () => ({ getTrackItems: async () => selected }),
  };
  const project = { guid: 'project-1', getSequences: async () => [sequence], getActiveSequence: async () => sequence,
    lockedAccess: (cb) => { depth++; try { cb(); } finally { depth--; } },
    executeTransaction: (cb, label) => { const list = []; cb({ addAction: (a) => list.push(a) }); transactions.push(label);
      for (const a of list) a(); return true; } };
  const editor = {
    createCloneTrackItemAction: (native, offset) => action(() => {
      const source = byNative(native), group = linked ? clips.filter((c) => c.link === source.link) : [source];
      const link = ++serial;
      for (const c of group) clip(c.track, c.start + BigInt(offset.ticks), c.end + BigInt(offset.ticks), { id: c.id, sourceIn: c.sourceIn, link });
    }),
    createRemoveItemsAction: (selection, ripple) => { const natives = selection.items.slice(); return action(() => {
      for (const native of natives) { const c = byNative(native); c.track.clips.splice(c.track.clips.indexOf(c), 1); clips.splice(clips.indexOf(c), 1); }
    }); },
  };
  const module = {
    TickTime: { createWithTicks: (v) => tick(v) },
    Constants: { TrackItemType: { CLIP: 1, TRANSITION: 2 }, MediaType: { ANY: 'any' }, TransitionPosition: { START: 'start', END: 'end' }, InterpolationMode: { HOLD: 1 } },
    SequenceEditor: { getEditor: () => editor },
    TrackItemSelection: { createEmptySelection: (cb) => { const items = []; cb({ items, addItem: (x) => items.push(x) }); return true; } },
    Markers: { getMarkers: async () => ({
      getMarkers: () => markers,
      createAddMarkerAction: (name, type, start, duration, comments) => action(() => markers.push(marker({ name, type, start: start.ticks, duration: duration.ticks, comments, color: 0 }))),
      createRemoveMarkerAction: (x) => action(() => markers.splice(markers.indexOf(x), 1)),
      createMoveMarkerAction: (x, t) => action(() => { x.m.start = t.ticks; }),
    }) },
    VideoFilterFactory: { getMatchNames: async () => ['AE.Blur'], getDisplayNames: async () => ['Blur'], createComponent: async (n) => component(n) },
    AudioFilterFactory: { getDisplayNames: async () => ['Reverb'], createComponentByDisplayName: async (n) => component(n) },
    TransitionFactory: { getVideoTransitionMatchNames: async () => ['AE.Dissolve'], createVideoTransition: async (n) => n },
    AddTransitionOptions: class { setApplyToStart(v) { this.start = v; } setDuration() {} setForceSingleSided() {} },
  };
  const host = { getActiveProject: async () => project, tickTime: (t) => tick(t), clipType: 1, writesEnabled: () => true,
    resolveMedia: async (p) => p, projectItem: (x) => x };
  const apiHost = { module, version: '26.5.0', getActiveProject: async () => project, writesEnabled: () => true,
    path: async (p) => (p === '.' ? '/root' : '/root/' + p) };
  const control = new PremiereControl(host);
  const api = new PremiereApi(apiHost);
  const commands = new TimelineCommands(apiHost, api);
  const v = video[0], a = audio[0];
  const layout = () => all().map((t) => t.clips.slice().sort((x, y) => (x.start < y.start ? -1 : 1))
    .map((c) => `${c.start}-${c.end}@${c.sourceIn}`));
  const args = (extra = {}) => ({ projectId: 'project-1', sequenceId: 'seq-1', operationId: randomUUID(), ...extra });
  const run = (name, extra) => commands[name](args(extra), Date.now() + 10000);
  const locator = (track, index) => { const c = track.clips.slice().sort((x, y) => (x.start < y.start ? -1 : 1))[index];
    return { trackType: track.type, trackIndex: track.index, clipIndex: index, expectedProjectItemId: c.id,
      expectedStartTicks: String(c.start), expectedEndTicks: String(c.end) }; };
  const addVideoTrack = () => { const t = makeTrack('video', video.length); video.push(t); return t; };
  return { addVideoTrack, component, commands, v, a, clip, layout, run, args, locator, sequence, project, control, api, transactions, markers, module, host, apiHost,
    selected: () => selected };
}

function pair(f, start, end, sourceIn = 1000, id = 'media') {
  const first = f.clip(f.v, start, end, { sourceIn, id });
  f.clip(f.a, start, end, { sourceIn, id, link: first.link });
}

for (const linked of [false, true]) {
  test(`split_clips cuts video and audio with exact source times (${linked ? 'linked' : 'unlinked'} copies)`, async () => {
    const f = fixture({ linked }); pair(f, 0, 100);
    const result = await f.run('splitClips', { timeTicks: '40' });
    assert.equal(result.splitClips, 2);
    assert.deepEqual(f.layout(), [['0-40@1000', '40-100@1040'], ['0-40@1000', '40-100@1040']]);
  });

  test(`cut_ranges removes ranges on all tracks and closes gaps (${linked ? 'linked' : 'unlinked'} copies)`, async () => {
    const f = fixture({ linked }); pair(f, 0, 100); pair(f, 100, 200, 2000, 'second');
    const result = await f.run('cutRanges', { closeGaps: true,
      ranges: [{ startTicks: '150', endTicks: '170' }, { startTicks: '20', endTicks: '40' }] });
    assert.equal(result.removedTicks, '40');
    const expected = ['0-20@1000', '20-80@1040', '80-130@2000', '130-160@2070'];
    assert.deepEqual(f.layout(), [expected, expected]);
  });
}

test('cut_ranges handles offset linked audio (J cut) without overwriting material', async () => {
  const f = fixture({ linked: true });
  const video = f.clip(f.v, 50, 150, { sourceIn: 1000 });
  f.clip(f.a, 0, 150, { sourceIn: 950, link: video.link });
  await f.run('cutRanges', { closeGaps: false, ranges: [{ startTicks: '90', endTicks: '100' }] });
  assert.deepEqual(f.layout(), [['50-90@1000', '100-150@1050'], ['0-90@950', '100-150@1050']]);
});

test('split_clips can be limited to one track even when Premiere copies the linked item', async () => {
  const f = fixture({ linked: true }); pair(f, 0, 100);
  await f.run('splitClips', { timeTicks: '50', trackType: 'audio', trackIndex: 0 });
  assert.deepEqual(f.layout(), [['0-100@1000'], ['0-50@1000', '50-100@1050']]);
});

test('timeline writes refuse stale locators, bad ranges and transitions', async () => {
  const f = fixture(); pair(f, 0, 100);
  await assert.rejects(f.run('removeClips', { ripple: false, clips: [{ ...f.locator(f.v, 0), expectedEndTicks: '90' }] }), { code: 'CLIP_CHANGED' });
  await assert.rejects(f.run('splitClips', { timeTicks: '45' }), { code: 'TIME_NOT_ON_FRAME' });
  await assert.rejects(f.run('cutRanges', { closeGaps: true, ranges: [{ startTicks: '10', endTicks: '30' }, { startTicks: '20', endTicks: '40' }] }),
    { code: 'INVALID_CUT_RANGES' });
  f.sequence.captions = 1;
  await assert.rejects(f.run('cutRanges', { closeGaps: true, ranges: [{ startTicks: '10', endTicks: '30' }] }), { code: 'UNSUPPORTED_LAYOUT' });
  f.sequence.captions = 0;
  f.v.clips[0].transitions.push('end');
  await assert.rejects(f.run('splitClips', { timeTicks: '40' }), { code: 'UNSUPPORTED_LAYOUT' });
  assert.equal(f.transactions.length, 0);
});

test('a failure after the first write is reported as a partial edit', async () => {
  const f = fixture(); pair(f, 0, 100);
  const execute = f.project.executeTransaction;
  let count = 0;
  f.project.executeTransaction = (cb, label) => (++count === 2 ? false : execute(cb, label));
  await assert.rejects(f.run('splitClips', { timeTicks: '40' }), { code: 'OPERATION_OUTCOME_UNKNOWN' });
});

test('clip, effect, parameter and transition tools change only the located clip', async () => {
  const f = fixture(); pair(f, 0, 100);
  const at = () => f.locator(f.v, 0);
  assert.deepEqual(await f.run('setClipState', { ...at(), enabled: false, name: 'Intro' }),
    { projectId: 'project-1', sequenceId: 'seq-1', enabled: false, name: 'Intro', saved: false });
  assert.equal((await f.run('addEffect', { ...at(), effect: 'AE.Blur' })).componentIndex, 1);
  await assert.rejects(f.run('addEffect', { ...at(), effect: 'Unknown' }), { code: 'EFFECT_NOT_FOUND' });
  const effect = { componentIndex: 1, expectedMatchName: 'AE.Blur' };
  assert.equal((await f.run('setEffectParam', { ...at(), ...effect, paramIndex: 0, value: 40 })).value, 40);
  assert.deepEqual((await f.run('setEffectParam', { ...at(), ...effect, paramIndex: 0, value: 60, timeTicks: '1000' })).keyframeTicks, ['1000']);
  await assert.rejects(f.run('setEffectParam', { ...at(), ...effect, paramIndex: 0, value: 1 }), { code: 'PARAM_IS_KEYFRAMED' });
  const listed = await f.run('listClipEffects', { ...at(), componentIndex: 1 });
  assert.equal(listed.parameters[0].value, 40);
  assert.deepEqual(listed.parameters[0].keyframeTicks, ['1000']);
  assert.deepEqual((await f.run('removeKeyframes', { ...at(), ...effect, paramIndex: 0 })).keyframeTicks, []);
  await assert.rejects(f.run('removeEffect', { ...at(), componentIndex: 1, expectedMatchName: 'AE.ADBE Motion' }), { code: 'EFFECT_CHANGED' });
  await f.run('removeEffect', { ...at(), ...effect });
  assert.equal(f.v.clips[0].components.length, 1);
  await f.run('addTransition', { ...at(), matchName: 'AE.Dissolve', edge: 'start', durationTicks: '20' });
  await f.run('removeTransition', { ...at(), edge: 'start' });
  assert.deepEqual(f.v.clips[0].transitions, []);
  await f.run('removeClips', { ripple: false, clips: [at()] });
  assert.deepEqual(f.layout(), [[], ['0-100@1000']]);
});

test('markers, tracks, selection and playhead tools round-trip', async () => {
  const f = fixture(); pair(f, 0, 100);
  await f.run('addMarker', { name: 'Hook', startTicks: '10', comments: 'c', colorIndex: 3 });
  const [row] = (await f.run('listMarkers', {})).markers;
  assert.deepEqual([row.name, row.startTicks, row.colorIndex], ['Hook', '10', 3]);
  const id = { markerIndex: 0, expectedName: 'Hook', expectedStartTicks: '10' };
  await assert.rejects(f.run('updateMarker', { ...id, expectedName: 'Other', name: 'New' }), { code: 'MARKER_CHANGED' });
  await f.run('updateMarker', { ...id, name: 'New', startTicks: '20' });
  await f.run('removeMarker', { markerIndex: 0, expectedName: 'New', expectedStartTicks: '20' });
  assert.equal(f.markers.length, 0);
  assert.deepEqual(await f.run('setTrack', { trackType: 'audio', trackIndex: 0, muted: true, name: 'VO' }),
    { projectId: 'project-1', sequenceId: 'seq-1', name: 'VO', muted: true, saved: false });
  await f.run('setSelection', { clips: [f.locator(f.v, 0)] });
  assert.equal(f.selected().length, 1);
  assert.deepEqual((await f.run('getSelection', {})).clips.map((c) => c.trackType), ['video']);
  await f.run('setSelection', { clips: [] });
  assert.equal(f.selected().length, 0);
  assert.equal((await f.run('setPlayhead', { timeTicks: '30' })).playheadTicks, '30');
  const effects = await f.run('listAvailableEffects', { kind: 'video', query: 'blu' });
  assert.deepEqual(effects.effects, [{ effect: 'AE.Blur', label: 'Blur' }]);
});

test('new contracts validate clip rows, ranges and values in UXP and are dispatched', async () => {
  const f = fixture(); pair(f, 0, 100);
  const base = f.args();
  assert.throws(() => validateArgs('cut_ranges', { ...base, closeGaps: true, ranges: [] }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateArgs('remove_clips', { ...base, ripple: true, clips: [{ trackType: 'video' }] }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateArgs('add_clip', { ...base, itemId: 'x', timeTicks: '0', videoTrackIndex: -2, audioTrackIndex: 0, mode: 'insert' }),
    { code: 'INVALID_REQUEST' });
  const dispatch = createDispatcher(f.apiHost, f.control, f.api);
  const listed = await dispatch({ command: 'list_tracks', args: { projectId: 'project-1' } });
  assert.equal(listed.readOnly, true);
  assert.deepEqual(listed.tracks.map((t) => [t.type, t.clips]), [['video', 1], ['audio', 1]]);
  const written = await dispatch({ command: 'split_clips', expiresAt: Date.now() + 10000, args: { ...base, timeTicks: '50' } });
  assert.equal(written.operationId, base.operationId);
  assert.equal(written.readOnly, false);
});


function withProject(f) {
  const media = { name: 'take.mov', getId: () => 'media', kind: 'clip' };
  const root = { name: 'Root', getId: () => 'root', getItems: async () => [media] };
  f.project.getRootItem = async () => root;
  f.module.ProjectItem = { cast: (x) => x };
  f.module.FolderItem = { cast: (x) => { if (x !== root) throw new Error('not a bin'); return x; } };
  f.module.ClipProjectItem = { cast: (x) => x };
  Object.assign(media, { isOffline: async () => false, isSequence: async () => false, getMediaFilePath: async () => '/private/take.mov' });
  f.module.Transcript = { hasTranscript: async () => true,
    exportToJSON: async () => JSON.stringify({ segments: [{ start: 1, duration: 2, text: 'hello' }] }) };
  return { media, root };
}

test('item info, transcript and add_clip use exact project item IDs', async () => {
  const f = fixture(); const { media } = withProject(f);
  const info = await f.run('getItemInfo', { itemId: 'media' });
  assert.equal(info.offline, false);
  assert.equal('mediaPath' in info, false);
  assert.equal((await f.run('getItemInfo', { itemId: 'media', includePath: true })).mediaPath, '/private/take.mov');
  assert.equal((await f.run('getClipTranscript', { itemId: 'media' })).segments?.[0]?.text ?? 'hello', 'hello');
  await assert.rejects(f.run('getItemInfo', { itemId: 'root' }), { code: 'ITEM_NOT_FOUND' });
  const calls = [];
  f.module.SequenceEditor.getEditor().createOverwriteItemAction = (item, time, video, audio) => {
    calls.push([item, time.ticks, video, audio]); return () => { f.clip(f.v, time.ticks, BigInt(time.ticks) + 50n); };
  };
  const added = await f.run('addClip', { itemId: 'media', timeTicks: '0', videoTrackIndex: 0, audioTrackIndex: -1, mode: 'overwrite' });
  assert.deepEqual(calls, [[media, '0', 0, -1]]);
  assert.equal(added.changedClips[0].endTicks, '50');
  await assert.rejects(f.run('addClip', { itemId: 'media', timeTicks: '0', videoTrackIndex: 3, audioTrackIndex: -1, mode: 'overwrite' }),
    { code: 'TRACK_NOT_FOUND' });
});

test('export commands go through the adapter with checked project paths', async () => {
  const f = fixture(); const calls = [];
  const record = (name) => async (...values) => { calls.push([name, ...values]); return true; };
  f.module.Constants.ExportType = { IMMEDIATELY: 'now', QUEUE_TO_AME: 'ame' };
  f.module.Exporter = { exportSequenceFrame: record('frame') };
  const manager = { exportSequence: record('render') };
  f.module.EncoderManager = { getManager: () => manager };
  f.module.AAFExportOptions = class {};
  f.module.ProjectConverter = { exportAsFinalCutProXML: record('xml'), exportAsOpenTimelineIO: record('otio'), exportAAF: record('aaf') };
  await f.run('exportFrame', { timeTicks: '10', outputPath: 'frames/a.png', width: 1920, height: 1080 });
  await f.run('exportFrame', { timeTicks: '10', outputPath: 'a.png', width: 100, height: 100 });
  await f.run('exportSequence', { presetPath: 'p.epr', outputPath: 'out/a.mov', destination: 'premiere' });
  for (const [format, outputPath] of [['fcpxml', 'a.xml'], ['otio', 'a.otio'], ['aaf', 'a.aaf']]) {
    const job = await f.run('exportTimeline', { format, outputPath });
    assert.ok(job.jobId, format);
  }
  assert.deepEqual(calls.map((c) => c[0]), ['frame', 'frame', 'render', 'xml', 'otio', 'aaf']);
  assert.deepEqual(calls[0].slice(3, 5), ['/root/frames/a.png', '/root/frames']);
  assert.equal(calls[2][2], 'now');
  assert.deepEqual(calls[2].slice(3, 6), ['/root/out/a.mov', '/root/p.epr', true]);
  await assert.rejects(f.run('exportFrame', { timeTicks: '0', outputPath: 'a.exe', width: 100, height: 100 }), { code: 'INVALID_API_ARGUMENT' });
});

test('sequence settings, range and graphic template are applied and read back', async () => {
  const f = fixture();
  let stored = { width: 1920, height: 1080, fps: 25 };
  const settingsOf = (s) => ({ state: s,
    getVideoFrameRect: async () => ({ width: s.width, height: s.height }), setVideoFrameRect: async (r) => { s.width = r.width; s.height = r.height; },
    getVideoFrameRate: () => ({ value: s.fps }), setVideoFrameRate: (r) => { s.fps = r.value; } });
  f.module.FrameRate = { createWithValue: (value) => ({ value }) };
  f.sequence.getSettings = async () => settingsOf({ ...stored });
  let depthActions = [];
  f.sequence.createSetSettingsAction = (s) => () => { stored = s.state; };
  f.sequence.createSetInPointAction = (t) => () => depthActions.push(['in', t.ticks]);
  f.sequence.createSetOutPointAction = (t) => () => depthActions.push(['out', t.ticks]);
  const result = await f.run('setSequenceSettings', { width: 1080, height: 1920, frameRate: '30' });
  assert.deepEqual([result.width, result.height, result.frameRate], [1080, 1920, 30]);
  await f.run('setSequenceRange', { target: 'in_out', inTicks: '10', outTicks: '20' });
  assert.deepEqual(depthActions, [['in', '10'], ['out', '20']]);
  assert.equal((await f.run('getSequenceSettings', {})).width, 1080);
  f.module.SequenceEditor.getEditor().insertMogrtFromPath = async (file) => { depthActions.push(['mogrt', file]); return [{}]; };
  assert.equal((await f.run('insertMogrt', { path: 'titles/a.mogrt', timeTicks: '0', videoTrackIndex: 0, audioTrackIndex: -1 })).insertedItems, 1);
  assert.deepEqual(depthActions.at(-1), ['mogrt', '/root/titles/a.mogrt']);
});

function withTemplate(f, { defaultLength = 200n, shift = false, locked = false } = {}) {
  f.apiHost.version = '27.0.1';
  const track = f.addVideoTrack();
  class Text {
    constructor(value) { this.value = value; this.font = 'Base'; }
    getText() { return this.value; } setText(v) { this.value = v; return true; }
    isFontNameEditable() { return !locked; } setFontName(v) { this.font = v; return true; }
    isFontSizeEditable() { return !locked; } setFontSize(v) { this.size = v; return true; }
  }
  const inserts = [];
  f.module.SequenceEditor.getEditor().insertMogrtFromPath = async (path, time, v, a) => {
    inserts.push([path, time.ticks, v, a]);
    if (shift) for (const c of f.v.clips) { c.start += 10n; c.end += 10n; }
    const c = f.clip(track, time.ticks, BigInt(time.ticks) + defaultLength, { id: 'template' });
    const graphic = f.component('AE.ADBE Capsule');
    graphic.params.push({ name: 'Comment', value: { getText: () => 'note' }, varying: false, keys: [] },
      { name: 'Title', value: new Text('Default'), varying: false, keys: [] },
      { name: 'Subtitle', value: new Text('Second'), varying: false, keys: [] });
    c.components.push(graphic);
    return [c.native];
  };
  const texts = (name = 'Title') => track.clips.map((c) => c.components[1].params.find((p) => p.name === name).value);
  return { track, inserts, texts };
}
const CAPTIONS = [{ startTicks: '0', endTicks: '30', text: 'One' }, { startTicks: '40', endTicks: '90', text: 'Two' }];

test('add_captions places, trims and fills one template per row without touching other tracks', async () => {
  const f = fixture(); pair(f, 0, 100); const t = withTemplate(f);
  const result = await f.run('addCaptions', { path: 'titles/sub.mogrt', videoTrackIndex: 1, captions: CAPTIONS, fontName: 'Inter-Bold', fontSize: 60 });
  assert.deepEqual([result.added, result.nextRow, result.textParam], [2, null, 'Title']);
  assert.deepEqual(t.inserts, [['/root/titles/sub.mogrt', '0', 1, -1], ['/root/titles/sub.mogrt', '40', 1, -1]]);
  assert.deepEqual(t.track.clips.map((c) => [c.start, c.end]), [[0n, 30n], [40n, 90n]]);
  assert.deepEqual(t.texts().map((x) => [x.value, x.font, x.size]), [['One', 'Inter-Bold', 60], ['Two', 'Inter-Bold', 60]]);
  assert.deepEqual(t.texts('Subtitle').map((x) => x.value), ['Second', 'Second']);
  assert.deepEqual([f.layout()[0], f.layout()[2]], [['0-100@1000'], ['0-100@1000']]);
  await assert.rejects(f.run('addCaptions', { path: 'a.mogrt', videoTrackIndex: 1, captions: CAPTIONS }), { code: 'TRACK_NOT_EMPTY' });
  const effects = await f.run('listClipEffects', { trackType: 'video', trackIndex: 1, clipIndex: 0, componentIndex: 1 });
  assert.equal(effects.parameters.find((p) => p.name === 'Title').value, 'One');
  const changed = await f.run('setGraphicText', { ...f.locator(t.track, 1), text: 'New', textParam: 'Subtitle' });
  assert.deepEqual(changed.text, 'New');
  await assert.rejects(f.run('setGraphicText', { ...f.locator(t.track, 1), text: 'x', textParam: 'Missing' }), { code: 'TEXT_NOT_FOUND' });
  await assert.rejects(f.run('setGraphicText', { ...f.locator(f.v, 0), text: 'x' }), { code: 'TEXT_NOT_FOUND' });
});

test('add_captions stops between rows near the deadline and reports partial failures', async () => {
  const f = fixture(); const t = withTemplate(f);
  const slow = await f.commands.addCaptions(f.args({ path: 'a.mogrt', videoTrackIndex: 1, captions: CAPTIONS }), Date.now() + 3000);
  assert.deepEqual([slow.added, slow.nextRow], [1, 1]);
  assert.equal(t.track.clips.length, 1);
  const rest = await f.run('addCaptions', { path: 'a.mogrt', videoTrackIndex: 1, captions: CAPTIONS.slice(slow.nextRow) });
  assert.equal(rest.added, 1);

  const g = fixture(); pair(g, 0, 100); withTemplate(g, { shift: true });
  await assert.rejects(g.run('addCaptions', { path: 'a.mogrt', videoTrackIndex: 1, captions: [{ startTicks: '5', endTicks: '30', text: 'x' }] }),
    { code: 'TIME_NOT_ON_FRAME' });
  await assert.rejects(g.run('addCaptions', { path: 'a.mogrt', videoTrackIndex: 1, captions: CAPTIONS }),
    (e) => e.code === 'OPERATION_OUTCOME_UNKNOWN' && /changed other clips/.test(e.message));
  const h = fixture(); withTemplate(h, { locked: true });
  await assert.rejects(h.run('addCaptions', { path: 'a.mogrt', videoTrackIndex: 1, captions: CAPTIONS, fontSize: 20 }),
    (e) => e.code === 'OPERATION_OUTCOME_UNKNOWN' && /font size/.test(e.message));
});

test('animate_clip writes exact keyframes, easing and refuses silent replacement', async () => {
  const f = fixture(); const c = f.clip(f.v, 50, 150);
  f.module.PointF = class { constructor(x, y) { this.x = x; this.y = y; } };
  f.module.Constants.InterpolationMode = { LINEAR: 0, BEZIER: 5, HOLD: 4 };
  const make = (name, value) => ({ name, value, varying: false, keys: [] });
  // Localized display names fall back to the fixed parameter order.
  c.components[0].params.splice(0, 1, make('Положение', [0.5, 0.5]), { ...make('Масштаб', 100), stopwatch: true },
    make('w', 100), make('u', true), make('Поворот', 0), make('Опорная', [0.5, 0.5]));
  const opacity = f.component('AE.ADBE Opacity'); opacity.params.splice(0, 1, make('Opacity', 100)); c.components.push(opacity);
  const animations = [
    { property: 'scale', keyframes: [{ offsetTicks: '0', value: 80 }, { offsetTicks: '20', value: 110 }] },
    { property: 'position', keyframes: [{ offsetTicks: '0', value: [0.2, 0.5] }, { offsetTicks: '100', value: [0.5, 0.5] }] },
    { property: 'opacity', keyframes: [{ offsetTicks: '0', value: 0 }, { offsetTicks: '10', value: 100 }] },
  ];
  const result = await f.run('animateClip', { ...f.locator(f.v, 0), animations, easing: 'ease' });
  assert.deepEqual(result.properties.map((p) => [p.property, p.before, p.keyframeTicks]),
    [['scale', 100, ['1000', '1020']], ['position', [0.5, 0.5], ['1000', '1100']], ['opacity', 100, ['1000', '1010']]]);
  assert.deepEqual(c.components[0].params[1].keys, [{ at: '1000', value: 80, mode: 5 }, { at: '1020', value: 110, mode: 5 }]);
  const again = { ...f.locator(f.v, 0), animations: animations.slice(0, 1), easing: 'linear' };
  await assert.rejects(f.run('animateClip', again), { code: 'PARAM_IS_KEYFRAMED' });
  const replaced = await f.run('animateClip', { ...again, replace: true, timeBase: 'clip' });
  assert.deepEqual(replaced.properties[0].keyframeTicks, ['0', '20']);
  await assert.rejects(f.run('animateClip', { ...again, replace: true, animations: [{ property: 'opacity',
    keyframes: [{ offsetTicks: '0', value: 0 }, { offsetTicks: '101', value: 1 }] }] }), { code: 'INVALID_REQUEST' });
});

test('caption and animation contracts reject malformed rows', () => {
  const f = fixture(); f.clip(f.v, 0, 100);
  const captions = (rows) => () => validateArgs('add_captions', f.args({ path: 'a.mogrt', videoTrackIndex: 1, captions: rows }));
  assert.doesNotThrow(captions(CAPTIONS));
  for (const rows of [[], CAPTIONS.slice().reverse(), [{ ...CAPTIONS[0], endTicks: '0' }], [{ ...CAPTIONS[0], text: ' ' }],
    [{ ...CAPTIONS[0], style: 1 }], Array(21).fill(CAPTIONS[0])]) assert.throws(captions(rows), { code: 'INVALID_REQUEST' });
  const animate = (rows) => () => validateArgs('animate_clip', { ...f.args(f.locator(f.v, 0)), easing: 'ease', animations: rows });
  const keys = [{ offsetTicks: '0', value: 1 }, { offsetTicks: '5', value: 2 }];
  assert.doesNotThrow(animate([{ property: 'scale', keyframes: keys }]));
  for (const rows of [[{ property: 'blur', keyframes: keys }], [{ property: 'position', keyframes: keys }],
    [{ property: 'scale', keyframes: keys.slice(1) }], [{ property: 'scale', keyframes: keys.slice().reverse() }],
    [{ property: 'scale', keyframes: keys }, { property: 'scale', keyframes: keys }]])
    assert.throws(animate(rows), { code: 'INVALID_REQUEST' });
});

const SECOND = 254016000000n;
// Two one-shot clips on a 25 fps grid; the second starts one second into its source.
function withSpeech(f) {
  const frame = SECOND / 25n;
  f.sequence.getTimebase = async () => String(frame);
  f.apiHost.version = '27.0.1';
  f.module.ClipProjectItem = { cast: (x) => x };
  const word = (text, start, duration) => ({ text, start, duration });
  const media = [word('Hello', 0, 0.4), word('there', 0.4, 0.4), word('.', 0.8, 0), word('um', 1.2, 0.2), word('Now', 1.6, 0.4), word('go', 2, 0.4)];
  const transcripts = { media: { segments: [{ words: media }] }, second: { segments: [{ words: [word('cut', 0.2, 0.3), word('Again', 1.2, 0.4)] }] } };
  f.module.Transcript = { hasTranscript: async (x) => !!transcripts[x.getId()], exportToJSON: async (x) => JSON.stringify(transcripts[x.getId()]) };
  pair(f, 0, 3n * SECOND, 0); pair(f, 3n * SECOND, 5n * SECOND, SECOND, 'second'); pair(f, 5n * SECOND, 6n * SECOND, 0, 'music');
  return { frame, track: { trackType: 'audio', trackIndex: 0 } };
}

test('get_sequence_transcript maps source words to frame-aligned sequence time and lists clips without speech', async () => {
  const f = fixture(); const { frame, track } = withSpeech(f);
  const result = await f.run('getSequenceTranscript', track);
  assert.deepEqual(result.rows.map((r) => r.text), ['Hello', 'there.', 'um', 'Now', 'go', 'Again']);
  assert.ok(result.rows.every((r) => BigInt(r.startTicks) % frame === 0n && BigInt(r.endTicks) % frame === 0n));
  assert.deepEqual([result.rows[5].startTicks, result.rows[5].clipIndex, result.rows[5].wordIndex], [String(SECOND * 32n / 10n), 1, 5]);
  assert.deepEqual(result.clipsWithoutWords, [{ clipIndex: 2, reason: 'no_transcript' }]);
  const captions = await f.run('getSequenceTranscript', { ...track, granularity: 'captions', maxWords: 2 });
  assert.deepEqual(captions.rows.map((r) => r.text), ['Hello there.', 'um Now', 'go', 'Again']);
  // A row is held over a short pause but not over a long one.
  assert.equal(captions.rows[0].endTicks, captions.rows[1].startTicks);
  assert.notEqual(captions.rows[2].endTicks, captions.rows[3].startTicks);
  const page = await f.run('getSequenceTranscript', { ...track, offset: 4, limit: 1 });
  assert.deepEqual([page.rows[0].text, page.nextOffset], ['go', 5]);
});

test('cut_words removes the word and its pause on all tracks and refuses changed text', async () => {
  const f = fixture(); const { track } = withSpeech(f);
  const cut = (words) => f.run('cutWords', { ...track, closeGaps: true, words });
  await assert.rejects(cut([{ fromWord: 2, toWord: 2, expectedText: 'uh' }]), { code: 'TRANSCRIPT_CHANGED' });
  await assert.rejects(cut([{ fromWord: 5, toWord: 6, expectedText: 'Again' }]), { code: 'TRANSCRIPT_CHANGED' });
  assert.equal(f.transactions.length, 0);
  const result = await cut([{ fromWord: 2, toWord: 2, expectedText: 'um' }]);
  assert.equal(result.removedTicks, String(SECOND * 4n / 10n));
  assert.deepEqual((await f.run('getSequenceTranscript', track)).rows.map((r) => r.text), ['Hello', 'there.', 'Now', 'go', 'Again']);
  assert.deepEqual(f.layout()[0], f.layout()[1]);
  assert.throws(() => validateArgs('cut_words', f.args({ ...track, closeGaps: true, words: [{ fromWord: 2, toWord: 1, expectedText: 'x' }] })), { code: 'INVALID_REQUEST' });
});

test('add_transcript_captions builds captions from speech and continues after a partial run', async () => {
  const f = fixture(); const { track } = withSpeech(f); const t = withTemplate(f, { defaultLength: SECOND });
  const args = { ...track, path: 'titles/sub.mogrt', videoTrackIndex: 1, maxWords: 2 };
  const first = await f.commands.addTranscriptCaptions(f.args(args), Date.now() + 3000);
  assert.deepEqual([first.added, first.total, first.nextCaption], [1, 4, 1]);
  const rest = await f.run('addTranscriptCaptions', { ...args, firstCaption: first.nextCaption });
  assert.deepEqual([rest.added, rest.nextCaption], [3, null]);
  assert.deepEqual(t.texts().map((x) => x.value), ['Hello there.', 'um Now', 'go', 'Again']);
  await assert.rejects(f.run('addTranscriptCaptions', { ...args, firstCaption: 4 }), { code: 'NOTHING_TO_CAPTION' });
});

test('copy_effects adds effects, values and shifted keyframes and reports what cannot be copied', async () => {
  const f = fixture();
  const from = f.clip(f.v, 0, 100, { sourceIn: 1000 }), to = f.clip(f.v, 100, 200, { sourceIn: 5000 });
  from.components[0].params[0] = { name: 'Scale', value: 120, varying: true, keys: [{ at: '1000', value: 100, mode: 5 }, { at: '1050', value: 120, mode: 0 }] };
  const blur = f.component('AE.Blur');
  blur.params.splice(0, 1, { name: 'Blurriness', value: 40, varying: false, keys: [] }, { name: 'Curve', value: { data: 1 }, varying: false, keys: [] });
  from.components.push(blur, f.component('AE.ADBE Text'));
  f.module.VideoFilterFactory.createComponent = async (n) => { const c = f.component(n);
    c.params.splice(0, 1, { name: 'Blurriness', value: 0, varying: false, keys: [] }, { name: 'Curve', value: { data: 0 }, varying: false, keys: [] }); return c; };
  const call = (extra) => f.run('copyEffects', { ...f.locator(f.v, 0), targets: [f.locator(f.v, 1)], what: 'all', ...extra });
  await assert.rejects(call({ targets: [f.locator(f.v, 0)] }), { code: 'INVALID_REQUEST' });
  const result = await call();
  assert.deepEqual([result.copiedEffects, result.copiedProperties, result.skippedEffects, result.skippedParameters, result.unconfirmedParameters],
    [['AE.Blur'], ['AE.ADBE Motion'], ['AE.ADBE Text'], ['Curve'], []]);
  assert.deepEqual(to.components.map((c) => c.matchName), ['AE.ADBE Motion', 'AE.Blur']);
  assert.equal(to.components[1].params[0].value, 40);
  assert.deepEqual(to.components[0].params[0].keys, [{ at: '5000', value: 100, mode: 5 }, { at: '5050', value: 120, mode: 0 }]);
  const count = f.transactions.length;
  await assert.rejects(call({ what: 'motion' }), { code: 'PARAM_IS_KEYFRAMED' });
  assert.equal(f.transactions.length, count);
  await call({ what: 'motion', replace: true });
  assert.equal(to.components.length, 2);
  await assert.rejects(f.run('copyEffects', { ...f.locator(f.v, 1), targets: [f.locator(f.v, 0)], what: 'effects', timeBase: 'clip' })
    .then(() => f.run('copyEffects', { ...f.locator(f.v, 0), targets: [{ ...f.locator(f.v, 1), expectedEndTicks: '1' }], what: 'effects' })), { code: 'CLIP_CHANGED' });
});

test('fade_audio writes volume keyframes at both edges of every clip and refuses unsafe input', async () => {
  const f = fixture(); const clips = [f.clip(f.a, 0, 100, { sourceIn: 1000 }), f.clip(f.a, 100, 150, { sourceIn: 3000 })];
  f.module.Constants.InterpolationMode = { LINEAR: 0 };
  for (const c of clips) {
    const volume = f.component('Internal Volume Stereo');
    volume.params.splice(0, 1, { name: 'Обход', value: false, varying: false, keys: [] }, { name: 'Уровень', value: 0.18, varying: false, keys: [], stopwatch: true });
    c.components = [volume];
  }
  const targets = () => [f.locator(f.a, 0), f.locator(f.a, 1)];
  await assert.rejects(f.run('fadeAudio', { clips: targets(), fadeInTicks: '30', fadeOutTicks: '30' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(f.run('fadeAudio', { clips: targets() }), { code: 'INVALID_REQUEST' });
  assert.equal(f.transactions.length, 0);
  await f.run('fadeAudio', { clips: targets(), fadeInTicks: '10', fadeOutTicks: '40' });
  const keys = (c) => c.components[0].params[1].keys.map((k) => [k.at, k.value]);
  assert.deepEqual(keys(clips[0]), [['1000', 0], ['1010', 0.18], ['1060', 0.18], ['1100', 0]]);
  assert.deepEqual(keys(clips[1]), [['3000', 0], ['3010', 0.18], ['3050', 0]]);
  await assert.rejects(f.run('fadeAudio', { clips: targets(), fadeInTicks: '10' }), { code: 'PARAM_IS_KEYFRAMED' });
});

test('source tools create subclips, attach proxies, relink missing media and start transcription', async () => {
  const f = fixture(); const { media, root } = withProject(f); f.apiHost.version = '27.0.1';
  const items = [media]; root.getItems = async () => items;
  media.createSubClipAction = (name, start, end, hard, options) => () => items.push({ name, getId: () => 'sub', made: [start.ticks, end.ticks, hard, options] });
  const sub = await f.run('createSubclip', { itemId: 'media', name: 'Answer', startTicks: '10', endTicks: '50', takeAudio: false });
  assert.deepEqual([sub.itemId, items[1].made], ['sub', ['10', '50', false, { takeVideo: true, takeAudio: false }]]);
  await assert.rejects(f.run('createSubclip', { itemId: 'media', name: 'x', startTicks: '5', endTicks: '5' }), { code: 'INVALID_REQUEST' });

  let proxy = null, path = '/old/take.mov', offline = false;
  Object.assign(media, { canProxy: async () => true, hasProxy: async () => !!proxy, attachProxy: async (p, high) => { assert.equal(high, false); proxy = p; return true; },
    canChangeMediaPath: async () => true, isOffline: async () => offline, getMediaFilePath: async () => path,
    changeMediaFilePath: async (p) => { path = p; offline = false; return true; } });
  await f.run('attachProxy', { itemId: 'media', path: 'proxy/take.mov' });
  assert.equal(proxy, '/root/proxy/take.mov');
  await assert.rejects(f.run('attachProxy', { itemId: 'media', path: 'proxy/b.mov' }), { code: 'PROXY_EXISTS' });
  await assert.rejects(f.run('relinkMedia', { itemId: 'media', path: 'footage/take.mov' }), { code: 'MEDIA_ONLINE' });
  assert.equal(path, '/old/take.mov');
  offline = true;
  assert.deepEqual((await f.run('listOfflineMedia', {})).items, [{ itemId: 'media', name: 'take.mov', fileName: 'take.mov' }]);
  assert.equal((await f.run('relinkMedia', { itemId: 'media', path: 'footage/take.mov' })).offline, false);
  assert.equal(path, '/root/footage/take.mov');

  const started = [];
  Object.assign(f.module.Transcript, { isLanguagePackAvailable: (l) => l === 'en-US', transcribeClipProjectItem: async (...a) => { started.push(a); return true; } });
  const speak = (extra) => f.run('transcribeClip', { itemId: 'media', language: 'en-US', ...extra });
  await assert.rejects(speak(), { code: 'TRANSCRIPT_EXISTS' });
  await assert.rejects(speak({ replace: true, language: 'ru-RU' }), { code: 'LANGUAGE_PACK_MISSING' });
  assert.equal(started.length, 0);
  assert.ok((await speak({ replace: true })).jobId);
  assert.deepEqual(started, [[media, { language: 'en-US' }]]);
});

// Shapes follow Adobe's 27.1 beta type declarations; no live 27.1 host was available.
function withNewer(f, { slip = 0n } = {}) {
  f.apiHost.version = '27.1.0';
  const calls = [];
  Object.assign(f.module.Constants.MediaType, { VIDEO: 'video', AUDIO: 'audio' });
  const find = (native) => [...f.v.clips, ...f.a.clips].find((c) => c.native === native);
  f.module.SequenceEditor.getEditor().createRazorTrackAction = (type, index, at, linked, align) => () => {
    calls.push(['razor', type, index, at.ticks, linked, align]);
    const track = type === 'video' ? f.v : f.a, t = BigInt(at.ticks) + slip;
    const c = track.clips.find((x) => x.start < t && t < x.end);
    const right = f.clip(track, t, c.end, { id: c.id, sourceIn: c.sourceIn + t - c.start });
    right.speed = c.speed; c.end = t;
  };
  f.module.ClipSpeedOptions = class {
    setSpeed(v) { this.speed = v; return this; } setDuration(v) { this.duration = v.ticks; return this; }
    setRippleEdit(v) { this.ripple = v; return this; } setReverseSpeed(v) { this.reverse = v; return this; }
    setMaintainAudioPitch(v) { this.pitch = v; return this; }
  };
  f.module.ClipSpeed = { createSetClipSpeedAction: (selection, o) => { const items = selection.items.slice(); return () => {
    calls.push(['speed', items.length, { ...o }]);
    for (const native of items) { const c = find(native); c.speed = o.speed; c.end = c.start + BigInt(o.duration) + slip;
      if (o.reverse !== undefined) c.native.isSpeedReversed = async () => o.reverse; }
  }; } };
  for (const track of [f.v, f.a]) {
    track.locked = false; track.targeted = true;
    Object.defineProperty(track.native, 'locked', { get: () => track.locked });
    track.native.isTargeted = () => track.targeted;
    track.native.createSetLockedAction = (v) => () => { track.locked = v; };
    track.native.createSetTargetedAction = (v) => () => { track.targeted = v; };
  }
  return { calls };
}

test('commands for Premiere 27.1 are refused on older hosts before any edit', async () => {
  const f = fixture(); pair(f, 0, 100); f.apiHost.version = '27.0.1';
  const dispatch = createDispatcher(f.apiHost, f.control, f.api), at = f.locator(f.v, 0);
  const send = (command, extra) => dispatch({ command, expiresAt: Date.now() + 10000, args: f.args(extra) });
  await assert.rejects(send('set_clip_speed', { clips: [at], speed: '2' }), { code: 'UNSUPPORTED_HOST' });
  await assert.rejects(send('save_effect_preset', { ...at, name: 'x', outputPath: 'x.prfpset', what: 'all' }), { code: 'UNSUPPORTED_HOST' });
  await assert.rejects(send('create_layer_item', { kind: 'adjustment_layer' }), { code: 'UNSUPPORTED_HOST' });
  await assert.rejects(send('set_track', { trackType: 'video', trackIndex: 0, locked: true, muted: true }), { code: 'UNSUPPORTED_HOST' });
  assert.equal(f.v.muted, false);
  assert.equal('locked' in (await f.run('listTracks', {})).tracks[0], false);
  assert.equal(f.transactions.length, 0);
});

test('split_clips uses the native razor on 27.1 in one step, also for speed-changed clips', async () => {
  const f = fixture(); pair(f, 0, 100); const { calls } = withNewer(f);
  f.v.clips[0].speed = 2; f.a.clips[0].speed = 2;
  assert.equal((await f.run('splitClips', { timeTicks: '40' })).splitClips, 2);
  assert.deepEqual(calls, [['razor', 'video', 0, '40', false, 'video'], ['razor', 'audio', 0, '40', false, 'video']]);
  assert.deepEqual(f.layout(), [['0-40@1000', '40-100@1040'], ['0-40@1000', '40-100@1040']]);
  assert.equal(f.transactions.length, 1);
  await assert.rejects(f.run('splitClips', { timeTicks: '45' }), { code: 'TIME_NOT_ON_FRAME' });

  const g = fixture(); pair(g, 0, 100); withNewer(g);
  await g.run('cutRanges', { closeGaps: true, ranges: [{ startTicks: '20', endTicks: '40' }] });
  assert.deepEqual(g.layout(), [['0-20@1000', '20-80@1040'], ['0-20@1000', '20-80@1040']]);

  const h = fixture(); pair(h, 0, 100); withNewer(h, { slip: 1n });
  await assert.rejects(h.run('splitClips', { timeTicks: '40' }), { code: 'OPERATION_OUTCOME_UNKNOWN' });
});

test('set_clip_speed keeps the source range, checks room and confirms the result', async () => {
  const f = fixture(); pair(f, 0, 100); pair(f, 100, 200, 2000, 'second'); const { calls } = withNewer(f);
  const both = (index = 0) => [f.locator(f.v, index), f.locator(f.a, index)];
  await assert.rejects(f.run('setClipSpeed', { clips: both() }), { code: 'INVALID_REQUEST' });
  await assert.rejects(f.run('setClipSpeed', { clips: both(), speed: '0' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(f.run('setClipSpeed', { clips: [f.locator(f.v, 0), f.locator(f.a, 1)], speed: '2' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(f.run('setClipSpeed', { clips: both(), speed: '0.5' }), { code: 'NO_ROOM' });
  assert.equal(f.transactions.length, 0);
  const fast = await f.run('setClipSpeed', { clips: both(), speed: '2', maintainPitch: true });
  assert.deepEqual(calls[0], ['speed', 2, { speed: 2, duration: '50', ripple: false, pitch: true }]);
  assert.deepEqual([fast.lengthAsRequested, fast.previousSpeed, fast.clips.map((c) => [c.endTicks, c.speed])], [true, 1, [['50', 2], ['50', 2]]]);
  // From 2x to 3x: 50 x 2 / 3 rounds to a whole frame.
  await f.run('setClipSpeed', { clips: both(), speed: '3' });
  assert.equal(calls[1][2].duration, '30');
  const back = await f.run('setClipSpeed', { clips: both(), reverse: true });
  assert.deepEqual([calls[2][2].duration, calls[2][2].speed, back.clips[0].reversed], ['30', 3, true]);
  await f.run('setClipSpeed', { clips: both(1), speed: '0.5', keepDuration: true });
  assert.equal(calls[3][2].duration, '100');
  await f.run('setClipSpeed', { clips: both(), speed: '1', ripple: true });
  assert.deepEqual([calls[4][2].duration, calls[4][2].ripple], ['90', true]);

  const g = fixture(); pair(g, 0, 100); withNewer(g, { slip: 10n });
  assert.equal((await g.run('setClipSpeed', { clips: [g.locator(g.v, 0)], speed: '2' })).lengthAsRequested, false);
  g.module.ClipSpeed.createSetClipSpeedAction = () => () => {};
  await assert.rejects(g.run('setClipSpeed', { clips: [g.locator(g.v, 0)], speed: '4' }), { code: 'OPERATION_OUTCOME_UNKNOWN' });
});

test('set_track locks and targets tracks on 27.1 and reads the state back', async () => {
  const f = fixture(); pair(f, 0, 100); withNewer(f);
  const track = { trackType: 'video', trackIndex: 0 };
  const result = await f.run('setTrack', { ...track, locked: true, targeted: false });
  assert.deepEqual([result.locked, result.targeted, result.muted], [true, false, false]);
  const [row] = (await f.run('listTracks', {})).tracks;
  assert.deepEqual([row.locked, row.targeted], [true, false]);
  f.v.native.createSetLockedAction = () => () => {};
  await assert.rejects(f.run('setTrack', { ...track, locked: false }), { code: 'OPERATION_OUTCOME_UNKNOWN' });
});

test('save_effect_preset writes chosen effects to a checked project path', async () => {
  const f = fixture(); const c = f.clip(f.v, 0, 100); withNewer(f);
  c.components.push(f.component('AE.Blur'));
  f.module.Constants.EffectPresetTimingMode = { SCALE: 's', ANCHOR_TO_IN_POINT: 'in', ANCHOR_TO_OUT_POINT: 'out' };
  const files = [];
  f.module.EffectPresets = { createFile: async (...a) => { files.push(a); return files.length < 3; } };
  const save = (extra) => f.run('saveEffectPreset', { ...f.locator(f.v, 0), name: 'Look', outputPath: 'presets/look.prfpset', what: 'effects', ...extra });
  await assert.rejects(save({ outputPath: 'look.txt' }), { code: 'INVALID_API_ARGUMENT' });
  assert.deepEqual((await save()).effects, ['AE.Blur']);
  assert.deepEqual(files[0], [c.native, [c.components[1]], { name: 'Look', description: '', timingMode: 'in', outputPath: '/root/presets/look.prfpset' }]);
  assert.deepEqual((await save({ what: 'all', timing: 'scale' })).effects, ['AE.ADBE Motion', 'AE.Blur']);
  await assert.rejects(save(), { code: 'HOST_WRITE_FAILED' });
  c.components.pop();
  await assert.rejects(save(), { code: 'EFFECT_NOT_FOUND' });
});

test('create_layer_item uses sequence size and rate and confirms one new item', async () => {
  const f = fixture(); const { media, root } = withProject(f); withNewer(f);
  const items = [media], made = []; root.getItems = async () => items;
  f.sequence.getSettings = async () => ({ getVideoFrameRect: async () => ({ width: 1080, height: 1920 }), getVideoFrameRate: () => ({ value: 25 }) });
  f.module.Color = class { constructor(...v) { this.v = v; } };
  const add = (kind, name) => { const id = `layer${items.length}`; const item = { name, getId: () => id, createSetNameAction: (v) => () => { item.name = v; } };
    items.push(item); made.push(kind); };
  f.module.ProjectActions = {
    createAdjustmentLayerProjectItemAction: (p, rate, o) => () => { assert.deepEqual([rate.value, o], [25, { width: 1080, height: 1920 }]); add('adjustment', 'Adjustment Layer'); },
    createColorMatteProjectItemAction: (p, color, rate, o) => () => { assert.deepEqual([color.v, o.name], [[1, 0, 0.2, 1], 'Red']); add('matte', o.name); },
    createTransparentVideoProjectItemAction: () => () => {},
  };
  const layer = await f.run('createLayerItem', { kind: 'adjustment_layer', name: 'Grade' });
  assert.deepEqual([layer.itemId, layer.name, items[1].name, layer.width], ['layer1', 'Grade', 'Grade', 1080]);
  assert.equal((await f.run('createLayerItem', { kind: 'color_matte', name: 'Red', color: '#FF0033' })).itemId, 'layer2');
  await assert.rejects(f.run('createLayerItem', { kind: 'color_matte' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(f.run('createLayerItem', { kind: 'adjustment_layer', color: '#FF0033' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(f.run('createLayerItem', { kind: 'transparent_video' }), { code: 'OPERATION_OUTCOME_UNKNOWN' });
  assert.deepEqual(made, ['adjustment', 'matte']);
});
