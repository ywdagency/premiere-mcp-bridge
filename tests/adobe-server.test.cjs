const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const { join } = require('node:path');

const MANIFEST = { contract: 'adobe-local-mcp-adapter', contractVersion: 1, id: 'after-effects', toolPrefix: 'ae_',
  resourceScheme: 'after-effects', serverName: 'fake', serverVersion: '1' };

// A stand-in for the separate After Effects bridge.
async function fakeAdapter({ manifest = {}, tools = ['ae_status', 'ae_write'], calls = [] } = {}) {
  const { Server } = await import('@modelcontextprotocol/server');
  return { calls, manifest: { ...MANIFEST, ...manifest }, createServer() {
    const server = new Server({ name: 'fake', version: '1' }, { capabilities: { tools: {}, resources: {} }, instructions: 'AE rules' });
    server.setRequestHandler('tools/list', (request) => (request.params?.cursor
      ? { tools: tools.slice(1).map((name) => ({ name, inputSchema: { type: 'object' } })) }
      : { tools: [{ name: tools[0], inputSchema: { type: 'object' } }], nextCursor: 'next' }));
    server.setRequestHandler('tools/call', async (request, ctx) => {
      const { name, arguments: args } = request.params;
      calls.push({ name, args });
      if (args.wait) await new Promise((done) => ctx.mcpReq.signal.addEventListener('abort', () => { calls.push({ aborted: true }); done(); }));
      return { content: [{ type: 'text', text: '{"error":{"code":"HOST_OFFLINE"}}' }], isError: name === 'ae_write' };
    });
    server.setRequestHandler('resources/list', () => ({ resources: [{ uri: 'after-effects://api/index', name: 'index' }] }));
    server.setRequestHandler('resources/templates/list', () => ({ resourceTemplates: [{ uriTemplate: 'after-effects://api/member/{id}', name: 'member' }] }));
    server.setRequestHandler('resources/read', (request) => ({ contents: [{ uri: request.params.uri, text: 'ae' }] }));
    return server;
  } };
}
async function connect(t, server) {
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'test', version: '1' }), [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);
  await client.connect(near);
  t.after(() => client.close());
  return client;
}

test('the combined server lists both applications and sends every call to its owner', async (t) => {
  const { createCombinedServer } = await import('../mcp/adobe-server.mjs');
  const { createAdapter } = await import('../mcp/adapter.mjs');
  const seen = [], ae = await fakeAdapter();
  const premiere = createAdapter({ bridge: { async call(command, args) { seen.push([command, args]); return { project: { id: 'p' } }; } } });
  const client = await connect(t, await createCombinedServer([premiere, ae]));
  const { tools } = await client.listTools(), names = tools.map((tool) => tool.name);
  assert.ok(names.includes('premiere_get_project') && names.includes('ae_status') && names.includes('ae_write'));
  assert.equal(new Set(names).size, names.length);
  assert.match(client.getInstructions(), /never pass them to the other[\s\S]*\[premiere: [\s\S]*\[after-effects: tools ae_\*\] AE rules/);
  const project = await client.callTool({ name: 'premiere_get_project', arguments: {} });
  assert.deepEqual(project.structuredContent, { project: { id: 'p' } });
  // A closed After Effects stays an After Effects error; Premiere is not affected.
  const failed = await client.callTool({ name: 'ae_write', arguments: { operationId: 'x' } });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /HOST_OFFLINE/);
  assert.deepEqual([seen, ae.calls], [[['get_project', {}]], [{ name: 'ae_write', args: { operationId: 'x' } }]]);
  const unknown = await client.callTool({ name: 'ae_eval', arguments: {} });
  assert.equal(unknown.isError, true);
  assert.equal(ae.calls.length, 1);
  assert.equal((await client.readResource({ uri: 'after-effects://api/member/x' })).contents[0].text, 'ae');
  assert.equal(JSON.parse((await client.readResource({ uri: 'premiere://api/index' })).contents[0].text).types, 73);
  await assert.rejects(client.readResource({ uri: 'file:///etc/hosts' }));
});

test('cancelling a call reaches the application that owns it', async (t) => {
  const { createCombinedServer } = await import('../mcp/adobe-server.mjs');
  const ae = await fakeAdapter(), client = await connect(t, await createCombinedServer([ae]));
  const controller = new AbortController();
  const pending = client.callTool({ name: 'ae_status', arguments: { wait: true } }, { signal: controller.signal });
  while (!ae.calls.length) await new Promise((done) => setTimeout(done, 5));
  controller.abort();
  await assert.rejects(pending);
  for (let i = 0; i < 100 && ae.calls.length < 2; i++) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(ae.calls[1], { aborted: true });
});

test('conflicting or foreign adapters are rejected before serving', async () => {
  const { createCombinedServer } = await import('../mcp/adobe-server.mjs');
  const cases = [[[{}, {}], /use the id/], [[{}, { manifest: { id: 'other' } }], /Two bridges advertise ae_status/],
    [[{ tools: ['ae_status', 'premiere_x'] }], /outside ae_/], [[{ manifest: { contractVersion: 2 } }], /version 1/],
    [[{ manifest: { resourceScheme: 'other' } }], /foreign resource/]];
  for (const [options, message] of cases)
    await assert.rejects(createCombinedServer(await Promise.all(options.map(fakeAdapter))), message);
});

test('a missing After Effects bridge leaves Premiere working and read-only mode applies', async (t) => {
  const { createAdobeServer } = await import('../mcp/adobe-server.mjs');
  t.mock.method(console, 'error', () => {});
  for (const [env, note] of [[{}, /not configured/], [{ AFTER_EFFECTS_MCP_DIR: join(os.tmpdir(), 'no-such-bridge') }, /could not be loaded/],
    [{ AFTER_EFFECTS_MCP_DIR: 'relative' }, /could not be loaded/]]) {
    const client = await connect(t, await createAdobeServer({ PREMIERE_MCP_READ_ONLY: '1', ...env }));
    const { tools } = await client.listTools();
    assert.ok(tools.length > 0 && tools.every((tool) => tool.name.startsWith('premiere_') && tool.annotations.readOnlyHint));
    assert.match(client.getInstructions(), note);
    assert.doesNotMatch(client.getInstructions(), /no-such-bridge/);
  }
});

test('long reference unions are shortened in the listing only', async () => {
  const { compactSchema } = await import('../mcp/adobe-server.mjs');
  const member = (i) => ({ type: 'object', required: ['memberId', 'mode'], properties: { memberId: { type: 'string', const: `M${i}` },
    mode: { type: 'string', const: i % 2 ? 'get' : 'set' }, parameters: { type: 'object', properties: { [`p${i}`]: { type: 'number' } } } } });
  const call = compactSchema({ type: 'object', properties: { call: { oneOf: Array.from({ length: 9 }, (_, i) => member(i)) } } }).properties.call;
  assert.deepEqual([call.required, call.properties], [['memberId', 'mode'],
    { memberId: { type: 'string' }, mode: { type: 'string', enum: ['set', 'get'] }, parameters: { type: 'object' } }]);
  assert.match(call.description, /ae_api_describe/);
  const small = { type: 'object', properties: { call: { oneOf: [member(0), member(1)] } } };
  assert.deepEqual(compactSchema(small), small);
});

test('setup writes the combined server only for a real After Effects bridge folder', async (t) => {
  const { clientConfig, setup } = await import('../scripts/setup.mjs');
  const config = JSON.parse(clientConfig('claude', { nodePath: '/node', serverPath: '/clone/mcp/adobe-server.mjs', afterEffects: '/ae' }));
  assert.deepEqual(config.mcpServers.premiere, { command: '/node', args: ['/clone/mcp/adobe-server.mjs'], env: { AFTER_EFFECTS_MCP_DIR: '/ae' } });
  const dir = await fs.mkdtemp(join(os.tmpdir(), 'ae-setup-'));
  t.after(() => fs.rm(dir, { recursive: true }));
  await assert.rejects(setup(['--client', 'json', '--after-effects', dir]));
  await assert.rejects(setup(['--client', 'json', '--after-effects', '']), /absolute path/);
});
