import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, readPrivateJson } from './file-bridge.mjs';

const copyRecord = /^premiere-chat-copy-[a-f\d-]{36}\.json$/;
const backupRecord = /^premiere-chat-backup-[a-f\d-]{36}\.json$/;
const backupContentCommands = new Set([
  'delete_working_sequence', 'move_clip', 'trim_clip', 'authorize_sequence',
  'api_apply_actions', 'api_mutate', 'api_start_job',
  'add_clip', 'remove_clips', 'split_clips', 'cut_ranges',
  'set_clip_state', 'add_effect', 'remove_effect', 'set_effect_param',
  'remove_keyframes', 'add_transition', 'remove_transition', 'add_marker',
  'update_marker', 'remove_marker', 'set_track', 'set_sequence_range',
  'set_sequence_settings', 'insert_mogrt',
  'add_captions', 'set_graphic_text', 'animate_clip',
]);

export function scopeError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function transitionPath(stateDir, lease) {
  return join(stateDir, 'premiere-chat-transition-' + lease + '.json');
}

export async function retainChatBackup(stateDir, scope, operationId, backupId) {
  await atomicWrite(join(stateDir, 'premiere-chat-backup-' + operationId + '.json'), {
    projectId: scope.id, backupId,
  });
}

async function retainedBackups(stateDir, projectId) {
  const entries = (await readdir(stateDir)).filter(name => copyRecord.test(name) || backupRecord.test(name));
  const copies = await Promise.all(entries.map(name => readPrivateJson(join(stateDir, name), 8192).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })));
  return new Set(copies.filter(copy => copy && (!copy.projectId || copy.projectId === projectId))
    .map(copy => copy.backupId ?? copy.work?.backup?.id).filter(Boolean));
}

function collectHandles(value, visit) {
  if (Array.isArray(value)) {
    for (const entry of value) collectHandles(entry, visit);
  } else if (value && typeof value === 'object') {
    if (typeof value.$ref === 'string') visit(value.$ref, value.scope);
    for (const entry of Object.values(value)) collectHandles(entry, visit);
  }
}

function references(command, args) {
  const ids = new Set([args.target, args.targetBin, args.openOptions].filter(Boolean));
  if (command === 'api_release' || command === 'sequence_from_media')
    for (const id of args.handles ?? args.items ?? []) ids.add(id);
  if (command === 'render_batch')
    for (const { item } of args.items) ids.add(item);
  for (const action of args.actions ?? []) if (action.target) ids.add(action.target);
  const readDescriptors = value => {
    if (!value || typeof value !== 'object') return;
    if (typeof value.$ref === 'string') ids.add(value.$ref);
    if (Array.isArray(value.$selection)) for (const id of value.$selection) ids.add(id);
    for (const child of Object.values(value)) readDescriptors(child);
  };
  readDescriptors(args.parameters);
  readDescriptors(args.actions);
  return ids;
}

export function createChatNativeScope(stateDir) {
  const handles = new Map();
  const subscriptions = new Set();
  let identity;

  return {
    bind({ scope, session, bridgeId }) {
      const next = JSON.stringify([scope.id, scope.path, session, bridgeId]);
      if (next === identity) return;
      identity = next;
      handles.clear();
      subscriptions.clear();
    },
    async authorize(command, args, projectId) {
      const ids = references(command, args);
      for (const id of ids) {
        const owner = handles.get(id);
        if (!owner || (owner.projectId && owner.projectId !== projectId))
          throw scopeError('HANDLE_OUT_OF_SCOPE', 'Resolve this native handle again through the active Premiere chat.');
      }
      if (command === 'api_unsubscribe_events' && !subscriptions.has(args.subscriptionId))
        throw scopeError('SUBSCRIPTION_OUT_OF_SCOPE', 'Only subscriptions created by this chat connection can be removed.');
      if (backupContentCommands.has(command)) {
        const backups = await retainedBackups(stateDir, projectId);
        const timeline = command !== 'api_start_job' ||
          /^(SequenceUtils|Transcript)\b/.test(args.memberId);
        if (backups.has(args.sequenceId) ||
            timeline && [...ids].some(id => backups.has(handles.get(id).sequenceId) && !handles.get(id).ownedValue))
          throw scopeError('RETAINED_BACKUP_PROTECTED', 'This sequence is a retained backup. Use a separate working copy.');
      }
    },
    observe(command, args, result, projectId) {
      if (['api_get_job', 'get_sequences'].includes(command)) {
        const owner = command === 'api_get_job' ? result.scope?.projectId : result.projectId;
        if (owner !== projectId)
          throw scopeError('PREMIERE_CHANGED', 'This result belongs to a different project.');
      }
      if (command === 'api_subscribe_events') subscriptions.add(result.subscriptionId);
      if (command === 'api_unsubscribe_events' && result.removed) subscriptions.delete(args.subscriptionId);
      if (command === 'api_poll_events')
        return { ...result, events: result.events.filter(event => subscriptions.has(event.subscriptionId)) };
      if (command === 'api_release') for (const id of args.handles) handles.delete(id);
      collectHandles(result, (id, owner) => {
        if (!owner || typeof owner !== 'object') return;
        handles.set(id, owner);
        if (handles.size > 2000) handles.delete(handles.keys().next().value);
      });
      return result;
    },
  };
}
