import { BridgeError } from './bridge-protocol';

export interface FileAccessFolder {
  readonly name: string;
  readonly nativePath: string;
}

/** Describe the folder of the open project; never prompts or enumerates. */
export function describeFileAccess(
  folder: FileAccessFolder | undefined,
  includePath = false,
  unavailable?: unknown,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    granted: !!folder,
    source: 'active-project',
    pathIncluded: !!folder && includePath,
    validation: 'Follows the open project; each file operation still validates its Entry and Node broker authorization.',
  };
  if (!folder) {
    // Only bridge-authored messages are echoed: host errors can contain private paths.
    result.reason = unavailable instanceof BridgeError
      ? unavailable.message
      : 'Open a saved Premiere project first. File access follows its folder.';
    return result;
  }
  const info: Record<string, unknown> = { name: folder.name.slice(0, 256) };
  if (includePath) {
    const path = folder.nativePath;
    if (typeof path !== 'string' || !path || path.length > 4096 || path.includes(String.fromCharCode(0)))
      throw new BridgeError('FILE_ACCESS_UNAVAILABLE', 'The project folder path could not be reported safely.');
    info.nativePath = path;
  }
  result.folder = info;
  return result;
}
