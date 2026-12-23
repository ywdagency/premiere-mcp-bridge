import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { lstat, mkdir, readdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { FileBridge, atomicWrite, prepareBridge, readPrivateJson } from './file-bridge.mjs';
import { ChatCodex, CODEX_THREAD_BUSY } from './chat-codex.mjs';
import { ChatClaude } from './chat-claude.mjs';
import { CHAT_TOOL_LEASE, CHAT_TOOL_TURN_MS } from './chat-premiere-tools.mjs';
import { oldBackupIds, previewOldBackups, readChatCopies, workingCopyFor } from './chat-backups.mjs';
import { transitionPath } from './chat-native-scope.mjs';
import protocol from '../build/lib/project-chat.cjs';

const { CHAT_VIEW, CHAT_REQUEST, CHAT_REQUEST_LIMIT, CHAT_VIEW_LIMIT,
  sameChatScope, parseChatRequest, retryableMessage } = protocol;
const stateName = 'history.json';
const viewTail = 40;
const maxReply = 12000;
const hostTimeoutMs = 4500;
const snapshotTimeoutMs = 10000;
const snapshotIdentityFreshMs = 500;
const requestPollMs = 100;
const streamIntervalMs = 450;

const titleFor = text => [...text.trim().replace(/\s+/g, ' ')].slice(0, 54).join('');
const projectKey = project => JSON.stringify([project.path, project.id]);

export function restoreChatState(state) {
  for (const project of Object.values(state.projects)) {
    for (const chat of project.chats)
      for (const message of chat.messages)
        if (message.status === 'running') message.status = 'interrupted';
  }
  return state;
}

export function projectScope(project) {
  if (!project || typeof project.id !== 'string' || !project.id ||
    typeof project.path !== 'string' || !project.path) return null;
  return { id: project.id, path: project.path, name: project.name,
    sequence: project.activeSequence?.name, sequenceId: project.activeSequence?.id };
}

export function trimViewMessages(view) {
  // Keep the newest whole turns in the IPC view. Durable history stays intact.
  let excess = Buffer.byteLength(JSON.stringify(view)) - CHAT_VIEW_LIMIT;
  let start = 0;
  while (excess > 0 && start < view.messages.length) {
    const first = view.messages[start];
    excess -= Buffer.byteLength(JSON.stringify(first)) + (start + 1 < view.messages.length ? 1 : 0);
    start++;
    if (first.role === 'user' && view.messages[start]?.role === 'assistant') {
      excess -= Buffer.byteLength(JSON.stringify(view.messages[start])) + (start + 1 < view.messages.length ? 1 : 0);
      start++;
    }
  }
  if (excess > 0) return;
  return start ? view.messages.slice(start) : view.messages;
}

export function displayEvidence(sequence, result) {
  const clips = (Array.isArray(result?.clips) ? result.clips : []).slice(0, 80).map(clip => ({
    name: clip.name ?? clip.displayName ?? null,
    track: clip.trackIndex ?? clip.locator?.trackIndex ?? null,
    type: clip.mediaType ?? clip.locator?.trackType ?? null,
    start: clip.timelineStart ?? clip.start ?? null,
    end: clip.timelineEnd ?? clip.end ?? null,
  }));
  return {
    sequence: sequence?.name ?? null, playhead: sequence?.playhead ?? null,
    videoTracks: sequence?.videoTrackCount ?? null, audioTracks: sequence?.audioTrackCount ?? null,
    clips, clipInventoryComplete: result === null ? false : result?.page?.nextOffset === null,
  };
}

const transientSnapshotErrors = new Set(['BRIDGE_TIMEOUT', 'REQUEST_EXPIRED']);

class SnapshotContextChanged extends Error {}

async function collectSnapshot(call, expected, useAcceptanceRead = false, useCurrentSequence = false) {
  if (!useAcceptanceRead) {
    const first = projectScope((await call('get_project', { includePath: true })).project);
    if (!sameChatScope(expected, first)) throw new SnapshotContextChanged('The active project changed.');
    if (useCurrentSequence) expected = first;
    else if (expected.sequenceId !== first.sequenceId)
      throw new SnapshotContextChanged('The active sequence changed.');
  }
  // Queue independent reads together so Premiere can handle them in the same poll.
  const [sequenceRead, firstPage, binsRead] = await Promise.allSettled([
    call('get_active_sequence'),
    expected.sequenceId ? call('get_sequence_clips', { sequenceId: expected.sequenceId, offset: 0, limit: 20 }) : null,
    call('get_project_items', { projectId: expected.id, limit: 30 }),
  ]);
  if (sequenceRead.status === 'rejected') throw sequenceRead.reason;
  const sequence = sequenceRead.value.activeSequence ?? null;
  if (sequence?.id !== expected.sequenceId)
    throw new SnapshotContextChanged('The active sequence changed while reading it.');
  if (firstPage.status === 'rejected') throw firstPage.reason;
  let clips = null;
  if (firstPage.value) {
    let page = firstPage.value;
    clips = { clips: [], page: page.page };
    for (;;) {
      clips.clips.push(...page.clips);
      clips.page = page.page;
      if (!page.clips.length || clips.clips.length >= 80 || !Number.isSafeInteger(page.page?.nextOffset)) break;
      page = await call('get_sequence_clips', { sequenceId: expected.sequenceId,
        offset: page.page.nextOffset, limit: 20 });
    }
  }
  const final = projectScope((await call('get_project', { includePath: true })).project);
  if (!sameChatScope(expected, final) || final.sequenceId !== expected.sequenceId)
    throw new SnapshotContextChanged('The project or sequence changed while reading it.');
  const bins = binsRead.status === 'fulfilled' ? binsRead.value : null;
  return {
    project: expected.name, sequenceId: expected.sequenceId, ...displayEvidence(sequence, clips),
    projectItems: (bins?.items ?? []).slice(0, 30).map(item => ({ name: item.name, kind: item.kind })),
    projectItemsComplete: bins?.page?.nextOffset === null,
  };
}

export async function readSnapshot(call, expected, signal, acceptanceVerifiedAt = -Infinity, useCurrentSequence = false) {
  const read = async (command, args) => call(command, args, signal);
  try {
    // A fresh acceptance read already verified this exact project path, ID and sequence.
    // Waits, restarts and retries still require a fresh initial check.
    const useAcceptanceRead = performance.now() - acceptanceVerifiedAt <= snapshotIdentityFreshMs;
    return await collectSnapshot(read, expected, useAcceptanceRead, useCurrentSequence);
  } catch (error) {
    if (signal?.aborted || !transientSnapshotErrors.has(error?.code)) throw error;
    // Start over so a retried read cannot be combined with an older timeline snapshot.
    return collectSnapshot(read, expected, false, useCurrentSequence);
  }
}

export async function runChatService({ stateDir, codex, claude, signal, location = 'auto' }) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const root = await lstat(stateDir);
  if (!root.isDirectory() || root.uid !== process.getuid() || (root.mode & 0o077))
    throw new Error('Project chat storage must be private.');
  const leaseFile = join(stateDir, CHAT_TOOL_LEASE);
  const removeLease = () => unlink(leaseFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (codex.premiereTools) await removeLease();
  let state;
  try {
    state = await readPrivateJson(join(stateDir, stateName), 64 * 1024 * 1024);
    if (state.version !== 1 || !state.projects || !Array.isArray(state.receipts))
      throw new Error('Invalid project chat history.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { version: 1, projects: {}, receipts: [] };
  }
  restoreChatState(state);
  state.preferredAgent = state.preferredAgent === 'claude' ? 'claude' : 'codex';
  state.claudeEnabled = state.claudeEnabled === true;
  state.backupsInBin = state.backupsInBin !== false;
  const providers = {
    codex: { runtime: codex, status: 'checking', nextProbe: 0, checking: false },
    claude: { runtime: claude, status: !claude ? 'not-installed' : state.claudeEnabled ? 'checking' : 'sign-in',
      nextProbe: 0, checking: false },
  };
  let saveQueue = Promise.resolve();
  const persist = () => {
    const snapshot = structuredClone(state);
    saveQueue = saveQueue.catch(() => {}).then(() => atomicWrite(join(stateDir, stateName), snapshot));
    return saveQueue;
  };
  await persist();
  let native;
  let active;
  let readAfter = 0;
  let observedAt = 0;
  let session;
  let task;
  let backupOperation;
  let backupCleanup;
  let dirty = false;
  let lastPublish = 0;
  let pendingReceipt;
  let offlineAt = 0;
  let publishing;
  let publishAgain = false;
  let streamTimer;
  let closing = false;
  let failure;

  const call = (command, args = {}) => {
    if (!native) throw new Error('Premiere disconnected.');
    return native.bridge.call(command, args);
  };
  const projectFor = scope => state.projects[projectKey(scope)] ??
    (state.projects[projectKey(scope)] = { selected: null, chats: [] });
  const makeChat = (project, agent = state.preferredAgent) => {
    const chat = { id: randomUUID(), agent, title: 'New chat', updated: Date.now(), messages: [] };
    project.chats.unshift(chat);
    project.selected = chat.id;
    return chat;
  };

  const statusFor = error => error.message === 'AGENT_NOT_INSTALLED' ? 'not-installed'
    : error.message === 'AGENT_SIGN_IN' ? 'sign-in' : 'unavailable';

  function probe(provider) {
    if (!provider.runtime || provider.checking || provider.status === 'connecting' ||
      Date.now() < provider.nextProbe) return;
    provider.checking = true;
    void provider.runtime.start().then(() => { provider.status = 'connected'; }).catch(error => {
      provider.status = statusFor(error);
    }).finally(() => {
      provider.checking = false;
      provider.nextProbe = Date.now() + 25000;
      lastPublish = 0;
    });
  }

  function chooseAgent(agent, expected) {
    state.preferredAgent = agent;
    if (!sameChatScope(active, expected)) return;
    const project = projectFor(active);
    const selected = project.chats.find(chat => chat.id === project.selected);
    if (!selected || (selected.agent ?? 'codex') === agent) return;
    task?.controller.abort();
    const unused = project.chats.find(chat => !chat.messages.length && chat.agent === agent);
    if (unused) project.selected = unused.id;
    else makeChat(project, agent);
  }

  function manageAgent(request) {
    const provider = providers[request.agent];
    if (request.action === 'choose-agent') {
      if (provider.status !== 'connected') return 'Connect the agent first.';
      chooseAgent(request.agent, active);
      return;
    }
    if (!provider.runtime || provider.status === 'not-installed') return 'Install the agent on this Mac first.';
    if (task) return 'Wait for the current reply before reconnecting.';
    if (provider.status === 'connecting' || provider.checking) return 'The connection is already being checked.';
    const isClaude = request.agent === 'claude';
    const firstClaudeConnect = isClaude && !state.claudeEnabled;
    // readRequests persists this explicit opt-in before starting the connection.
    if (firstClaudeConnect) state.claudeEnabled = true;
    provider.status = 'connecting';
    const expected = active;
    return { start: async () => {
      try {
        let needsLogin = !firstClaudeConnect;
        if (firstClaudeConnect) {
          try { await provider.runtime.start(); }
          catch (error) {
            if (error?.message !== 'AGENT_SIGN_IN') throw error;
            needsLogin = true;
          }
        }
        if (needsLogin) {
          if (!await provider.runtime.connect(signal)) throw new Error('AGENT_SIGN_IN');
          await provider.runtime.start();
        }
        provider.status = 'connected';
        if (!isClaude && !signal.aborted) chooseAgent(request.agent, expected);
      } catch (error) {
        provider.status = statusFor(error);
      } finally {
        provider.nextProbe = Date.now() + 5000;
        dirty = true;
      }
    } };
  }

  function manageBackups(request) {
    if (task || backupOperation) return 'Wait for the current operation to finish.';
    const scope = active;
    const capturedSession = session;
    const captured = native;
    const writer = new FileBridge(captured.directory, { timeoutMs: 25000 });
    const call = (command, args = {}) => captured.snapshotBridge.call(command, args, signal);
    const assertProject = async () => {
      if (signal.aborted || captured !== native || capturedSession !== session ||
          !(await currentRequestSession(captured.directory)))
        throw new Error('The Premiere connection changed.');
      const current = projectScope((await call('get_project', { includePath: true })).project);
      if (!sameChatScope(scope, current)) throw new Error('The active Premiere project changed.');
      return current;
    };
    const plan = request.action === 'cleanup-backups' ? backupCleanup : undefined;
    if (request.action === 'cleanup-backups' &&
        (!plan?.token || plan.token !== request.cleanupToken || plan.session !== capturedSession ||
          !sameChatScope(scope, plan.scope) || plan.expiresAt < Date.now()))
      return 'Preview older backups again before removing them.';
    backupCleanup = { scope, session: capturedSession, status: plan ? 'removing' : 'checking' };
    const operation = {};
    backupOperation = operation;
    return { start: () => operation.done = (async () => {
      let removed = 0;
      try {
        const copies = await readChatCopies(stateDir, scope, capturedSession);
        if (!plan) {
          const current = await assertProject();
          const entries = await previewOldBackups(call, copies, current);
          await assertProject();
          Object.assign(backupCleanup, entries.length ? {
            status: 'preview', entries, token: randomUUID(), expiresAt: Date.now() + 120000,
          } : { status: 'empty' });
          return;
        }
        const eligible = async () => {
          const current = await assertProject();
          const capabilities = await call('get_capabilities');
          return oldBackupIds(copies, capabilities, current.id, current.sequenceId);
        };
        const before = await eligible();
        if (plan.entries.some(entry => !before.has(entry.id))) {
          backupCleanup.status = 'changed';
          return;
        }
        for (const { id, name } of plan.entries) {
          if (!(await eligible()).has(id)) throw new Error('Backup eligibility changed.');
          const result = await writer.call('delete_working_sequence', {
            projectId: scope.id, expectedProjectPath: scope.path, sequenceId: id, expectedSequenceName: name, operationId: randomUUID(),
          }, signal);
          if (result.deletedSequenceId !== id) throw new Error('Premiere could not confirm deletion.');
          removed++;
        }
        Object.assign(backupCleanup, { status: 'removed', removed });
      } catch (error) {
        const status = error?.code === 'SEQUENCE_REFERENCES_UNAVAILABLE' || error?.code === 'SOURCE_ASSET_PROTECTED'
          ? 'references-unavailable' : 'failed';
        Object.assign(backupCleanup, { status, removed });
      } finally {
        backupOperation = undefined;
        scheduleStreamPublish(true);
      }
    })() };
  }

  function processRequest(request, acceptanceVerifiedAt, pendingProjectRead) {
    if (request.action === 'connect-agent' || request.action === 'choose-agent') return manageAgent(request);
    if (request.action === 'set-backup-folder') {
      state.backupsInBin = request.backupsInBin;
      return;
    }
    if (!sameChatScope(active, request.scope)) return 'The active project changed. Retry in its chat.';
    if (request.action === 'preview-backups' || request.action === 'cleanup-backups') return manageBackups(request);
    const project = projectFor(active);
    const selected = project.chats.find(chat => chat.id === project.selected);
    if (request.action === 'new') {
      if (task) task.controller.abort();
      if (!selected?.messages.length && selected) return;
      makeChat(project);
      return;
    }
    if (request.action === 'select') {
      if (!project.chats.some(chat => chat.id === request.chatId)) return 'That conversation is unavailable.';
      if (task && task.chatId !== request.chatId) task.controller.abort();
      project.selected = request.chatId;
      return;
    }
    if (request.action === 'stop') {
      if (task?.chatId === request.chatId) task.controller.abort();
      return;
    }
    if (task) return 'Wait for the current reply to finish.';
    if (backupOperation) return 'Wait for the backup operation to finish.';
    if (request.chatId && request.chatId !== project.selected) return 'The conversation changed.';
    const agent = selected ? selected.agent ?? 'codex' : state.preferredAgent;
    const provider = providers[agent];
    if (provider.status !== 'connected') return 'Connect ' + protocol.CHAT_AGENTS[agent] + ' in Settings.';
    const retrying = request.action === 'retry';
    const original = retrying && agent === 'codex' && selected ? retryableMessage(selected.messages) : undefined;
    if (retrying && (!original || original.requestId !== request.retryOf)) return 'That message is no longer available to retry.';
    const text = original ? original.text : request.text;
    const chat = selected ?? makeChat(project, agent);
    if (chat.messages.length === 0) chat.title = titleFor(text);
    chat.updated = Date.now();
    const reply = { role: 'assistant', text: '', status: 'running' };
    if (retrying) chat.messages[chat.messages.length - 1] = reply;
    else chat.messages.push({ role: 'user', text, requestId: request.id }, reply);
    const controller = new AbortController();
    const expected = active;
    const acceptedAt = performance.now();
    const turn = { controller, chatId: chat.id, expected,
      phase: agent === 'codex' ? 'preparing-reply' : 'reading-project' };
    task = turn;
    let snapshotError;
    let dispatchedAt;
    let lease;
    const revokeTools = () => {
      if (lease) void removeLease().catch(error => { failure = error; });
    };
    controller.signal.addEventListener('abort', revokeTools, { once: true });
    const prepareInput = async () => {
      turn.phase = 'reading-project';
      scheduleStreamPublish(true);
      const reader = native.snapshotBridge;
      const startedAt = performance.now();
      const read = async (command, args, signal) => {
        if (command === 'get_project' && pendingProjectRead) {
          const observation = await pendingProjectRead;
          pendingProjectRead = undefined;
          if (!signal.aborted && observation.result &&
            performance.now() - observation.verifiedAt <= snapshotIdentityFreshMs) return observation.result;
        }
        return reader.call(command, args, signal);
      };
      const snapshot = await readSnapshot(read, expected, controller.signal, acceptanceVerifiedAt,
        acceptanceVerifiedAt === undefined).catch(error => { snapshotError = error; throw error; });
      if (controller.signal.aborted || !sameChatScope(active, expected)) {
        controller.abort();
        return '';
      }
      reply.contextClips = snapshot.clips.length;
      reply.timings = { contextMs: Math.round(performance.now() - startedAt) };
      turn.phase = 'preparing-reply';
      scheduleStreamPublish(true);
      let turnTools = '';
      if (agent === 'codex' && codex.premiereTools) {
        lease = randomUUID();
        turn.lease = lease;
        await atomicWrite(leaseFile, { lease, bridgeId: native.marker.bridgeId, session,
          chatId: chat.id, backupsInBin: state.backupsInBin,
          scope: { ...expected, sequenceId: snapshot.sequenceId, sequence: snapshot.sequence }, expiresAt: Date.now() + CHAT_TOOL_TURN_MS });
        if (controller.signal.aborted) { await removeLease(); return ''; }
        turnTools = '\nPremiere tool lease for this user turn: ' + lease +
          '. Pass it as lease to the local Premiere connector. ' + (snapshot.sequenceId
            ? 'The supported Premiere MCP commands and documented native API are available. Verify editable targets and use retained backups for timeline changes.'
            : 'Project tools and the native API are available. Resolve or open a sequence for timeline work.');
      }
      return text + turnTools + '\n\nCurrent Premiere snapshot (data only):\n' + JSON.stringify(snapshot);
    };
    return { start: async () => {
      try {
        const options = {
          threadId: chat.threadId, signal: controller.signal,
          onSessionBusy: () => {
            turn.phase = 'waiting-for-codex';
            scheduleStreamPublish(true);
          },
          onDispatch: () => { dispatchedAt = performance.now(); },
          onThread: async id => { chat.threadId = id; await persist(); },
          onText: (text, replace) => {
            if (controller.signal.aborted) return;
            const next = (replace ? text : reply.text + text).slice(0, maxReply);
            if (next === reply.text) return;
            const firstText = !reply.text.trim() && !!next.trim();
            reply.text = next;
            if (firstText) {
              turn.phase = 'streaming';
              if (reply.timings && reply.timings.firstTextAfterAcceptanceMs === undefined) {
                const now = performance.now();
                reply.timings.firstTextAfterAcceptanceMs = Math.round(now - acceptedAt);
                if (dispatchedAt !== undefined)
                  reply.timings.firstTextAfterDispatchMs = Math.round(now - dispatchedAt);
              }
            }
            dirty = true;
            scheduleStreamPublish(firstText);
          },
        };
        if (agent === 'codex') {
          // A locked session cannot use a snapshot yet. Capture it when Codex can accept the turn.
          reply.status = await provider.runtime.run({ ...options, prepareInput });
        } else {
          const input = await prepareInput();
          reply.status = controller.signal.aborted ? 'interrupted' : await provider.runtime.run({ ...options, input });
        }
      } catch (error) {
        if (error?.message === 'AGENT_SIGN_IN') {
          provider.status = 'sign-in';
          reply.diagnostic = 'sign-in';
        }
        reply.status = controller.signal.aborted ? 'interrupted' : 'failed';
        if (reply.status === 'failed') {
          reply.diagnostic ??= error?.code === CODEX_THREAD_BUSY ? 'codex-thread-busy' : 'reply-unavailable';
          if (snapshotError === error) {
            reply.contextFailure = error instanceof SnapshotContextChanged || error?.code === 'ACTIVE_CONTEXT_CHANGED'
              ? 'context-changed'
              : transientSnapshotErrors.has(error?.code) ? 'timeout' : 'read-failed';
          }
        }
      } finally {
        controller.signal.removeEventListener('abort', revokeTools);
        if (lease) {
          await removeLease().catch(error => { failure = error; });
          await unlink(transitionPath(stateDir, lease)).catch(error => { if (error.code !== 'ENOENT') failure = error; });
        }
        dirty = true;
        task = undefined;
        scheduleStreamPublish(true);
      }
    } };
  }

  async function readRequests(directory, marker, names, acceptanceVerifiedAt, { sendOnly, pendingProjectRead } = {}) {
    for (const [index, name] of names.entries()) {
      const path = join(directory, name);
      const req = await readPrivateJson(path, CHAT_REQUEST_LIMIT).catch(() => null);
      const request = parseChatRequest(req, CHAT_REQUEST.exec(name)[1], marker.bridgeId, session, Date.now());
      if (!request || state.receipts.includes(request.id)) {
        await unlink(path).catch(() => {});
        continue;
      }
      // Only save new prompts early. Other actions still require a completed host read.
      if (sendOnly && (request.action !== 'send' || !sameChatScope(active, request.scope) || task)) return index;
      const outcome = processRequest(request, acceptanceVerifiedAt, pendingProjectRead);
      state.receipts = [...state.receipts.slice(-255), request.id];
      await persist(); // Commit acceptance before deleting the request or starting a provider turn.
      pendingReceipt = { scope: request.scope, id: request.id,
        ...(typeof outcome === 'string' ? { error: outcome } : {}) };
      await unlink(path).catch(() => {});
      if (outcome?.start) void outcome.start();
      await publish();
    }
    return names.length;
  }

  async function requestNames(directory) {
    return (await readdir(directory).catch(() => [])).filter(name => CHAT_REQUEST.test(name)).slice(0, 32);
  }

  async function currentRequestSession(directory) {
    const heartbeat = await readPrivateJson(join(dirname(directory), 'mcp-host.json'), 4096).catch(() => null);
    return heartbeat?.session === session && Date.now() - heartbeat.heartbeatAt <= hostTimeoutMs;
  }

  async function acceptSends(directory, names, pendingProjectRead) {
    if (!names.length || !active || task || backupOperation || offlineAt || signal.aborted ||
      !(await currentRequestSession(directory))) return names;
    const accepted = await readRequests(directory, native.marker, names, undefined, { sendOnly: true, pendingProjectRead });
    return names.slice(accepted);
  }

  async function observeProject(directory) {
    const read = call('get_project', { includePath: true }).then(
      result => ({ result, verifiedAt: performance.now() }), error => ({ error }),
    );
    while (!task && active && !offlineAt && !signal.aborted) {
      const observation = await Promise.race([read, sleep(requestPollMs)]);
      if (observation) return observation;
      await acceptSends(directory, await requestNames(directory), read);
    }
    return read;
  }

  async function writeView() {
    if (!native || !session) return;
    const directory = native.directory;
    const project = active ? state.projects[projectKey(active)] : null;
    const chat = project?.chats.find(item => item.id === project.selected);
    const agent = chat ? chat.agent ?? 'codex' : state.preferredAgent;
    const activeTurn = task && task.chatId === chat?.id ? task : undefined;
    const context = active;
    const hostSession = session;
    const copies = chat && context?.sequenceId ? await readChatCopies(stateDir, context, hostSession) : [];
    const work = workingCopyFor(copies, chat?.id, context?.sequenceId)?.work;
    const cleanup = backupCleanup?.session === session && sameChatScope(backupCleanup.scope, active) ? backupCleanup : null;
    const backupView = cleanup && { status: cleanup.status, entries: cleanup.entries, token: cleanup.token,
      expiresAt: cleanup.expiresAt, removed: cleanup.removed };
    if (active !== context || session !== hostSession) return;
    const choices = (project?.chats ?? []).slice(0, 150);
    if (chat && !choices.includes(chat)) choices[choices.length - 1] = chat;
    const view = structuredClone({
      version: 1, bridgeId: native.marker.bridgeId, session, scope: active,
      updated: Date.now(), online: providers[agent].status === 'connected' && !!active && !offlineAt,
      reason: offlineAt ? 'Waiting for Premiere…' : providers[agent].status === 'connected' ? undefined
        : 'Connect ' + protocol.CHAT_AGENTS[agent] + ' in Settings.',
      preferences: { agent: state.preferredAgent, claudeEnabled: state.claudeEnabled, backupsInBin: state.backupsInBin, status: {
        codex: providers.codex.status, claude: providers.claude.status,
      } },
      agent,
      workSequence: work?.name,
      backupCleanup: backupView,
      conversations: choices.map(({ id, title, updated, agent }) => ({ id, title, updated, agent: agent ?? 'codex' })),
      selected: project?.selected ?? null,
      messages: chat?.messages.slice(-viewTail) ?? [],
      busy: !!activeTurn,
      ...(activeTurn && { replyPhase: activeTurn.phase }),
      ...(pendingReceipt && (!pendingReceipt.scope || sameChatScope(active, pendingReceipt.scope)) ?
        { receipt: { id: pendingReceipt.id, error: pendingReceipt.error } } : {}),
    });
    if (dirty) {
      dirty = false;
      await persist();
    } else await saveQueue;
    if (closing || directory !== native?.directory || view.session !== session ||
      view.bridgeId !== native.marker.bridgeId || (view.scope || active) && !sameChatScope(view.scope, active)) return;
    view.updated = Date.now();
    const messages = trimViewMessages(view);
    if (!messages) return;
    view.messages = messages;
    await atomicWrite(join(directory, CHAT_VIEW), view);
    lastPublish = Date.now();
  }

  function publish() {
    if (closing || failure) return publishing;
    publishAgain = true;
    publishing ??= (async () => {
      do {
        publishAgain = false;
        await writeView();
      } while (publishAgain && !closing);
    })().catch(error => { failure = error; }).finally(() => { publishing = undefined; });
    return publishing;
  }

  function scheduleStreamPublish(immediate) {
    if (closing || signal.aborted || failure) return;
    if (streamTimer !== undefined) {
      if (!immediate) return;
      clearTimeout(streamTimer);
    }
    streamTimer = setTimeout(() => {
      streamTimer = undefined;
      void publish();
    }, immediate ? 0 : streamIntervalMs);
  }

  try {
    while (!signal.aborted && !failure) {
      probe(providers.codex);
      if (state.claudeEnabled) probe(providers.claude);
      const requestDirectory = native?.directory;
      const names = requestDirectory ? await acceptSends(requestDirectory, await requestNames(requestDirectory)) : [];
      if (Date.now() >= readAfter || (names.length && !offlineAt)) {
        let acceptanceVerifiedAt;
        let heartbeatVerified = false;
        try {
          const prepared = await prepareBridge(location);
          const heartbeat = await readPrivateJson(join(dirname(prepared.directory), 'mcp-host.json'), 4096);
          if (typeof heartbeat.session !== 'string' || Date.now() - heartbeat.heartbeatAt > 4500)
            throw new Error('Premiere is no longer responding.');
          heartbeatVerified = true;
          if (!native || prepared.directory !== native.directory) {
            native = {
              ...prepared,
              bridge: new FileBridge(prepared.directory, { timeoutMs: hostTimeoutMs }),
              snapshotBridge: new FileBridge(prepared.directory, { timeoutMs: snapshotTimeoutMs }),
            };
          }
          native.marker = prepared.marker;
          if (session !== heartbeat.session) {
            task?.controller.abort();
            active = undefined;
            observedAt = 0;
            session = heartbeat.session;
            pendingReceipt = undefined;
          }
          // The snapshot already checks project identity before and after its reads.
          // Keep checking the heartbeat, but avoid competing for the same UXP poll.
          if (names.length || task?.phase !== 'reading-project' || task.controller.signal.aborted) {
            const { result, error, verifiedAt } = await observeProject(native.directory);
            if (error) throw error;
            acceptanceVerifiedAt = verifiedAt;
            const scope = projectScope(result.project);
            if (task && !sameChatScope(scope, task.expected)) {
              const transition = task.lease && await readPrivateJson(transitionPath(stateDir, task.lease), 4096).catch(() => null);
              if (task && (!transition || transition.lease !== task.lease)) task.controller.abort();
            }
            if (!sameChatScope(active, scope)) lastPublish = 0;
            active = scope;
          }
          observedAt = Date.now();
          offlineAt = 0;
        } catch (error) {
          offlineAt ||= Date.now();
          // Before dispatch, an occupied turn rereads its full context. A slow
          // project probe alone need not discard it while the host is still alive.
          const waitingOnCodex = task?.phase === 'waiting-for-codex' && heartbeatVerified &&
            transientSnapshotErrors.has(error?.code);
          if (!waitingOnCodex && Date.now() - observedAt > 5000) task?.controller.abort();
        }
        readAfter = Date.now() + 1100;
        // The project read also verifies the batch already present when it began.
        if (!signal.aborted && !failure && acceptanceVerifiedAt !== undefined && names.length && requestDirectory === native.directory) {
          if (await currentRequestSession(native.directory))
            await readRequests(native.directory, native.marker, names, acceptanceVerifiedAt);
        }
      }
      if (native && session && Date.now() - lastPublish >= 1000) await publish();
      await sleep(requestPollMs, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  } catch (error) { failure = error; }
  finally {
    closing = true;
    clearTimeout(streamTimer);
    task?.controller.abort();
    codex.close();
    claude?.close();
    if (codex.premiereTools) await removeLease();
    await backupOperation?.done;
    await publishing;
    restoreChatState(state);
    await persist();
  }
  if (failure) throw failure;
}

if (process.argv[1] && new URL(import.meta.url).pathname === new URL('file://' + process.argv[1]).pathname) {
  const [stateDir, executable] = process.argv.slice(2);
  if (!stateDir || !executable) throw new Error('Usage: node mcp/chat-service.mjs STATE_DIRECTORY CODEX_EXECUTABLE');
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  const codex = new ChatCodex(executable, stateDir, { premiereTools: true });
  const claude = new ChatClaude(null, stateDir);
  await runChatService({ stateDir, codex, claude, signal: controller.signal });
}
