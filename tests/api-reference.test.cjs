const test = require('node:test'),
  assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { API_CONTRACTS, apiPolicy } = require('../build/lib/runtime.cjs');
const catalog = JSON.parse(readFileSync(resolve(__dirname, '../data/adobe-api.json')));
test('native accepted/failed exports and subscription registration never become full workflow verification', async () => {
  const { describe } = await import('../mcp/reference.mjs');
  const encoder = describe({ id: 'EncoderManager#encodeProjectItem' }).execution;
  assert.equal(encoder.liveVerified, false);
  assert.equal(encoder.latestNativeObservation.outcome, 'native-return-true-output-failed');
  const completion = describe({ id: 'EncoderManager!EVENT_RENDER_COMPLETE' }).execution;
  assert.equal(completion.liveVerified, false);
  assert.equal(completion.latestNativeObservation.outcome, 'subscription-registered');
  const matrix = JSON.parse(readFileSync(resolve(__dirname, '../data/api-coverage-matrix.json')));
  assert.equal(matrix.members.find(m => m.id === 'EncoderManager#encodeProjectItem').verification.state, 'pending-live-check');
  assert.equal(matrix.members.find(m => m.id === 'EncoderManager#encodeProjectItem').latestNativeObservation.outcome, encoder.latestNativeObservation.outcome);
});
test('generated execution contracts match the complete licensed Adobe catalog and retain all array/tuple signatures', async () => {
  const all = [...catalog.classes.flatMap((c) => c.members), ...catalog.constants];
  assert.equal(catalog.classes.length, 73);
  assert.equal(all.length, 707);
  assert.equal(new Set(all.map((m) => m.id)).size, all.length);
  assert.match(catalog.provenance.commit, /^[a-f0-9]{40}$/);
  assert.equal(catalog.provenance.sdkVersion, '26.5.0');
  assert.match(
    readFileSync(resolve(__dirname, '../data/ADOBE-LICENSE.txt'), 'utf8'),
    /Apache License/,
  );
  const stripped = all.map(({ description, source, ...m }) => m);
  assert.deepEqual(
    [...API_CONTRACTS.classes.flatMap((c) => c.members), ...API_CONTRACTS.constants],
    stripped,
  );
  const byId = new Map(all.map((m) => [m.id, m]));
  assert.equal(byId.get('VideoTrack#getTrackItems').result.items.name, 'VideoClipTrackItem');
  assert.equal(byId.get('Project#getSequences').result.items.name, 'Sequence');
  assert.equal(byId.get('Transcript.transcribeClipProjectItem').since, '26.5');
  assert.equal(byId.get('Marker@guid').since, '26.3');
  assert.equal(apiPolicy(byId.get('Color@red')).mode, 'read');
  assert.ok(all.every((m) => m.parameters.every((p) => p.name && !/Parameters/.test(p.name))));
  const { sdkSignatures, clean } = await import('../scripts/adobe-reference.mjs');
  assert.equal(clean('Promise\\<[*Sequence[]*](sequence.md)\\>'), 'Promise<Sequence[]>');
  assert.equal(sdkSignatures('export type X = {};').X.constructor, undefined);
});
test('offline API search, describe, coverage and MCP resources work through real stdio without Premiere', async (t) => {
  const { Client } = await import('@modelcontextprotocol/client');
  const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
  const client = new Client({ name: 'api-reference-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(__dirname, '../mcp/server.mjs')],
      env: {
        ...process.env,
        PREMIERE_MCP_BRIDGE_DIR: resolve(__dirname, '../build/nonexistent-reference-test'),
        PREMIERE_MCP_READ_ONLY: '1',
      },
    }),
  );
  const result = await client.callTool({
    name: 'premiere_api_coverage',
    arguments: { hostVersion: '26.5.0' },
  });
  assert.equal(result.structuredContent.members, 707);
  assert.equal(result.structuredContent.types, 73);
  const search = await client.callTool({
    name: 'premiere_api_search',
    arguments: { query: 'keyframe', className: 'ComponentParam' },
  });
  assert.ok(search.structuredContent.members.length > 0);
  const description = await client.callTool({
    name: 'premiere_api_describe',
    arguments: { id: 'SequenceEditor#createRemoveItemsAction' },
  });
  assert.equal(description.structuredContent.execution.tool, 'premiere_api_apply_actions');
  const workflowSearch = args => client.callTool({
    name: 'premiere_api_search',
    arguments: { source: 'workflow', ...args },
  });
  const found = await workflowSearch({ query: 'remove silence' });
  const workflowId = found.structuredContent.results.find(row => row.id === 'workflow:silence-and-audio-levels')?.id;
  assert.ok(workflowId);
  const workflow = (await client.callTool({
    name: 'premiere_api_describe', arguments: { id: workflowId, hostVersion: '26.5.0' },
  })).structuredContent;
  assert.equal(workflow.referenceType, 'workflow');
  assert.deepEqual(workflow.execution, { mode: 'reference', tool: null });
  assert.ok(workflow.panelOnlyTools.includes('premiere_apply_working_cuts'));
  assert.ok(workflow.memberRoutes.find(row => row.id === 'Transcript.exportToJSON').execution.liveVerified);
  assert.ok((await workflowSearch({ mode: 'read' })).isError);
  const versioned = async (id, hostVersion) => (await client.callTool({
    name: 'premiere_api_describe', arguments: { id, hostVersion },
  })).structuredContent;
  assert.equal((await versioned('ProjectConverter.exportAsOpenTimelineIO', '25.6')).execution.versionCompatible, false);
  assert.equal((await versioned('TickTime.timeToTimecode', '26.5')).execution.versionCompatible, false);
  const newHost = await versioned('new MogrtText', '27.0');
  assert.equal(newHost.execution.versionCompatible, true);
  assert.equal(newHost.execution.liveVerified, false);
  assert.deepEqual((await versioned('Application', '27.0')).members, []);
  const lookup = async (query, options = {}) => (await client.callTool({
    name: 'premiere_api_search', arguments: { source: 'capabilities', query, hostVersion: '26.5', ...options },
  })).structuredContent;
  const task = await lookup('remove pauses from the sequence', { limit: 1 });
  assert.equal(task.surface, 'standalone');
  assert.equal(task.counts.api, 707);
  assert.equal(task.results[0].id, workflowId);
  assert.equal(task.results[0].tools.find(row => row.tool === 'premiere_apply_working_cuts').registeredHere, false);
  const registeredTools = (await client.listTools()).tools;
  const sequenceTool = await versioned('tool:premiere_get_sequence_clips', '26.5');
  assert.equal(sequenceTool.registeredHere, true);
  assert.deepEqual(sequenceTool.inputSchema, registeredTools.find(tool => tool.name === sequenceTool.tool).inputSchema);
  assert.equal((await versioned('tool:premiere_organize_project', '26.5')).registeredHere, false);
  assert.equal((await lookup('organize clips into bins by camera')).results[0].id, 'workflow:project-bin-organization');
  assert.equal((await lookup('export a frame')).results[0].id, 'workflow:sequence-frame-preview');
  assert.equal((await lookup('move a clip')).results[0].id, 'tool:premiere_move_clip');
  const manual = (await lookup('Warp Stabilizer')).results[0];
  assert.equal(manual.referenceType, 'manual');
  assert.equal(manual.execution.executable, false);
  const api = (await lookup('TickTime.timeToTimecode')).results[0];
  assert.equal(api.id, 'TickTime.timeToTimecode');
  assert.equal(api.execution.versionCompatible, false);
  const firstPage = await lookup('', { limit: 30 });
  const secondPage = await lookup('', { limit: 30, offset: firstPage.page.nextOffset });
  assert.equal(firstPage.page.total, Object.values(firstPage.counts).reduce((a, b) => a + b));
  assert.equal(new Set([...firstPage.results, ...secondPage.results].map(row => row.id)).size, 60);
  const resources = await client.listResources();
  assert.ok(resources.resources.some((r) => r.uri === 'premiere://api/index'));
  const resource = await client.readResource({
    uri:
      'premiere://api/member/' + encodeURIComponent('VideoClipTrackItem#createSetDisabledAction'),
  });
  assert.equal(JSON.parse(resource.contents[0].text).name, 'createSetDisabledAction');
  const missing = await client.callTool({
    name: 'premiere_api_describe',
    arguments: { id: 'arbitrary.eval' },
  });
  assert.equal(missing.isError, true);
});
