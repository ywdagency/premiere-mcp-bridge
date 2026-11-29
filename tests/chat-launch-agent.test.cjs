const assert = require('node:assert/strict');
const test = require('node:test');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

test('chat installer upgrades its managed launch registration and preserves the configured Codex', async t => {
  const { readChatAgent, installChatAgent } = await import('../scripts/chat-launch-agent.mjs');
  const root = await mkdtemp(join(tmpdir(), 'premiere-chat-launch-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'chat.plist'), label = 'com.yeswelldone.premiere-project-chat';
  const previous = JSON.stringify({
    Label: label, KeepAlive: true, RunAtLoad: true, ThrottleInterval: 10,
    ProgramArguments: ['/node', '/old/mcp/chat-service.mjs', '/data', '/custom/codex'],
  });
  await writeFile(path, previous, { mode: 0o600 });
  const registration = await readChatAgent(path, label, '/data', () => JSON.parse(previous));
  assert.equal(registration.command[3], '/custom/codex');
  await assert.rejects(readChatAgent(path, label, '/data', () => ({ ...JSON.parse(previous), EnvironmentVariables: {} })), /does not match/);
  const next = previous.replace('/old/mcp/chat-service.mjs', '/new/mcp/chat-service.mjs');
  let loaded = true;
  const calls = [];
  const launcher = {
    loaded: () => loaded,
    unload: async () => { calls.push('unload'); loaded = false; },
    load: async () => { calls.push('load'); loaded = true; },
    restart: async () => { calls.push('restart'); },
  };
  await installChatAgent(path, next, registration, launcher);
  assert.deepEqual(calls, ['unload', 'load']);
  assert.equal(await readFile(path, 'utf8'), next);
  await installChatAgent(path, next, { contents: next }, launcher);
  assert.deepEqual(calls, ['unload', 'load', 'restart']);
});

test('chat installer restores the previous companion if its replacement fails to load', async t => {
  const { installChatAgent } = await import('../scripts/chat-launch-agent.mjs');
  const root = await mkdtemp(join(tmpdir(), 'premiere-chat-rollback-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'chat.plist');
  await writeFile(path, 'previous', { mode: 0o600 });
  let loaded = true, attempts = 0;
  const launcher = {
    loaded: () => loaded,
    unload: async () => { loaded = false; },
    load: async () => {
      if (++attempts === 1) throw Error('Cannot load candidate');
      assert.equal(await readFile(path, 'utf8'), 'previous');
      loaded = true;
    },
  };
  await assert.rejects(installChatAgent(path, 'candidate', { contents: 'previous' }, launcher), /Cannot load candidate/);
  assert.equal(loaded, true);
  assert.equal(attempts, 2);
});
