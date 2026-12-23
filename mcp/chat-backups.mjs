import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readPrivateJson } from './file-bridge.mjs';
import { scopeError } from './chat-native-scope.mjs';

const copiesPattern = /^premiere-chat-copy-([a-f\d-]{36})\.json$/;
export const backupBinName = 'MCP Backups';

export async function readChatCopies(stateDir, scope, session) {
  const files = (await readdir(stateDir)).filter(name => copiesPattern.test(name));
  const copies = [];
  for (const name of files) {
    const copy = await readPrivateJson(join(stateDir, name), 8192).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (copy?.lease === copiesPattern.exec(name)[1] && copy.projectId === scope.id && copy.projectPath === scope.path &&
        copy.session === session && typeof copy.chatId === 'string' && typeof copy.sourceId === 'string' &&
        Number.isSafeInteger(copy.createdAt)) copies.push(copy);
  }
  return copies.sort((a, b) => b.createdAt - a.createdAt || b.lease.localeCompare(a.lease));
}

export function workingCopyFor(copies, chatId, sequenceId) {
  const records = copies.filter(copy => copy.chatId === chatId);
  const source = records.find(copy => copy.work?.id === sequenceId);
  return source ?? records.find(copy => copy.sourceId === sequenceId);
}

export async function placeBackup(call, verify, projectId, sourceItemId, backupItemId, inBin) {
  if (!sourceItemId || !backupItemId || sourceItemId === backupItemId)
    throw scopeError('BACKUP_PLACEMENT_UNVERIFIED', 'The original and backup Project panel items could not be verified.');
  let root;
  let source;
  let backup;
  let bin;
  let offset = 0;
  do {
    const page = await call('get_project_items', { projectId, offset, limit: 50 });
    if (page.projectId !== projectId) throw scopeError('PREMIERE_CHANGED', 'The active Premiere project changed.');
    root = page.rootBin.id;
    for (const item of page.items) {
      if (item.id === sourceItemId) source = item;
      if (item.id === backupItemId) backup = item;
      if (inBin && item.parentBinId === root && item.kind === 'bin' && item.name === backupBinName) {
        if (bin) throw scopeError('BACKUP_PLACEMENT_UNVERIFIED', 'More than one MCP Backups bin exists at the project root.');
        bin = item;
      }
    }
    const next = page.page.nextOffset;
    if (next !== null && (!Number.isInteger(next) || next <= offset))
      throw scopeError('BACKUP_PLACEMENT_UNVERIFIED', 'The Project panel inventory could not be completed.');
    offset = next;
  } while (offset !== null);
  if (!source?.parentBinId || !backup?.parentBinId)
    throw scopeError('BACKUP_PLACEMENT_UNVERIFIED', 'The original and backup bins could not be verified.');
  const organize = async action => {
    await verify();
    const result = await call('organize_project', { projectId, operationId: randomUUID(), actions: [action] });
    if (result.projectId !== projectId || result.verified !== true)
      throw scopeError('BACKUP_PLACEMENT_UNVERIFIED', 'Premiere could not verify the backup placement.');
    return result.results[0];
  };
  if (inBin && !bin) bin = await organize({ type: 'create_bin', parentBinId: root, name: backupBinName });
  const destinationBinId = inBin ? bin.id : source.parentBinId;
  if (backup.parentBinId !== destinationBinId)
    await organize({ type: 'move_item', itemId: backup.id, expectedParentBinId: backup.parentBinId, destinationBinId });
}

export function oldBackupIds(copies, capabilities, projectId, activeSequenceId) {
  const protectedIds = new Set([activeSequenceId, ...(capabilities.authorizedSequences ?? [])
    .filter(grant => grant.projectId === projectId).map(grant => grant.backupSequenceId)]);
  const current = new Set();
  for (const copy of copies) {
    const key = JSON.stringify([copy.chatId, copy.sourceId]);
    if (!current.has(key) || !copy.work || copy.work.id === activeSequenceId) protectedIds.add(copy.backupId);
    if (copy.work) current.add(key);
    // A later workflow may use an older copy as its explicit source.
    protectedIds.add(copy.sourceId);
    protectedIds.add(copy.work?.id);
  }
  const owned = new Set(capabilities.workingSequences.filter(item => item.projectId === projectId).map(item => item.id));
  return new Set(copies.map(copy => copy.backupId).filter(id => owned.has(id) && !protectedIds.has(id)));
}

export async function previewOldBackups(call, copies, scope, limit = 12) {
  const ids = oldBackupIds(copies, await call('get_capabilities'), scope.id, scope.sequenceId);
  const entries = [];
  let offset = 0;
  while (ids.size && entries.length < limit) {
    const result = await call('get_sequences', { offset, limit: 50 });
    if (result.projectId !== scope.id) throw scopeError('PREMIERE_CHANGED', 'The active Premiere project changed.');
    for (const sequence of result.sequences) {
      if (entries.length === limit) break;
      if (ids.delete(sequence.id)) entries.push({ id: sequence.id, name: sequence.name });
    }
    const next = result.page.nextOffset;
    if (next === null) break;
    if (!Number.isInteger(next) || next <= offset) throw scopeError('PREMIERE_CHANGED', 'The sequence list changed.');
    offset = next;
  }
  return entries;
}
