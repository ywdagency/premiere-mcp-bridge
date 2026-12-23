const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { UxpBridge } = require("../build/lib/runtime.cjs");
const { folderAdapter, hostFixture } = require("./helpers/bridge-fixture.cjs");

async function setup(t, connect = true) {
  const { FileBridge, prepareBridge } = await import("../mcp/file-bridge.mjs");
  const directory = await fs.mkdtemp(join(tmpdir(), "premiere-mcp-test-"));
  const prepared = await prepareBridge(directory);
  const reports = [];
  const uxp = new UxpBridge(hostFixture(), (...args) => reports.push(args));
  if (connect) await uxp.start(folderAdapter(directory));
  t.after(async () => { uxp.stop(); await fs.rm(directory, { recursive: true, force: true }); });
  return { ...prepared, FileBridge, uxp, reports, bridge: new FileBridge(directory, { timeoutMs: 10000, pollMs: 5 }) };
}

test("real filesystem transport round-trips concurrent reads through the actual UXP dispatcher", async (t) => {
  const { bridge, directory, reports } = await setup(t);
  const [project, sequence] = await Promise.all([bridge.call("get_project"), bridge.call("get_active_sequence")]);
  assert.equal(project.project.name, "Transport fixture");
  assert.equal("path" in project.project, false);
  assert.equal(sequence.activeSequence.audioTrackCount, 2);
  assert.equal(project.readOnly, true);
  assert.equal(reports.some(([, failed]) => failed), false);
  assert.deepEqual(await fs.readdir(directory), ["bridge.json"]);
});

test("missing/disconnected plugin times out explicitly and removes pending requests", async (t) => {
  const { FileBridge, directory, uxp } = await setup(t, false);
  const bridge = new FileBridge(directory, { timeoutMs: 60, pollMs: 5 });
  await assert.rejects(bridge.call("get_project"), { code: "BRIDGE_TIMEOUT" });
  await uxp.start(folderAdapter(directory));
  uxp.stop();
  await assert.rejects(bridge.call("get_active_sequence"), { code: "BRIDGE_TIMEOUT" });
  assert.deepEqual(await fs.readdir(directory), ["bridge.json"]);
});

test("picker folder entries connect even when direct blob-path lookup fails", async (t) => {
  const { directory, uxp, bridge } = await setup(t, false);
  const folder = folderAdapter(directory);
  folder.getEntry = async () => { throw new Error("Could not find an entry of 'blob:/blob-1/bridge.json'"); };
  await uxp.start(folder);
  assert.equal((await bridge.call("get_project")).project.name, "Transport fixture");
});

test("selecting a parent or empty folder explains the missing marker before touching Premiere", async (t) => {
  const { directory } = await setup(t, false);
  const host = hostFixture();
  host.getActiveProject = async () => { assert.fail("Wrong folder must not access Premiere"); };
  const uxp = new UxpBridge(host, () => {});
  const empty = join(directory, "wrong-folder");
  await fs.mkdir(empty);
  await assert.rejects(uxp.start(folderAdapter(empty)), (error) =>
    error.code === "INVALID_BRIDGE" && error.message.includes("no bridge.json") && error.message.includes("not its parent"));
});

test("plugin rejects unregistered/expired/mismatched files without reading the host", async (t) => {
  const { directory, marker, uxp } = await setup(t, false);
  uxp.stop();
  const host = hostFixture();
  host.getActiveProject = () => { assert.fail("Rejected requests must not access Premiere"); };
  const guarded = new UxpBridge(host, () => {});
  await guarded.start(folderAdapter(directory));
  t.after(() => guarded.stop());
  for (const patch of [{ command: "save_project" }, { expiresAt: Date.now() - 1 }, { id: randomUUID() }, { script: "app.save()" }]) {
    const id = randomUUID();
    const request = { version: 1, bridgeId: marker.bridgeId, id, command: "get_project", args: {}, expiresAt: Date.now() + 1000, ...patch };
    await fs.writeFile(join(directory, `request-${id}.json`), JSON.stringify(request));
    await guarded.pollOnce();
    const response = JSON.parse(await fs.readFile(join(directory, `response-${id}.json`), "utf8"));
    assert.equal(response.ok, false);
    await fs.unlink(join(directory, `response-${id}.json`));
  }
});

test("stop during a pending host read prevents publishing its result", async (t) => {
  const { directory, marker } = await setup(t, false);
  let release;
  let entered;
  const started = new Promise((r) => { entered = r; });
  const host = hostFixture();
  host.getActiveProject = async () => { entered(); await new Promise((r) => { release = r; }); return null; };
  const uxp = new UxpBridge(host, () => {});
  await uxp.start(folderAdapter(directory));
  const id = randomUUID();
  await fs.writeFile(join(directory, `request-${id}.json`), JSON.stringify({ version: 1, bridgeId: marker.bridgeId,
    id, command: "get_project", args: {}, expiresAt: Date.now() + 1000 }));
  const pump = uxp.pollOnce();
  await started;
  uxp.stop();
  host.getActiveProject = async () => null;
  release();
  await pump;
  assert.equal((await fs.readdir(directory)).some((name) => name.startsWith("response-")), false);
});

test("server refuses shared/symlink bridge folders and wrong protocol markers", async (t) => {
  const { directory } = await setup(t, false);
  const { prepareBridge } = await import("../mcp/file-bridge.mjs");
  if (process.platform !== 'win32') {
    const shared = join(directory, "shared");
    await fs.mkdir(shared, { mode: 0o755 });
    await assert.rejects(prepareBridge(shared), { code: "UNSAFE_BRIDGE_PATH" });
  }
  const linked = join(directory, "linked");
  await fs.symlink(directory, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(prepareBridge(linked), { code: "UNSAFE_BRIDGE_PATH" });
  await fs.writeFile(join(directory, "bridge.json"), JSON.stringify({ version: 1, name: "other-app", bridgeId: randomUUID() }));
  await assert.rejects(prepareBridge(directory), { code: "INVALID_BRIDGE" });
});

test('linked protocol marker is rejected before its JSON can be trusted', async t => {
  const {directory}=await setup(t,false);
  const {prepareBridge}=await import('../mcp/file-bridge.mjs');
  const marker=join(directory,'bridge.json'), target=join(directory,'linked-marker-target.json');
  await fs.rename(marker,target);
  try { await fs.symlink(target,marker); }
  catch(error) {
    if(process.platform==='win32' && error.code==='EPERM') {
      t.skip('Windows file-symlink privilege is unavailable'); return;
    }
    throw error;
  }
  await assert.rejects(prepareBridge(directory),{code:'UNSAFE_BRIDGE_PATH'});
});

test("server rejects forged response identity and cancellation cleans up IPC", async (t) => {
  const { bridge, directory, marker } = await setup(t, false);
  const running = bridge.call("get_project");
  let name;
  for (let attempt = 0; attempt < 100 && !name; attempt++) {
    name = (await fs.readdir(directory)).find((n) => /^request-.*\.json$/.test(n));
    if (!name) await delay(5);
  }
  assert.ok(name);
  const request = JSON.parse(await fs.readFile(join(directory, name), "utf8"));
  await fs.writeFile(join(directory, `response-${request.id}.json`), JSON.stringify({ version: 1, bridgeId: marker.bridgeId,
    id: randomUUID(), ok: true, result: {} }));
  await assert.rejects(running, { code: "INVALID_RESPONSE" });
  const controller = new AbortController();
  const cancelled = bridge.call("get_project", {}, controller.signal);
  await delay(20);
  controller.abort();
  await assert.rejects(cancelled, { code: "REQUEST_CANCELLED" });
  assert.deepEqual(await fs.readdir(directory), ["bridge.json"]);
});

test("stdio MCP handshake, discovery and tool contracts work end to end; annotations distinguish writes", async (t) => {
  const { directory } = await setup(t);
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
  const client = new Client({ name: "premiere-mcp-test", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [resolve(__dirname, "../mcp/server.mjs")],
    env: { ...process.env, PREMIERE_MCP_BRIDGE_DIR: directory, PREMIERE_MCP_TIMEOUT_MS: "10000" }
  });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  const { COMMAND_LIST } = require("../build/lib/command-catalog.cjs");
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...COMMAND_LIST.map((spec) => `premiere_${spec.command}`),'premiere_api_search','premiere_api_describe','premiere_api_coverage'].sort());
  assert.ok(tools.filter((tool) => tool.name.startsWith("premiere_get_")).every((tool) => tool.annotations.readOnlyHint && !tool.annotations.destructiveHint));
  assert.equal(tools.find((tool) => tool.name === "premiere_trim_clip").annotations.readOnlyHint, false);
  const result = await client.callTool({ name: "premiere_get_project", arguments: {} });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(result.structuredContent.project.name, "Transport fixture");
  const seq = await client.callTool({ name: "premiere_get_active_sequence", arguments: {} });
  assert.ok(!seq.isError, JSON.stringify(seq));
  assert.equal(seq.structuredContent.activeSequence.videoTrackCount, 1);
  const withPath = await client.callTool({ name: "premiere_get_project", arguments: { includePath: true } });
  assert.equal(withPath.structuredContent.project.path, "/test/private.prproj");
  const clips = await client.callTool({ name: "premiere_get_sequence_clips", arguments: { limit: 1 } });
  assert.ok(!clips.isError, JSON.stringify(clips));
  assert.equal(clips.structuredContent.clips[0].name, "Shot A");
  assert.equal(clips.structuredContent.clips[0].timelineStart.timecode, "00:00:00:00");
  assert.equal(clips.structuredContent.page.nextOffset, 1);
  const next = await client.callTool({ name: "premiere_get_sequence_clips", arguments: {
    offset: 1, limit: 1, sequenceId: clips.structuredContent.activeSequence.id
  } });
  assert.equal(next.structuredContent.clips[0].name, "Shot B");
  const badClipArgs = await client.callTool({ name: "premiere_get_sequence_clips", arguments: { trackIndex: 0 } });
  assert.equal(badClipArgs.isError, true);
  const rejected = await client.callTool({ name: "premiere_get_project", arguments: { script: "save()" } });
  assert.equal(rejected.isError, true);
  await assert.rejects(client.callTool({ name: "save_project", arguments: {} }));
});

async function bundledPanel(t, options = {}) {
  const { directory, bridge, FileBridge } = await setup(t, false);
  const vm = require("node:vm");
  const host = hostFixture();
  const project = await host.getActiveProject();
  project.getRootItem = async () => ({ getItems: async () => [] });
  const html = await fs.readFile(resolve(__dirname, '../index.html'), 'utf8');
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, {
    textContent: '', style: {}, attributes: {}, listeners: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name] ?? null; },
    addEventListener(name, listener) { const old = this.listeners[name]; this.listeners[name] = old ? event => { old(event); listener(event); } : listener; },
  }]));
  const document = { getElementById: (id) => elements.get(id) ?? null };
  const saved = options.saved ?? new Map();
  const localStorage = { getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value), removeItem: (key) => saved.delete(key) };
  let entrypoints;
  const dataDirectory = join(directory, 'PluginData');
  await fs.mkdir(dataDirectory);
  const dataFolder = folderAdapter(dataDirectory);
  // The open project lives in the fixture directory; the plugin opens it without a picker.
  project.path = join(directory, 'Fixture.prproj');
  const projectFolder = { ...folderAdapter(directory), name: 'Private fixture folder', nativePath: directory, isFolder: true };
  const storage = { getDataFolder: async () => dataFolder,
    getFolder: async () => assert.fail('The panel never opens a folder picker'),
    getEntryWithUrl: async (url) => {
      if (url !== 'file:' + directory) throw new Error('No such entry');
      return projectFolder;
    },
    ...options.storage };
  const readEntries = dataFolder.getEntries;
  dataFolder.getEntries = async () => [...await readEntries(), { ...folderAdapter(directory), name: 'mcp-bridge', isFolder: true, isFile: false }];
  vm.runInNewContext(options.bundle ?? await fs.readFile(resolve(__dirname, "../dist/main.js"), "utf8"), {
    document, localStorage, console, setTimeout, clearTimeout, AbortController,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    require(name) {
      if (name === "premierepro") return { Project: { getActiveProject: host.getActiveProject },
        Constants: { TrackItemType: { CLIP: 1 }, VideoDisplayFormatType: host.clipConstants.displayFormats } };
      if (name === "uxp") return { host, versions: { uxp: host.uxpVersion },
        shell: { openExternal: options.openExternal ?? (() => assert.fail('Browser opens only after a user click')) },
        entrypoints: { setup(value) {
          // Observed in Premiere 26.5: setup throws before registering commands
          // if plugin.destroy is supplied without plugin.create.
          assert.equal(typeof value.plugin.create, "function", "Premiere requires plugin.create");
          entrypoints = value;
          entrypoints.plugin.create();
        } },
        storage: { localFileSystem: storage }
      };
      assert.fail(`Unexpected runtime module ${name}`);
    }
  });
  t.after(() => entrypoints.plugin.destroy());
  entrypoints.panels.premiereAutoEditorPanel.create();
  return { bridge, FileBridge, directory, elements, entrypoints, storage, saved, projectFolder, project };
}

test('bundled version checks once and opens repository or release only on click/Enter', async t => {
  const { REPOSITORY_URL, UPDATES_URL, UPDATE_CACHE_KEY } = require('../build/lib/updates.cjs');
  const installed = require('../package.json').version;
  const parts = installed.split('.').map(Number);
  const newer = `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
  for (const state of ['neutral', 'update', 'critical']) {
    let checks = 0;
    const opened = [];
    const metadata = { schemaVersion: 1, latest: {
      version: state === 'neutral' ? installed : newer, minimumPremiereVersion: '25.6.0',
      releaseUrl: REPOSITORY_URL + '/releases/tag/v' + (state === 'neutral' ? installed : newer) },
      criticalBelow: state === 'critical' ? newer : null };
    const panel = await bundledPanel(t, { fetch: async (url, init) => {
      checks++; assert.equal(url, UPDATES_URL); assert.equal(init.method, 'GET');
      assert.equal(init.credentials, 'omit'); assert.equal('body' in init, false);
      return new Response(JSON.stringify(metadata));
    }, openExternal: async (url, context) => { opened.push({ url, context }); return ''; } });
    const capabilities = await panel.bridge.call('get_capabilities');
    const version = panel.elements.get('plugin-version');
    const destination = state === 'neutral' ? REPOSITORY_URL : metadata.latest.releaseUrl;
    assert.equal(version.attributes['data-update'], state);
    assert.equal(version.attributes.href, destination);
    assert.equal(version.textContent, 'v' + installed);
    assert.equal(capabilities.updateStatus.lastResult, 'success');
    assert.equal(capabilities.updateStatus.source, 'network');
    assert.equal(capabilities.updateStatus.requestsStarted, 1);
    assert.equal(capabilities.updateStatus.nextAttemptAtMs - capabilities.updateStatus.lastAttemptAtMs, 86400000);
    assert.equal(checks, 1); assert.equal(opened.length, 0);
    assert.ok(panel.saved.has(UPDATE_CACHE_KEY));
    let prevented = 0;
    version.listeners.click({ preventDefault() { prevented++; } });
    await new Promise(setImmediate);
    assert.equal(prevented, 1); assert.equal(opened.length, 1); assert.equal(opened[0].url, destination);
    assert.match(opened[0].context, /browser/);
    version.listeners.keydown({ key: 'Enter', preventDefault() { prevented++; } });
    await new Promise(setImmediate);
    assert.equal(prevented, 2); assert.equal(opened.length, 2);
    panel.entrypoints.panels.premiereAutoEditorPanel.show(); assert.equal(checks, 1);
    assert.equal(panel.elements.get('chat-bridge-status-label').textContent, 'Bridge connected');
    assert.equal(panel.elements.get('chat-bridge-status').attributes['data-state'], 'connected');
    const reloaded = await bundledPanel(t, { saved: panel.saved, fetch: async () => assert.fail('Cached check must survive reload') });
    const cached = await reloaded.bridge.call('get_capabilities');
    assert.equal(cached.updateStatus.source, 'cache');
    assert.equal(cached.updateStatus.requestsStarted, 0);
    assert.equal(cached.updateStatus.lastAttemptAtMs, capabilities.updateStatus.lastAttemptAtMs);
    assert.equal(reloaded.elements.get('plugin-version').attributes['data-update'], state);
  }
});

test('all panel controls expose hover, press, focus and bounded click feedback without acting on hover', async t => {
  const p = await bundledPanel(t);
  await p.bridge.call('get_capabilities');
  for (const [controlId, buttonId] of [['connection-control','toggle-connection'], ['reload-control','reload-bridge'], ['plugin-version','plugin-version']]) {
    const c = p.elements.get(controlId), b = p.elements.get(buttonId);
    c.listeners.mouseenter(); assert.equal(c.attributes['data-hover'], 'true');
    c.listeners.mousedown({ button: 2 }); assert.notEqual(c.attributes['data-pressed'], 'true');
    c.listeners.mousedown({ button: 0 }); assert.equal(c.attributes['data-pressed'], 'true');
    c.listeners.mouseleave(); assert.equal(c.attributes['data-hover'], 'false');
    assert.equal(c.attributes['data-pressed'], 'false');
    b.listeners.focus(); assert.equal(c.attributes['data-focus'], 'true');
    b.listeners.keydown({ key: ' ' }); assert.equal(c.attributes['data-pressed'], 'true');
    b.listeners.keyup(); assert.equal(c.attributes['data-pressed'], 'false');
    b.listeners.blur(); assert.equal(c.attributes['data-focus'], 'false');
  }
  assert.equal(p.elements.get('chat-bridge-status-label').textContent, 'Bridge connected');
  p.elements.get('toggle-connection').listeners.click();
  const c = p.elements.get('connection-control');
  assert.equal(c.attributes['data-clicked'], 'true');
  assert.equal(p.elements.get('chat-bridge-status-label').textContent, 'Bridge stopped');
  await delay(220); assert.equal(c.attributes['data-clicked'], 'false');
});

test('busy panel actions report progress and reject duplicate clicks', async t => {
  const p = await bundledPanel(t);
  await p.bridge.call('get_capabilities');
  let restore, calls = 0;
  const original = p.storage.getDataFolder;
  p.storage.getDataFolder = () => { calls++; return new Promise(resolve => { restore = resolve; }); };
  const reload = p.elements.get('reload-bridge'), status = p.elements.get('chat-bridge-status-label');
  reload.listeners.click();
  assert.equal(status.textContent, 'Reloading…'); assert.equal(reload.disabled, true);
  assert.equal(reload.attributes['aria-busy'], 'true');
  await delay(0);
  reload.listeners.click(); await delay(0); assert.equal(calls, 1);
  restore(await original()); await p.bridge.call('get_capabilities');
  assert.equal(status.textContent, 'Bridge connected'); assert.equal(reload.disabled, false);
  p.storage.getDataFolder = original;
});

test('version link reports browser-opening progress and failure, then permits an explicit retry', async t => {
  let finish, calls = 0;
  const p = await bundledPanel(t, { openExternal: () => { calls++; return new Promise(resolve => { finish = resolve; }); } });
  await p.bridge.call('get_capabilities');
  const version = p.elements.get('plugin-version'), click = () => version.listeners.click({ preventDefault() {} });
  click(); click();
  assert.equal(version.textContent, 'Opening…'); assert.equal(calls, 1);
  assert.equal(version.attributes['aria-busy'], 'true');
  finish('Browser launch rejected'); await delay(0);
  assert.equal(version.textContent, 'Try again');
  assert.equal(version.attributes['data-open'], 'error');
  click(); assert.equal(calls, 2); finish(''); await delay(0);
  assert.equal(version.textContent, 'v' + require('../package.json').version);
  assert.equal(version.attributes['aria-busy'], 'false');
  assert.equal(p.elements.get('chat-bridge-status-label').textContent, 'Bridge connected');
});

test('declining a browser launch leaves connection and update state unchanged', async t => {
  const panel = await bundledPanel(t, { openExternal: async () => 'User cancelled' });
  await panel.bridge.call('get_capabilities');
  const version = panel.elements.get('plugin-version');
  version.listeners.click({ preventDefault() {} }); await new Promise(setImmediate);
  assert.match(version.attributes.title, /Could not open GitHub/);
  assert.equal(version.attributes['data-update'], 'neutral');
  assert.equal(panel.elements.get('chat-bridge-status-label').textContent, 'Bridge connected');
  assert.equal(panel.elements.get('chat-bridge-status').attributes['data-state'], 'connected');
});

test('bundled plugin reports the open project folder without a picker or saved grant', async (t) => {
  const p = await bundledPanel(t, { saved: new Map([['premiere-mcp-media-folder', 'stale-token']]) });
  const summary = await p.bridge.call('get_file_access');
  assert.equal(summary.granted, true);
  assert.equal(summary.source, 'active-project');
  assert.equal('nativePath' in summary.folder, false);
  const detail = await p.bridge.call('get_file_access', { includePath: true });
  assert.equal(detail.folder.nativePath, p.directory);
  assert.equal((await p.bridge.call('get_capabilities')).fileRoot, 'active-project');
  assert.equal(p.saved.has('premiere-mcp-media-folder'), false, 'The retired picker token is removed');
  p.project.path = '';
  const unsaved = await p.bridge.call('get_file_access', { includePath: true });
  assert.equal(unsaved.granted, false);
  assert.match(unsaved.reason, /saved Premiere project/);
  assert.equal('folder' in unsaved, false);
});

test('Stop blocks transport and Launch resumes with the same project folder', async (t) => {
  const { bridge, FileBridge, directory, elements, entrypoints, saved } = await bundledPanel(t);
  assert.equal((await bridge.call('get_capabilities')).writesEnabled, true);
  for (const id of ['bridge-menu', 'bridge-settings', 'chat-bridge-status', 'project-chat', 'chat-input',
    'toggle-connection', 'reload-bridge', 'chat-bridge-status-label', 'plugin-version'])
    assert.ok(elements.has(id), id);
  const manifest = JSON.parse(await fs.readFile(resolve(__dirname, '../manifest.json'), 'utf8'));
  assert.equal(manifest.entrypoints.filter(entry => entry.type === 'panel').length, 1);
  assert.equal(elements.get('toggle-connection').textContent, 'Stop');
  assert.equal(elements.get('chat-bridge-status-label').textContent, 'Bridge connected');
  assert.equal(elements.get('plugin-version').textContent, 'v' + JSON.parse(await fs.readFile(resolve(__dirname, '../manifest.json'), 'utf8')).version);
  assert.equal(elements.get('chat-bridge-status').attributes['data-state'], 'connected');
  elements.get('toggle-connection').listeners.click();
  assert.equal(elements.get('toggle-connection').textContent, 'Launch');
  assert.equal(elements.get('chat-bridge-status-label').textContent, 'Bridge stopped');
  await assert.rejects(new FileBridge(directory, { timeoutMs: 60, pollMs: 5 }).call('get_project'), { code: 'BRIDGE_TIMEOUT' });
  elements.get('toggle-connection').listeners.click();
  const capabilities = await bridge.call('get_capabilities');
  assert.equal(capabilities.writesEnabled, true);
  assert.equal((await bridge.call('get_file_access')).granted, true);
  assert.equal(saved.has('premiere-mcp-media-folder'), false);
});

function readableEntries(folder, root) {
  const list = folder.getEntries;
  folder.getEntries = async () => Promise.all((await list()).map(async entry => ({ ...entry,
    nativePath: join(root, entry.name),
    getMetadata: async () => ({ size: (await fs.stat(join(root, entry.name))).size }),
  })));
  return folder;
}

test('a file request reads the project folder through the broker and follows a project switch', async (t) => {
  const p = await bundledPanel(t);
  await fs.writeFile(join(p.directory, 'note.txt'), 'First project text');
  readableEntries(p.projectFolder, p.directory);
  assert.equal((await p.bridge.call('api_load_text', { path: 'note.txt' })).characters, 'First project text'.length);
  // A .prproj inside project-files works one level up, next to the footage.
  const second = join(p.directory, 'second video & more');
  await fs.mkdir(join(second, 'project-files'), { recursive: true });
  await fs.writeFile(join(second, 'note.txt'), 'Second');
  const folder = readableEntries({ ...folderAdapter(second), name: 'second video & more', nativePath: second, isFolder: true }, second);
  p.storage.getEntryWithUrl = async url => {
    if (decodeURIComponent(url) !== 'file:' + second) throw new Error('No such entry');
    return folder;
  };
  p.project.path = join(second, 'project-files', 'Video.prproj');
  assert.equal((await p.bridge.call('api_load_text', { path: 'note.txt' })).characters, 'Second'.length);
  assert.equal((await p.bridge.call('get_file_access', { includePath: true })).folder.nativePath, second);
  await assert.rejects(p.bridge.call('api_load_text', { path: '../note.txt' }), { code: 'INVALID_API_ARGUMENT' });
});

test('unsaved and shared-location projects get no file root while editing stays available', async (t) => {
  const p = await bundledPanel(t);
  await p.bridge.call('get_capabilities');
  for (const path of ['../private.txt', '/private.txt', 'folder/../private.txt'])
    await assert.rejects(p.bridge.call('api_load_text', { path }), { code: 'INVALID_API_ARGUMENT' });
  for (const path of ['', '/Users/editor/Movies/Loose.prproj']) {
    p.project.path = path;
    await assert.rejects(p.bridge.call('api_load_text', { path: 'note.txt' }), { code: 'PROJECT_FOLDER_UNAVAILABLE' });
  }
  assert.equal(p.elements.get('chat-bridge-status').attributes['data-state'], 'connected');
  assert.equal((await p.bridge.call('get_capabilities')).writesEnabled, true);
});

test('a project-folder preflight failure is a completed receipt and is never retried under the same write ID', async (t) => {
  const p = await bundledPanel(t);
  await p.bridge.call('get_capabilities');
  await assert.rejects(p.bridge.call('import_media', {
    projectId: 'stale-project', operationId: randomUUID(), paths: ['clip.mov'],
  }), { code: 'ACTIVE_CONTEXT_CHANGED' });
  const args = { projectId: 'project-fixture', operationId: randomUUID(), paths: ['clip.mov'] };
  const saved = p.project.path;
  p.project.path = '';
  await assert.rejects(p.bridge.call('import_media', args), { code: 'PROJECT_FOLDER_UNAVAILABLE' });
  p.project.path = saved;
  await assert.rejects(p.bridge.call('import_media', args), { code: 'PROJECT_FOLDER_UNAVAILABLE' });
  const receipt = JSON.parse(await fs.readFile(join(p.directory, `operation-${args.operationId}.json`), 'utf8'));
  assert.equal(receipt.state, 'completed');
  assert.equal(receipt.outcome.error.code, 'PROJECT_FOLDER_UNAVAILABLE');
  await assert.rejects(p.bridge.call('import_media', { ...args, operationId: randomUUID() }), { code: 'FILE_NOT_FOUND' });
});

test('one request never takes files from two project folders', async (t) => {
  const p = await bundledPanel(t);
  await p.bridge.call('get_capabilities');
  const other = join(p.directory, 'other');
  await fs.mkdir(other);
  for (const root of [p.directory, other]) {
    await fs.writeFile(join(root, 'a.mov'), 'a');
    await fs.writeFile(join(root, 'b.mov'), 'b');
  }
  const open = p.storage.getEntryWithUrl;
  p.storage.getEntryWithUrl = async url => url === 'file:' + other
    ? readableEntries({ ...folderAdapter(other), name: 'other', nativePath: other, isFolder: true }, other) : open(url);
  readableEntries(p.projectFolder, p.directory);
  const paths = [join(p.directory, 'Fixture.prproj'), join(other, 'Other.prproj')];
  let reads = 0;
  Object.defineProperty(p.project, 'path', { get: () => paths[Math.min(reads++, 1)] });
  await assert.rejects(p.bridge.call('import_media', {
    projectId: 'project-fixture', operationId: randomUUID(), paths: ['a.mov', 'b.mov'],
  }), { code: 'ACTIVE_CONTEXT_CHANGED' });
});

test('Reload restores transport after storage failure and enables editing only when connected', async (t) => {
  const { bridge, elements, entrypoints, storage } = await bundledPanel(t);
  await bridge.call('get_capabilities');
  const getDataFolder = storage.getDataFolder;
  let finish;
  storage.getDataFolder = () => new Promise(resolve => { finish = resolve; });
  const reloading = entrypoints.commands.reloadBridge();
  await delay(0);
  assert.equal(elements.get('chat-bridge-status-label').textContent, 'Reloading…');
  assert.equal(elements.get('chat-bridge-status').attributes['data-state'], 'pending');
  assert.equal(elements.get('reload-bridge').disabled, true);
  const data = await getDataFolder();
  finish({ ...data, getEntries: async () => [] });
  await reloading;
  assert.equal(elements.get('chat-bridge-status-label').textContent, 'Waiting for agent');
  assert.equal(elements.get('reload-bridge').disabled, false);
  storage.getDataFolder = async () => { throw new Error('Private storage diagnostics'); };
  await entrypoints.commands.reloadBridge();
  assert.equal(elements.get('chat-bridge-status-label').textContent, 'Connection unavailable. Press Reload.');
  assert.equal(elements.get('chat-bridge-status').attributes['data-state'], 'offline');
  storage.getDataFolder = getDataFolder;
  await entrypoints.commands.reloadBridge();
  assert.equal(elements.get('chat-bridge-status').attributes['data-state'], 'connected');
  assert.equal(elements.get('chat-bridge-status-label').textContent, 'Bridge connected');
  assert.equal((await bridge.call('get_capabilities')).writesEnabled, true);
  entrypoints.commands.disconnectReadOnlyMcp();
  await entrypoints.commands.reloadBridge();
  assert.equal((await bridge.call('get_capabilities')).writesEnabled, true);
});

test('Reload preserves typed handles and file access when the external MCP server is restarted', async (t) => {
  const { bridge, directory, entrypoints } = await bundledPanel(t);
  await bridge.call('get_capabilities');
  const { Client } = await import('@modelcontextprotocol/client');
  const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
  async function startClient() {
    const client = new Client({ name: 'panel-recovery', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [resolve(__dirname, '../mcp/server.mjs')],
      env: { ...process.env, PREMIERE_MCP_BRIDGE_DIR: directory, PREMIERE_MCP_TIMEOUT_MS: '10000' } }));
    t.after(() => client.close());
    return client;
  }
  const first = await startClient();
  const context = (await first.callTool({ name: 'premiere_api_context', arguments: {} })).structuredContent;
  await first.close();
  await entrypoints.commands.reloadBridge();
  const restarted = await startClient();
  const caps = await restarted.callTool({ name: 'premiere_get_capabilities', arguments: {} });
  assert.equal(caps.structuredContent.fileRoot, 'active-project');
  assert.equal(caps.structuredContent.writesEnabled, true);
  const result = await restarted.callTool({ name: 'premiere_api_read', arguments: {
    memberId: 'Project@name', target: context.project.$ref, parameters: {} } });
  assert.equal(!!result.isError, false, 'A pre-reload native handle remains valid');
});

test('a late storage failure cannot show an error after Stop', async (t) => {
  const { bridge, elements, entrypoints, storage } = await bundledPanel(t);
  await bridge.call('get_capabilities');
  let fail;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  storage.getDataFolder = () => new Promise((resolve, reject) => { fail = reject; entered(); });
  const connecting = entrypoints.commands.reloadBridge();
  await started;
  entrypoints.commands.disconnectReadOnlyMcp();
  fail(new Error('Private storage diagnostics'));
  await connecting;
  assert.equal(elements.get('toggle-connection').textContent, 'Launch');
  assert.equal(elements.get('chat-bridge-status').attributes['data-state'], 'offline');
  assert.equal(elements.get('chat-bridge-status-label').textContent, 'Bridge stopped');
});

test('read-only client configuration hides every mutation tool at MCP discovery', async (t) => {
  const { directory } = await setup(t);
  const { Client } = await import('@modelcontextprotocol/client');
  const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
  const client = new Client({ name: 'readonly-contract-test', version: '0.2.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve(__dirname, '../mcp/server.mjs')],
    env: { ...process.env, PREMIERE_MCP_BRIDGE_DIR: directory, PREMIERE_MCP_READ_ONLY: '1' } }));
  const { tools } = await client.listTools();
  assert.equal(tools.length, require('../build/lib/command-catalog.cjs').COMMAND_LIST.filter(t=>t.readOnly).length+3);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
  await assert.rejects(client.callTool({ name: 'premiere_create_sequence', arguments: {} }));
});
