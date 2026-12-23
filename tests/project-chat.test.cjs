const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { AutoConnection, UxpBridge } = require('../build/lib/runtime.cjs');
const { CHAT_VIEW, CHAT_VIEW_LIMIT, composerHeight, conversationText, isChatSendShortcut, parseChatRequest, retryableMessage, sameChatScope } = require('../build/lib/project-chat.cjs');
const { folderAdapter, hostFixture } = require('./helpers/bridge-fixture.cjs');

async function until(check) {
  for (let i = 0; i < 75; i++) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  assert.fail('Project chat condition did not arrive.');
}

test('chat send shortcuts respect the preference and leave multiline and IME composition alone', () => {
  const enter = { key: 'Enter' };
  assert.equal(isChatSendShortcut(enter, true), true);
  assert.equal(isChatSendShortcut(enter, false), false);
  for (const mode of [false, true]) {
    assert.equal(isChatSendShortcut({ ...enter, metaKey: true }, mode), true);
    assert.equal(isChatSendShortcut({ ...enter, ctrlKey: true }, mode), true);
    for (const provided of [{ shiftKey: true }, { altKey: true }, { isComposing: true },
      { keyCode: 229 }, { defaultPrevented: true }, { key: 'Tab' }]) {
      assert.equal(isChatSendShortcut({ ...enter, metaKey: true, ...provided }, mode), false);
    }
  }
});

test('chat validation binds requests to a project path, bridge and plugin session', () => {
  const now = Date.now(), id = randomUUID(), bridge = randomUUID();
  const scope = { id: 'guid', path: '/original/proj.prproj' };
  const request = { version: 1, bridgeId: bridge, session: 'session', id, scope,
    action: 'send', text: 'Read the timeline', expiresAt: now + 10000 };
  assert.ok(parseChatRequest(request, id, bridge, 'session', now));
  assert.equal(parseChatRequest(request, id, bridge, 'other', now), null);
  assert.equal(parseChatRequest({ ...request, expiresAt: now - 1 }, id, bridge, 'session', now), null);
  const settings = { ...request, action: 'choose-agent', agent: 'claude', text: undefined, scope: undefined };
  assert.ok(parseChatRequest(settings, id, bridge, 'session', now));
  assert.equal(parseChatRequest({ ...settings, agent: 'other' }, id, bridge, 'session', now), null);
  assert.equal(parseChatRequest({ ...settings, scope }, id, bridge, 'session', now), null);
  const retry = { ...request, action: 'retry', text: undefined, chatId: randomUUID(), retryOf: randomUUID() };
  assert.ok(parseChatRequest(retry, id, bridge, 'session', now));
  assert.equal(parseChatRequest({ ...retry, retryOf: id }, id, bridge, 'session', now), null);
  assert.equal(parseChatRequest({ ...retry, text: 'Different text' }, id, bridge, 'session', now), null);
  assert.equal(parseChatRequest({ ...request, retryOf: retry.retryOf }, id, bridge, 'session', now), null);
  assert.equal(sameChatScope(scope, { ...scope, path: '/copy/proj.prproj' }), false);
});

test('filesystem chat IPC restores the selected conversation and isolates same-GUID copies', { timeout: 25000 }, async t => {
  const { runChatService } = await import('../mcp/chat-service.mjs');
  const { atomicWrite } = await import('../mcp/file-bridge.mjs');
  const root = await mkdtemp(join(tmpdir(), 'premiere-project-chat-'));
  const location = join(root, 'mcp-bridge'), stateDir = join(root, 'state');
  const host = hostFixture();
  const project = await host.getActiveProject();
  const originalPath = project.path, copyPath = '/copy/private.prproj';
  const bridge = new UxpBridge(host, () => {});
  const dispatch = bridge.execute.bind(bridge);
  let enteredSnapshot, releaseSnapshot, holdingSnapshot = false;
  const snapshotEntered = new Promise(resolve => { enteredSnapshot = resolve; });
  const holdSnapshot = new Promise(resolve => { releaseSnapshot = resolve; });
  bridge.execute = async (request, folder) => {
    if (request.command === 'get_sequence_clips' && !holdingSnapshot) {
      holdingSnapshot = true;
      enteredSnapshot();
      await holdSnapshot;
    }
    return dispatch(request, folder);
  };
  const parent = folderAdapter(root);
  const entries = parent.getEntries;
  parent.getEntries = async () => [
    ...(await entries()).filter(item => item.name !== 'mcp-bridge'),
    Object.assign(folderAdapter(location), { name: 'mcp-bridge', isFolder: true }),
  ];
  const auto = new AutoConnection(async () => parent, bridge, host, () => {});
  const getActiveProject = host.getActiveProject.bind(host);
  let enteredHealthRead, releaseHealthRead, finishReply;
  const healthReadEntered = new Promise(resolve => { enteredHealthRead = resolve; });
  const holdHealthRead = new Promise(resolve => { releaseHealthRead = resolve; });
  const finishFirstReply = new Promise(resolve => { finishReply = resolve; });
  const provider = {
    runs: [],
    async start() {},
    async run(args) {
      args.input = await args.prepareInput();
      this.runs.push(args);
      await args.onThread('synthetic-thread');
      args.onDispatch();
      host.getActiveProject = async () => {
        enteredHealthRead();
        await holdHealthRead;
        return getActiveProject();
      };
      await healthReadEntered;
      args.onText('Timeline', false);
      await finishFirstReply;
      args.onText(' confirmed.', false);
      return 'complete';
    },
    close() {},
  };
  const claude = {
    connected: true, runs: 0, checks: 0, logins: 0,
    async start() { this.checks++; if (!this.connected) throw new Error('AGENT_SIGN_IN'); },
    async connect() { this.logins++; this.connected = true; return true; },
    async run({ onThread, onText, threadId }) {
      assert.equal(threadId, undefined, 'Never resume a Codex conversation in Claude.');
      this.runs++;
      await onThread('synthetic-claude');
      onText('Claude reply');
      return 'complete';
    },
    close() {},
  };
  let controller = new AbortController();
  let service = runChatService({ stateDir, codex: provider, claude, signal: controller.signal, location });
  service.catch(() => {});
  t.after(async () => {
    releaseSnapshot();
    releaseHealthRead();
    finishReply();
    controller.abort();
    await service;
    auto.stop();
    await rm(root, { recursive: true, force: true });
  });
  await auto.start();
  const read = () => readFile(join(location, CHAT_VIEW), 'utf8').then(JSON.parse).catch(() => null);
  const waitFor = predicate => until(async () => {
    const view = await read();
    return view && predicate(view) && view;
  });
  async function send(view, action, options = {}) {
    const id = randomUUID();
    await atomicWrite(join(location, 'project-chat-request-' + id + '.json'), {
      version: 1, id, bridgeId: view.bridgeId, session: view.session,
      scope: view.scope, action, expiresAt: Date.now() + 25000, ...options,
    });
    return waitFor(x => x.receipt?.id === id);
  }

  const original = await waitFor(x => x.online && x.scope.path === originalPath);
  assert.equal(original.preferences.claudeEnabled, false);
  assert.equal(original.preferences.status.claude, 'sign-in');
  assert.equal(claude.checks, 0, 'Existing CLI authentication must not be probed before Connect.');
  const unconnected = await send(original, 'choose-agent', { agent: 'claude', scope: undefined });
  assert.equal(unconnected.receipt.error, 'Connect the agent first.');
  assert.equal(unconnected.preferences.agent, 'codex');
  let idleReadStarted, releaseIdleRead;
  const idleReadEntered = new Promise(resolve => { idleReadStarted = resolve; });
  const holdIdleRead = new Promise(resolve => { releaseIdleRead = resolve; });
  host.getActiveProject = async () => {
    idleReadStarted();
    await holdIdleRead;
    return getActiveProject();
  };
  let accepted;
  try {
    await idleReadEntered;
    accepted = await Promise.race([
      send(original, 'send', { text: 'What is on the timeline?' }),
      delay(900).then(() => assert.fail('Send waited for the stalled Premiere project read.')),
    ]);
    const saved = JSON.parse(await readFile(join(stateDir, 'history.json'), 'utf8'));
    assert.equal(Object.values(saved.projects)[0].chats[0].messages[0].requestId, accepted.receipt.id);
    assert.equal(provider.runs.length, 0, 'The prompt is durable while context is still unavailable.');
  } finally {
    host.getActiveProject = getActiveProject;
    releaseIdleRead();
  }
  assert.ok(['preparing-reply', 'reading-project'].includes(accepted.replyPhase));
  await snapshotEntered;
  await delay(1500);
  const requests = (await readdir(location)).filter(name => /^request-[0-9a-f-]+\.json$/.test(name));
  const commands = await Promise.all(requests.map(async name =>
    JSON.parse(await readFile(join(location, name), 'utf8')).command));
  assert.ok(!commands.includes('get_project'), 'A held snapshot must not compete with a periodic project read.');
  releaseSnapshot();
  const preparing = await waitFor(x => x.replyPhase === 'preparing-reply');
  assert.equal(preparing.messages[1].text, '');
  await healthReadEntered;
  const promptView = await Promise.race([
    waitFor(x => x.messages[1]?.text === 'Timeline'),
    delay(2000).then(() => assert.fail('First text waited for the stalled Premiere health read.')),
  ]);
  assert.equal(promptView.messages[1].status, 'running');
  assert.equal(promptView.busy, true);
  assert.equal(promptView.replyPhase, 'streaming');
  finishReply();
  const first = await waitFor(x => x.messages[1]?.status === 'complete');
  assert.equal(first.replyPhase, undefined);
  const durable = JSON.parse(await readFile(join(stateDir, 'history.json'), 'utf8'));
  assert.equal(Object.values(durable.projects)[0].chats[0].messages[1].text, 'Timeline confirmed.');
  const timing = Object.values(durable.projects)[0].chats[0].messages[1].timings;
  assert.ok(timing.contextMs >= 1000);
  assert.ok(timing.firstTextAfterDispatchMs >= 0);
  assert.ok(timing.firstTextAfterAcceptanceMs >= timing.contextMs + timing.firstTextAfterDispatchMs - 1);
  host.getActiveProject = getActiveProject;
  releaseHealthRead();
  assert.equal(first.messages[0].requestId, accepted.receipt.id);
  assert.equal(first.messages[1].text, 'Timeline confirmed.');
  assert.equal(first.messages[1].contextClips, 3);
  assert.match(provider.runs[0].input, /Shot A/);
  assert.doesNotMatch(provider.runs[0].input, /private\.prproj/);
  const other = await send(first, 'new');
  assert.equal(other.conversations.length, 2);
  assert.deepEqual(other.messages, []);
  const selected = await send(other, 'select', { chatId: first.selected });
  assert.equal(selected.messages[0].text, 'What is on the timeline?');

  assert.equal(claude.checks, 0);
  await send(selected, 'connect-agent', { agent: 'claude', scope: undefined });
  const connected = await waitFor(x => x.preferences.status.claude === 'connected');
  assert.equal(connected.preferences.claudeEnabled, true);
  assert.equal(connected.preferences.agent, 'codex');
  assert.equal(connected.agent, 'codex');
  assert.equal(connected.selected, first.selected);
  assert.equal(connected.conversations.length, selected.conversations.length);
  assert.equal(claude.checks, 1);
  assert.equal(claude.logins, 0, 'Explicit Connect can reuse an existing authenticated local CLI.');
  await send(connected, 'choose-agent', { agent: 'claude', scope: undefined });
  const alternate = await waitFor(x => x.preferences.agent === 'claude' && x.agent === 'claude');
  assert.equal(alternate.preferences.status.claude, 'connected');
  assert.deepEqual(alternate.messages, []);
  await send(alternate, 'send', { text: 'Read with Claude.' });
  const claudeReply = await waitFor(x => x.messages[1]?.status === 'complete');
  assert.equal(claudeReply.messages[1].text, 'Claude reply');
  assert.equal(claude.runs, 1);
  const prior = await send(claudeReply, 'select', { chatId: first.selected });
  assert.equal(prior.agent, 'codex');
  assert.equal(prior.messages[1].text, 'Timeline confirmed.');

  controller.abort();
  await service;
  project.path = copyPath;
  controller = new AbortController();
  service = runChatService({ stateDir, codex: provider, claude, signal: controller.signal, location });
  service.catch(() => {});
  const copy = await waitFor(x => x.scope.path === copyPath);
  assert.equal(copy.scope.id, first.scope.id);
  assert.deepEqual(copy.conversations, []);
  project.path = originalPath;
  const restored = await waitFor(x => x.scope.path === originalPath && x.selected === first.selected);
  assert.equal(restored.preferences.claudeEnabled, true, 'Explicit opt-in survives restart.');
  assert.equal(restored.agent, 'codex');
  assert.equal(restored.messages[1].text, 'Timeline confirmed.');
  assert.equal(restored.messages[0].requestId, accepted.receipt.id);
  assert.equal(provider.runs.length, 1, 'Restart and project switch must not replay the prompt.');
  const { CODEX_THREAD_BUSY } = await import('../mcp/chat-codex.mjs');
  let blocking = true;
  let endAttempt;
  const expire = new Promise(resolve => { endAttempt = resolve; });
  t.after(() => endAttempt());
  provider.run = async args => {
    provider.runs.push(args);
    assert.equal(args.threadId, 'synthetic-thread');
    if (blocking) {
      args.onSessionBusy();
      await expire;
      throw Object.assign(new Error('Occupied'), { code: CODEX_THREAD_BUSY });
    }
    args.input = await args.prepareInput();
    args.onText('Recovered the saved message.');
    return 'complete';
  };
  const conflict = await send(restored, 'send', { chatId: restored.selected, text: 'Keep this message.' });
  await waitFor(x => x.replyPhase === 'waiting-for-codex');
  endAttempt();
  const expired = await waitFor(x => x.messages.at(-1)?.diagnostic === 'codex-thread-busy');
  assert.equal(retryableMessage(expired.messages)?.requestId, conflict.receipt.id);
  assert.equal(expired.busy, false);
  assert.equal(expired.messages.at(-1).contextFailure, undefined);
  assert.equal(expired.messages.at(-1).contextClips, undefined);
  blocking = false;
  const wrong = await send(expired, 'retry', { chatId: restored.selected, retryOf: randomUUID() });
  assert.match(wrong.receipt.error, /no longer available/);
  await send(wrong, 'retry', { chatId: restored.selected, retryOf: conflict.receipt.id });
  const recovered = await waitFor(x => x.messages.at(-1)?.text === 'Recovered the saved message.' && !x.busy);
  assert.equal(recovered.messages.length, expired.messages.length);
  assert.equal(recovered.messages.filter(m => m.requestId === conflict.receipt.id).length, 1);
  assert.equal(retryableMessage(recovered.messages), undefined);
  assert.match(provider.runs.at(-1).input, /^Keep this message\./);

  let switchingReadStarted, releaseSwitchingRead;
  const switchingReadEntered = new Promise(resolve => { switchingReadStarted = resolve; });
  const holdSwitchingRead = new Promise(resolve => { releaseSwitchingRead = resolve; });
  let dispatchedToProvider = false;
  provider.run = async ({ prepareInput, signal }) => {
    await prepareInput();
    if (signal.aborted) return 'interrupted';
    dispatchedToProvider = true;
    return 'complete';
  };
  host.getActiveProject = async () => {
    switchingReadStarted();
    await holdSwitchingRead;
    return getActiveProject();
  };
  let beforeSwitch;
  try {
    await switchingReadEntered;
    beforeSwitch = await Promise.race([
      send(recovered, 'send', { chatId: recovered.selected, text: 'Keep this in the original project.' }),
      delay(900).then(() => assert.fail('Send waited for the project check during the switch.')),
    ]);
    project.path = copyPath;
  } finally {
    host.getActiveProject = getActiveProject;
    releaseSwitchingRead();
  }
  const switched = await waitFor(x => x.scope.path === copyPath);
  assert.deepEqual(switched.messages, []);
  project.path = originalPath;
  const originalAgain = await waitFor(x => x.scope.path === originalPath && !x.busy);
  assert.equal(originalAgain.messages.at(-2)?.requestId, beforeSwitch.receipt.id);
  assert.ok(['failed', 'interrupted'].includes(originalAgain.messages.at(-1)?.status));
  assert.equal(dispatchedToProvider, false);
});

test('Codex retries only a definitive same-thread resume lock and sends one fresh turn', {
  skip: process.platform === 'win32',
}, async t => {
  const { ChatCodex, CODEX_THREAD_BUSY } = await import('../mcp/chat-codex.mjs');
  const root = await mkdtemp(join(tmpdir(), 'premiere-codex-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, 'codex-fixture');
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const mode = fs.readFileSync('mode', 'utf8');
let resumes = 0;
const write = value => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method.startsWith('thread/') || method.startsWith('turn/'))
    fs.appendFileSync('rpc', JSON.stringify({ method, input: params.input }) + '\\n');
  if (method === 'thread/resume') {
    if (mode === 'unrelated') return write({ id, error: { code: -32600, message: 'different request rejected' } });
    if (mode !== 'turn-error' && (mode !== 'recover' || ++resumes < 3))
      return write({ id, error: { code: -32600, message: 'thread ' + params.threadId + ' already has an active writer' } });
  }
  if (method === 'turn/start') {
    if (mode === 'turn-error')
      return write({ id, error: { code: -32600, message: 'thread ' + params.threadId + ' already has an active writer' } });
    write({ id, result: { turn: { id: 'turn' } } });
    write({ method: 'item/agentMessage/delta', params: { threadId: params.threadId, turnId: 'turn', delta: 'Done' } });
    return write({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'turn', status: 'completed' } } });
  }
  write({ id, result: method === 'config/read' ? { config: {} } : method === 'account/read' ? { account: {} } : {} });
});
`, { mode: 0o700 });
  for (const mode of ['recover', 'stop', 'expire', 'unrelated', 'turn-error']) {
    await writeFile(join(root, 'mode'), mode);
    await writeFile(join(root, 'rpc'), '');
    const codex = new ChatCodex(executable, root, { resumeWaitMs: 180, resumePollMs: 20 });
    const controller = new AbortController();
    let waits = 0;
    let snapshots = 0;
    let dispatches = 0;
    let output = '';
    const attempt = codex.run({
      threadId: 'existing-thread', signal: controller.signal,
      onThread() { assert.fail('The existing thread must be reused.'); },
      onText(text) { output += text; },
      onSessionBusy() { waits++; if (mode === 'stop') controller.abort(); },
      onDispatch() { dispatches++; assert.equal(snapshots, 1); },
      async prepareInput() { snapshots++; return 'Fresh context'; },
    });
    try {
      if (mode === 'recover') assert.equal(await attempt, 'complete');
      else if (mode === 'stop') assert.equal(await attempt, 'interrupted');
      else if (mode === 'expire') await assert.rejects(attempt, { code: CODEX_THREAD_BUSY });
      else await assert.rejects(attempt, /Codex could not complete/);
      const calls = (await readFile(join(root, 'rpc'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      const turns = calls.filter(call => call.method === 'turn/start');
      assert.equal(turns.length, mode === 'recover' || mode === 'turn-error' ? 1 : 0);
      assert.equal(dispatches, turns.length);
      if (mode === 'recover') {
        assert.equal(turns[0].input[0].text, 'Fresh context');
        assert.equal(output, 'Done');
      }
      assert.equal(snapshots, mode === 'recover' || mode === 'turn-error' ? 1 : 0);
      assert.equal(waits, ['recover', 'stop', 'expire'].includes(mode) ? 1 : 0);
      if (mode === 'stop' || mode === 'unrelated') assert.equal(calls.length, 1);
    } finally { codex.close(); }
  }
});

test('local startup marks a saved partial response interrupted', async () => {
  const { restoreChatState } = await import('../mcp/chat-service.mjs');
  const partial = { role: 'assistant', text: 'Partial', status: 'running' };
  const state = { projects: { a: { chats: [{ messages: [partial] }] } } };
  restoreChatState(state);
  assert.equal(partial.status, 'interrupted');
  assert.equal(partial.text, 'Partial');
});

test('the chat view remains publishable with large turns and retains the latest retry pair', async () => {
  const { trimViewMessages } = await import('../mcp/chat-service.mjs');
  const messages = Array.from({ length: 19 }, () => [
    { role: 'user', text: '\u0000'.repeat(12000) },
    { role: 'assistant', text: '界'.repeat(12000), status: 'complete' },
  ]).flat();
  const original = { role: 'user', text: 'Last saved prompt', requestId: randomUUID() };
  const failed = { role: 'assistant', text: '', status: 'failed', diagnostic: 'codex-thread-busy' };
  messages.push(original, failed);
  const view = { messages };
  assert.ok(Buffer.byteLength(JSON.stringify(view)) > CHAT_VIEW_LIMIT);
  const trimmed = trimViewMessages(view);
  assert.ok(Buffer.byteLength(JSON.stringify({ ...view, messages: trimmed })) <= CHAT_VIEW_LIMIT);
  assert.equal(trimmed[0].role, 'user');
  assert.equal(retryableMessage(trimmed), original);
  assert.equal(messages.length, 40);
});

test('chat retries a timed-out snapshot from project identity without reusing partial context', async () => {
  const { readSnapshot } = await import('../mcp/chat-service.mjs');
  const scope = { id: 'project', path: '/fixture/Test.prproj', name: 'Test', sequenceId: 'timeline' };
  const controller = new AbortController();
  const commands = [];
  const read = async (command, _args, signal) => {
    assert.equal(signal, controller.signal);
    commands.push(command);
    if (command === 'get_project')
      return { project: { ...scope, activeSequence: { id: 'timeline' } } };
    if (command === 'get_active_sequence') return { activeSequence: { id: 'timeline', name: 'Cut' } };
    if (command === 'get_sequence_clips') {
      if (commands.length === 3) throw Object.assign(new Error('Timed out'), { code: 'BRIDGE_TIMEOUT' });
      return { clips: [{ name: 'Scene A' }], page: { nextOffset: null } };
    }
    return { items: [], page: { nextOffset: null } };
  };
  const snapshot = await readSnapshot(read, scope, controller.signal);
  assert.deepEqual(commands, ['get_project', 'get_active_sequence', 'get_sequence_clips', 'get_project_items',
    'get_project', 'get_active_sequence', 'get_sequence_clips', 'get_project_items', 'get_project']);
  assert.equal(snapshot.clips[0].name, 'Scene A');
});

test('chat reuses a fresh acceptance read and still checks the project path after collecting context', async () => {
  const { readSnapshot } = await import('../mcp/chat-service.mjs');
  const scope = { id: 'same-guid', path: '/original/Test.prproj', sequenceId: 'timeline' };
  const activeSequence = { id: 'timeline' };
  const commands = [];
  const acceptThenSwitch = async command => {
    commands.push(command);
    if (command === 'get_project')
      return { project: { ...scope, path: '/copy/Test.prproj', activeSequence } };
    if (command === 'get_active_sequence') return { activeSequence };
    if (command === 'get_project_items') return { items: [], page: { nextOffset: null } };
    return { clips: [], page: { nextOffset: null } };
  };
  await assert.rejects(readSnapshot(acceptThenSwitch, scope, undefined, performance.now()),
    /project or sequence changed while reading it/);
  assert.deepEqual(commands, ['get_active_sequence', 'get_sequence_clips', 'get_project_items', 'get_project']);

  commands.length = 0;
  await assert.rejects(readSnapshot(acceptThenSwitch, scope, undefined, performance.now() - 1000),
    /The active project changed/);
  assert.deepEqual(commands, ['get_project']);
});

test('chat groups independent reads and rejects a copy activated while they are running', async () => {
  const { readSnapshot } = await import('../mcp/chat-service.mjs');
  const scope = { id: 'same-guid', path: '/original/Test.prproj', sequenceId: 'timeline' };
  const expected = { ...scope, activeSequence: { id: 'timeline' } };
  const started = [];
  let release;
  const together = new Promise(resolve => { release = resolve; });
  let reads = 0;
  const result = readSnapshot(async command => {
    if (command === 'get_project') return { project: ++reads === 1 ? expected : { ...expected, path: '/copy/Test.prproj' } };
    started.push(command);
    if (started.length === 3) release();
    await together;
    if (command === 'get_active_sequence') return { activeSequence: expected.activeSequence };
    if (command === 'get_sequence_clips') return { clips: [], page: { nextOffset: null } };
    return { items: [], page: { nextOffset: null } };
  }, scope);
  await Promise.race([
    assert.rejects(result, /project or sequence changed while reading it/),
    delay(1000).then(() => assert.fail('Independent reads were not grouped.')),
  ]);
  assert.deepEqual(started, ['get_active_sequence', 'get_sequence_clips', 'get_project_items']);
});

test('chat stops after one retry and does not cross project or sequence scope', async () => {
  const { readSnapshot } = await import('../mcp/chat-service.mjs');
  const scope = { id: 'project', path: '/fixture/Test.prproj', name: 'Test' };
  const expired = Object.assign(new Error('Expired'), { code: 'REQUEST_EXPIRED' });
  let reads = 0;
  await assert.rejects(() => readSnapshot(() => { reads++; throw expired; }, scope), { code: 'REQUEST_EXPIRED' });
  assert.equal(reads, 2);
  reads = 0;
  await assert.rejects(() => readSnapshot(() => {
    reads++;
    return { project: { ...scope, path: '/different/Test.prproj' } };
  }, scope), /The active project changed/);
  assert.equal(reads, 1);
  reads = 0;
  await assert.rejects(() => readSnapshot(() => {
    reads++;
    return { project: { ...scope, activeSequence: { id: 'different-sequence' } } };
  }, scope), /The active sequence changed/);
  assert.equal(reads, 1);
});

test('composer expands for newlines and wrapping and stays within the panel limit', () => {
  assert.equal(composerHeight('', 330, 32), 32);
  assert.equal(composerHeight('a\nb\nc', 330, 0), 54);
  assert.ok(composerHeight('A long draft. '.repeat(12), 270, 0) > 72);
  assert.equal(composerHeight('short', 330, 78), 78);
  assert.equal(composerHeight('long'.repeat(200), 270, 560), 152);
});

test('the transcript preserves messages and excludes service placeholders and old synthetic errors', () => {
  assert.equal(conversationText({role: 'user', text: 'Reconnect Codex in Settings.'}), 'Reconnect Codex in Settings.');
  assert.equal(conversationText({role: 'assistant', text: '', status: 'running'}), '');
  assert.equal(conversationText({role: 'assistant', text: 'Reconnect Codex in Settings.', status: 'failed'}), '');
  assert.equal(conversationText({role: 'assistant', text: '', status: 'failed', diagnostic: 'sign-in'}), '');
  assert.equal(conversationText({role: 'assistant', text: 'Partial answer', status: 'interrupted', contextClips: 12}), 'Partial answer');
  assert.equal(conversationText({role: 'system', text: 'Waiting for Premiere…'}), '');
});

test('assistant Markdown renders in restored and growing chat messages without activating embedded content', t => {
  const { ProjectChatPanel } = require('../build/lib/project-chat.cjs');
  function node(tag, value = '') {
    return {
      tag, value, children: [], dataset: {}, scrollTop: 0, scrollHeight: 100, clientHeight: 100,
      get textContent() { return this.value + this.children.map(child => child.textContent).join(''); },
      set textContent(text) { this.value = text; this.children = []; },
      appendChild(child) {
        if (child.tag === 'fragment') this.children.push(...child.children);
        else this.children.push(child);
        return child;
      },
      setAttribute() {},
    };
  }
  const original = globalThis.document;
  globalThis.document = {
    createElement: tag => node(tag),
    createTextNode: text => node('#text', text),
    createDocumentFragment: () => node('fragment'),
  };
  t.after(() => { globalThis.document = original; });
  const panel = new ProjectChatPanel(async () => null, async () => null, () => false, () => '', () => {});
  const transcript = node('div');
  panel.element = () => transcript;
  const messages = [
    { role: 'user', text: '**literal** and `code`' },
    { role: 'assistant', text: 'На **рабочей копии** эффект `Mosaic`.\n\nПроверка началась **' },
  ];
  const view = { agent: 'codex', selected: 'chat', messages };
  panel.renderTranscript(view);
  const [user, assistant] = transcript.children;
  const [author, body] = assistant.children;
  assert.equal(user.textContent, messages[0].text);
  assert.equal(author.className, 'chat-message-author');
  assert.equal(body.children[0].children.find(child => child.tag === 'strong').textContent, 'рабочей копии');
  assert.equal(body.children[0].children.find(child => child.tag === 'code').textContent, 'Mosaic');
  messages[1].text = 'На **рабочей копии** эффект `Mosaic`.\n\nПроверка началась **успешно**\n\n' +
    '- A\n- B\n\n```js\nconst a = "<test>";\n```\n\n' +
    '<script>alert(1)</script>\n\n[ссылка](https://example.com/) ![alt](https://example.com/image.png)';
  panel.renderTranscript(view);
  assert.equal(transcript.children[1], assistant);
  assert.equal(assistant.children[1], body);
  assert.equal(body.children[1].children.find(child => child.tag === 'strong').textContent, 'успешно');
  assert.equal(body.children.find(child => child.tag === 'ul').children.length, 2);
  assert.equal(body.children.find(child => child.tag === 'pre').textContent, 'const a = "<test>";');
  const tags = current => [current.tag, ...current.children.flatMap(tags)];
  assert.ok(!tags(body).some(tag => ['script', 'img', 'a'].includes(tag)));
  assert.match(body.textContent, /<script>alert\(1\)<\/script>/);
  assert.match(body.textContent, /ссылка \(https:\/\/example\.com\/\) alt/);
});

test('Settings previews and removes only confirmed superseded backups in the exact project', { timeout: 30000 }, async t => {
  const { runChatService } = await import('../mcp/chat-service.mjs');
  const { atomicWrite } = await import('../mcp/file-bridge.mjs');
  const root = await mkdtemp(join(tmpdir(), 'premiere-chat-backup-settings-'));
  const location = join(root, 'mcp-bridge'), stateDir = join(root, 'state');
  const host = hostFixture();
  const project = await host.getActiveProject();
  const originalPath = project.path;
  const chatId = randomUUID();
  let activeSequence = await project.getActiveSequence();
  project.getActiveSequence = async () => activeSequence;
  const older = { guid: 'older', name: 'Older confirmed backup' };
  const current = { guid: 'current', name: 'Current backup' };
  const other = { guid: 'other', name: 'Other conversation backup' };
  const authorized = { guid: 'authorized', name: 'Authorized backup' };
  const sequences = [activeSequence, older, current, other, authorized];
  project.getSequences = async () => sequences;
  const bridge = new UxpBridge(host, () => {});
  const execute = bridge.execute.bind(bridge);
  const writes = [];
  bridge.execute = async (request, directory) => {
    if (request.command === 'get_capabilities') return {
      workingSequences: sequences.slice(1).map(s => ({ projectId: project.guid, id: s.guid })),
      authorizedSequences: [{ projectId: project.guid, backupSequenceId: authorized.guid }],
    };
    if (request.command !== 'delete_working_sequence') return execute(request, directory);
    writes.push(request.args);
    const { sequenceId } = request.args;
    const index = sequences.findIndex(s => s.guid === sequenceId);
    assert.ok(index > 0);
    sequences.splice(index, 1);
    return { deletedSequenceId: sequenceId, saved: false };
  };
  const parent = folderAdapter(root);
  const entries = parent.getEntries;
  parent.getEntries = async () => [
    ...(await entries()).filter(item => item.name !== 'mcp-bridge'),
    Object.assign(folderAdapter(location), { name: 'mcp-bridge', isFolder: true }),
  ];
  const auto = new AutoConnection(async () => parent, bridge, host, () => {});
  const controller = new AbortController();
  const codex = { async start() {}, close() {} };
  const service = runChatService({ stateDir, codex, signal: controller.signal, location });
  service.catch(() => {});
  t.after(async () => {
    controller.abort();
    try { await service; } finally {
      auto.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
  await auto.start();
  const waitFor = predicate => until(async () => {
    const view = await readFile(join(location, CHAT_VIEW), 'utf8').then(JSON.parse).catch(() => null);
    return view && predicate(view) && view;
  });
  async function send(view, action, options = {}) {
    const id = randomUUID();
    await atomicWrite(join(location, 'project-chat-request-' + id + '.json'), {
      version: 1, id, bridgeId: view.bridgeId, session: view.session, action, expiresAt: Date.now() + 25000,
      scope: { id: view.scope.id, path: view.scope.path }, ...options,
    });
    return waitFor(x => x.receipt?.id === id);
  }
  const view = await waitFor(x => x.online);
  assert.equal(view.preferences.backupsInBin, true);
  await send(view, 'set-backup-folder', { scope: undefined, backupsInBin: false });
  assert.equal((await waitFor(x => x.preferences.backupsInBin === false)).preferences.backupsInBin, false);
  assert.equal(JSON.parse(await readFile(join(stateDir, 'history.json'), 'utf8')).backupsInBin, false);
  const receipt = async (sequence, createdAt, options = {}) => {
    const lease = randomUUID();
    await atomicWrite(join(stateDir, 'premiere-chat-copy-' + lease + '.json'), {
      lease, createdAt, projectId: project.guid, projectPath: originalPath, session: view.session,
      chatId, sourceId: activeSequence.guid, backupId: sequence.guid,
      work: { id: 'work-' + sequence.guid, backup: { id: sequence.guid } }, ...options,
    });
  };
  await receipt(older, 1);
  await receipt(authorized, 2);
  await receipt(current, 3);
  await receipt(other, 4, { chatId: randomUUID() });
  const forged = await send(view, 'cleanup-backups', { cleanupToken: randomUUID() });
  assert.match(forged.receipt.error, /Preview older backups/);
  await send(view, 'preview-backups');
  const first = await waitFor(x => x.backupCleanup?.status === 'preview');
  assert.deepEqual(first.backupCleanup.entries, [{ id: older.guid, name: older.name }]);
  assert.equal(writes.length, 0);
  const original = activeSequence;
  activeSequence = older;
  await send(first, 'cleanup-backups', { cleanupToken: first.backupCleanup.token });
  await waitFor(x => x.backupCleanup?.status === 'changed');
  assert.equal(writes.length, 0);
  activeSequence = original;
  await send(view, 'preview-backups');
  const fresh = await waitFor(x => x.backupCleanup?.status === 'preview');
  project.path = '/fixture/same-guid-copy.prproj';
  await send({ ...fresh, scope: { id: project.guid, path: project.path } }, 'cleanup-backups', {
    cleanupToken: fresh.backupCleanup.token,
  });
  assert.equal(writes.length, 0);
  project.path = originalPath;
  await waitFor(x => x.scope?.path === originalPath);
  await send(view, 'cleanup-backups', { cleanupToken: fresh.backupCleanup.token });
  const result = await waitFor(x => x.backupCleanup?.status === 'removed');
  assert.equal(result.backupCleanup.removed, 1);
  assert.deepEqual(writes.map(x => [x.sequenceId, x.expectedProjectPath, x.expectedSequenceName]),
    [[older.guid, originalPath, older.name]]);
  assert.deepEqual(sequences, [original, current, other, authorized]);
  const repeated = await send(view, 'cleanup-backups', { cleanupToken: fresh.backupCleanup.token });
  assert.match(repeated.receipt.error, /Preview older backups/);
  assert.equal(writes.length, 1);
});
