const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { mkdtemp, mkdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

test('panel tools bind transcripts and edits to the current turn and a separate verified copy', async t => {
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
  const { atomicWrite } = await import('../mcp/file-bridge.mjs');
  const { CHAT_TOOL_LEASE, createPanelTools } = await import('../mcp/chat-premiere-tools.mjs');
  const { createServer } = await import('../mcp/server.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'premiere-panel-tools-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const directory = join(dir, 'mcp-bridge');
  await mkdir(directory);
  const scope = { id: 'fixture', path: '/fixture/original.prproj', sequenceId: 'source', sequence: 'Cut' };
  const bridgeId = randomUUID(), lease = randomUUID(), session = 'session';
  const leaseFile = join(dir, CHAT_TOOL_LEASE);
  await atomicWrite(leaseFile, { lease, session, bridgeId, scope, expiresAt: Date.now() + 60000 });
  await atomicWrite(join(dir, 'mcp-host.json'), { session, heartbeatAt: Date.now() });
  const project = { id: scope.id, path: scope.path, activeSequence: { id: scope.sequenceId } };
  const writes = [], trimAttempts = [];
  const handle = name => ({ $ref: name, summary: { name }, scope: { assetId: 'media' } });
  const bridge = {
    async call(command, args) {
      if (command === 'get_project') return { project: { ...project, path: args.includePath ? project.path : undefined } };
      if (command === 'get_sequences') return { projectId: project.id, sequences: [project.activeSequence].filter(Boolean), page: { offset: args.offset } };
      if (command === 'get_project_items') {
        assert.equal(args.projectId, scope.id);
        return { items: [], page: { offset: args.offset, nextOffset: 2 } };
      }
      if (command === 'get_sequence_clips') {
        assert.deepEqual(args, { sequenceId: 'source', mediaType: 'video', trackIndex: 0, offset: 2 });
        return { clips: [], page: { offset: 2, nextOffset: null } };
      }
      if (command === 'get_capabilities') return { host: { version: '26.5.0' } };
      if (command === 'api_context') return {
        sequence: { ...handle(args.sequenceId), scope: { projectId: scope.id, sequenceId: args.sequenceId } },
      };
      if (command === 'api_apply_actions') {
        writes.push({ command, ...args });
        return { applied: args.actions.length };
      }
      if (command === 'project_close') {
        project.path = '/fixture/other.prproj';
        return { jobId: 'close-job' };
      }
      if (command === 'api_get_job') return { id: args.jobId, state: 'native_succeeded',
        scope: { projectId: args.jobId === 'foreign-job' ? 'other-project' : project.id } };
      if (command === 'api_subscribe_events') return { subscriptionId: 'panel-event' };
      if (command === 'api_poll_events') return { events: [{ subscriptionId: 'external-event' }, { subscriptionId: 'panel-event' }], nextCursor: 2 };
      if (command === 'api_unsubscribe_events') return { removed: true };
      if (command === 'duplicate_sequence') {
        writes.push({ command, ...args });
        return { sequence: { id: args.name === 'manual backup' ? 'explicit-backup' : args.sequenceId === 'source' ? 'backup' : 'work', name: args.name },
          sourceSequenceId: args.sequenceId };
      }
      if (command === 'trim_clip') {
        trimAttempts.push(structuredClone(args));
        if (trimAttempts.length === 1) throw Object.assign(new Error('Bridge timed out'), { code: 'BRIDGE_TIMEOUT' });
        writes.push({ command, ...args });
        return { sequence: { id: 'work' }, saved: false };
      }
      if (command === 'move_clip') {
        writes.push({ command, ...args });
        return { sequence: { id: 'work' }, saved: false };
      }
      assert.equal(command, 'api_read');
      if (args.memberId === 'TickTime@ticks') return { value: args.target };
      if (args.memberId === 'Transcript.exportToJSON') {
        assert.ok(['transcriptSegments', 'transcriptWords'].includes(args.view));
        return { value: { available: true, rows: [args.view === 'transcriptWords'
          ? { start: 0.25, end: 0.75, text: 'Hello' } : { start: 0, end: 1, text: 'Hello' }] } };
      }
      const values = {
        'Sequence#getTimebase': '10594584000', 'Sequence#getVideoTrackCount': 0, 'Sequence#getAudioTrackCount': 1,
        'Sequence#getAudioTrack': handle('A1'), 'AudioTrack#getTrackItems': {
          items: [handle('clip')], page: { nextOffset: null },
        },
        'AudioClipTrackItem#getStartTime': handle('0'), 'AudioClipTrackItem#getEndTime': handle('100'),
        'AudioClipTrackItem#getInPoint': handle('10'), 'AudioClipTrackItem#getOutPoint': handle('110'),
        'AudioClipTrackItem#getSpeed': 1, 'AudioClipTrackItem#isSpeedReversed': false,
        'AudioClipTrackItem#getProjectItem': handle('media'), 'ClipProjectItem.cast': handle('source-media'),
        'Transcript.hasTranscript': true,
      };
      assert.ok(Object.hasOwn(values, args.memberId), args.memberId);
      return { value: values[args.memberId] };
    },
  };
  const server = createPanelTools(dir, {
    discover: async () => ({ directory, marker: { bridgeId } }), bridgeFor: () => bridge,
  });
  const client = new Client({ name: 'panel-tools-fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => { await client.close(); await server.close(); });
  const standalone = createServer(bridge, { readOnly: false });
  const external = new Client({ name: 'standalone-parity', version: '1' });
  const [externalClient, externalServer] = InMemoryTransport.createLinkedPair();
  await standalone.connect(externalServer);
  await external.connect(externalClient);
  t.after(async () => { await external.close(); await standalone.close(); });
  const panelList = (await client.listTools()).tools;
  const externalList = (await external.listTools()).tools;
  for (const tool of externalList) {
    const panel = panelList.find(candidate => candidate.name === tool.name);
    assert.ok(panel, tool.name);
    assert.deepEqual(panel.annotations, tool.annotations);
  }
  assert.ok(panelList.length > externalList.length);
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: { lease, ...args } });
    return JSON.parse(result.content[0].text);
  }
  const transcriptName = 'premiere_read_clip_transcript';
  const clip = { trackIndex: 0, clipIndex: 0 };
  assert.equal((await call('premiere_get_project')).project.path, undefined);
  assert.equal((await call('premiere_get_sequences', { offset: 1 })).page.offset, 1);
  assert.equal((await call('premiere_get_project_items', { limit: 2 })).page.nextOffset, 2);
  assert.equal((await call('premiere_get_sequence_clips', { mediaType: 'video', trackIndex: 0, offset: 2 })).page.offset, 2);
  assert.equal((await call('premiere_api_get_job', { jobId: 'foreign-job' })).error.code, 'PREMIERE_CHANGED');
  assert.equal((await call('premiere_api_subscribe_events', { eventId: 'Constants.SequenceEvent.ACTIVATED' })).subscriptionId, 'panel-event');
  assert.deepEqual((await call('premiere_api_poll_events')).events, [{ subscriptionId: 'panel-event' }]);
  assert.equal((await call('premiere_api_unsubscribe_events', { subscriptionId: 'external-event' })).error.code, 'SUBSCRIPTION_OUT_OF_SCOPE');
  assert.equal((await call('premiere_api_unsubscribe_events', { subscriptionId: 'panel-event' })).removed, true);
  assert.deepEqual((await call('premiere_api_poll_events')).events, []);
  const transcript = await call(transcriptName, clip);
  assert.equal(transcript.available, true);
  assert.deepEqual(transcript.rows, [{ start: 0, end: 1, text: 'Hello' }]);
  assert.deepEqual((await call(transcriptName, { ...clip, granularity: 'words' })).rows,
    [{ start: 0.25, end: 0.75, text: 'Hello' }]);
  assert.equal(writes.length, 0);
  assert.equal((await call(transcriptName, { ...clip, lease: randomUUID() })).error.code, 'TURN_ENDED');
  project.path = '/fixture/same-guid-copy.prproj';
  assert.equal((await call(transcriptName, clip)).error.code, 'PREMIERE_CHANGED');
  project.path = scope.path;

  const trimName = 'premiere_trim_working_clip';
  const trim = { ...clip, trackType: 'audio', operationId: randomUUID(), expectedProjectItemId: 'media',
    expectedStartTicks: '0', expectedEndTicks: '100', expectedInTicks: '10', expectedOutTicks: '110',
    newStartTicks: '20', newEndTicks: '90' };
  assert.equal((await call(trimName, trim)).error.code, 'WORKING_COPY_REQUIRED');
  const moveName = 'premiere_move_working_clip';
  const { newEndTicks, operationId, ...move } = trim;
  const readWorkName = 'premiere_get_working_track_clips';
  const audioTrack = { trackType: 'audio', trackIndex: 0, offset: 2 };
  assert.equal((await call(readWorkName, audioTrack)).error.code, 'WORKING_COPY_REQUIRED');
  assert.equal((await call(moveName, move)).error.code, 'WORKING_COPY_REQUIRED');
  const copy = await call('premiere_prepare_working_copy');
  assert.equal(copy.id, 'work');
  assert.equal(copy.backup.id, 'backup');
  assert.deepEqual(writes.map(x => x.sequenceId), ['source', 'backup']);
  const otherProject = await call('premiere_api_context', { projectId: 'outside', sequenceId: 'other' });
  assert.equal(otherProject.error.code, 'PREMIERE_CHANGED');
  const raw = async (memberId, target, parameters) => call('premiere_api_apply_actions', { actions: [{ memberId, target, parameters }] });
  assert.equal((await raw('VideoClipTrackItem#createSetDisabledAction', 'unknown', { disabled: true })).error.code, 'HANDLE_OUT_OF_SCOPE');
  for (const sequenceId of ['backup', 'work']) await call('premiere_api_context', { sequenceId });
  assert.equal((await raw('VideoClipTrackItem#createSetDisabledAction', 'backup', { disabled: true })).error.code, 'RETAINED_BACKUP_PROTECTED');
  assert.equal((await raw('SequenceEditor#createRemoveItemsAction', 'work', {
    trackItemSelection: { $selection: ['backup'] },
  })).error.code, 'RETAINED_BACKUP_PROTECTED');
  assert.equal((await raw('VideoClipTrackItem#createSetDisabledAction', 'work', { disabled: true })).applied, 1);
  assert.equal(writes.at(-1).projectId, scope.id);
  assert.equal((await call('premiere_duplicate_sequence', { sequenceId: 'source', name: 'manual backup', retainBackup: true })).sequence.id, 'explicit-backup');
  assert.equal((await call('premiere_delete_working_sequence', { sequenceId: 'explicit-backup' })).error.code, 'RETAINED_BACKUP_PROTECTED');
  assert.equal((await call('premiere_prepare_working_copy')).id, 'work');
  const listing = await call(readWorkName, audioTrack);
  assert.equal(listing.sequenceId, 'work');
  assert.deepEqual(listing.clips, [{ trackType: 'audio', trackIndex: 0, clipIndex: 2, name: 'media',
    expectedProjectItemId: 'media', expectedStartTicks: '0', expectedEndTicks: '100',
    expectedInTicks: '10', expectedOutTicks: '110' }]);
  const wronglyScoped = await client.callTool({ name: moveName, arguments: { lease, ...move, sequenceId: 'source' } });
  assert.equal(wronglyScoped.isError, true);
  assert.equal((await call(moveName, move)).sequence.id, 'work');
  assert.equal(writes.at(-1).sequenceId, 'work');
  assert.match(writes.at(-1).operationId, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  assert.equal((await call(trimName, trim)).sequence.id, 'work');
  assert.equal(writes.at(-1).sequenceId, 'work');
  assert.deepEqual(trimAttempts, [trimAttempts[0], trimAttempts[0]]);
  assert.equal(trimAttempts[0].operationId, trim.operationId);
  assert.deepEqual(await call('premiere_project_close', { confirm: true }), { jobId: 'close-job' });
  assert.equal((await call('premiere_get_project')).error.code, 'PREMIERE_CHANGED');
  assert.equal((await call('premiere_api_get_job', { jobId: 'other-job' })).error.code, 'PREMIERE_CHANGED');
  assert.equal((await call('premiere_api_get_job', { jobId: 'close-job' })).state, 'native_succeeded');
  project.path = scope.path;
  project.activeSequence = null;
  await atomicWrite(leaseFile, { lease, session, bridgeId, scope: { ...scope, sequenceId: undefined }, expiresAt: Date.now() + 60000 });
  assert.equal((await call('premiere_get_project')).project.activeSequence, null);
  assert.equal((await call(trimName, trim)).error.code, 'NO_ACTIVE_SEQUENCE');
  await rm(leaseFile);
  assert.equal((await call(trimName, trim)).error.code, 'TURN_ENDED');
  assert.equal(writes.length, 6);
});

test('cut ranges retain exact frame-aligned source segments and reject overlaps', async () => {
  const { retainedRanges } = await import('../mcp/chat-premiere-tools.mjs');
  assert.deepEqual(retainedRanges(0n, 100n, 10n, [{ startTicks: '30', endTicks: '50' }]),
    [{ start: 0n, end: 30n }, { start: 50n, end: 100n }]);
  assert.throws(() => retainedRanges(0n, 100n, 10n, [{ startTicks: '31', endTicks: '50' }]),
    { code: 'INVALID_CUT_RANGES' });
  assert.throws(() => retainedRanges(0n, 100n, 10n,
    [{ startTicks: '30', endTicks: '50' }, { startTicks: '40', endTicks: '60' }]), { code: 'INVALID_CUT_RANGES' });
  assert.throws(() => retainedRanges(0n, 100n, 10n, [{ startTicks: '0', endTicks: '100' }]), { code: 'EMPTY_CUT' });
});
