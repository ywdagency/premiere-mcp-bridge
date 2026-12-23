import { BridgeError } from './bridge-protocol';

// The plugin holds Adobe fullAccess; these rules are what keeps it inside one project folder.
const PROJECT_FILES_DIR = /^project[-_ ]?files$/i;
const PERSONAL_DIRS = new Set(['desktop', 'documents', 'downloads', 'movies', 'music', 'pictures', 'videos', 'library', 'public']);

const unavailable = (message: string) => new BridgeError('PROJECT_FOLDER_UNAVAILABLE', message);

function normalize(nativePath: string): string {
  return nativePath
    .replace(/\\/g, '/')
    .replace(/^\/\/\?\/UNC\//i, '//')
    .replace(/^\/\/\?\//, '')
    .replace(/(?!^)\/{2,}/g, '/')
    .replace(/(.)\/$/, '$1');
}

/** True for locations that hold far more than one project. */
function tooBroad(parts: string[], unc: boolean, drive: boolean): boolean {
  if (unc) return parts.length < 3; // server, share
  let rest = parts.map((part) => part.toLowerCase());
  if (drive) rest = rest.slice(1);
  else if (rest[0] === 'volumes') return rest.length < 3;
  if (!rest.length) return true;
  if (rest[0] !== 'users' && rest[0] !== 'home') return false;
  if (rest.length < 3) return true;
  const [, , first, second] = rest;
  if (rest.length === 3) return PERSONAL_DIRS.has(first) || /^(onedrive|dropbox)( - .*)?$/.test(first);
  if (first !== 'library' || (second !== 'cloudstorage' && second !== 'mobile documents')) return false;
  // A provider folder, iCloud Drive or a whole "My Drive" is shared storage, not a project.
  return rest.length <= 5 || (rest.length === 6 && (rest[5] === 'my drive' || rest[5] === 'shared drives'));
}

/**
 * Derive the file root from the open project: the folder holding the .prproj,
 * or its parent when that folder is a dedicated "project-files" folder.
 */
export function projectRoot(projectPath: unknown): string {
  if (typeof projectPath !== 'string' || !projectPath || projectPath.length > 4096 || projectPath.includes('\0'))
    throw unavailable('Open a saved Premiere project first. File access follows its folder.');
  const path = normalize(projectPath);
  const unc = path.startsWith('//');
  const drive = /^[a-z]:\//i.test(path);
  if (!unc && !drive && !path.startsWith('/')) throw unavailable('The open project has no absolute path. Save it first.');
  const parts = path.split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..') || !/\.prproj$/i.test(parts[parts.length - 1] ?? ''))
    throw unavailable('The open project has no usable saved .prproj path.');
  parts.pop();
  if (parts.length && PROJECT_FILES_DIR.test(parts[parts.length - 1])) parts.pop();
  if (tooBroad(parts, unc, drive))
    throw unavailable('The project is saved directly in a shared location. Move it into its own project folder.');
  return (unc ? '//' : drive ? '' : '/') + parts.join('/');
}

export interface FolderResolver<T> {
  getEntryWithUrl(url: string): Promise<T>;
}

/** Open the derived root without a picker and verify the host returned that exact folder. */
export async function openProjectFolder<T extends { isFolder?: boolean; nativePath: string }>(
  fs: FolderResolver<T>,
  projectPath: unknown,
): Promise<T> {
  const root = projectRoot(projectPath);
  const prefix = /^[a-z]:/i.test(root) ? 'file:/' : 'file:';
  const encoded = root.split('/').map((part) => (/^[a-z]:$/i.test(part) ? part : encodeURIComponent(part))).join('/');
  const windows = !root.startsWith('/') || root.startsWith('//');
  const comparable = (value: string) => {
    const result = normalize(value).normalize('NFC');
    return windows ? result.toLowerCase() : result;
  };
  // Hosts differ on whether the URL path is literal or percent-encoded.
  for (const url of [prefix + root, prefix + encoded]) {
    try {
      const entry = await fs.getEntryWithUrl(url);
      if (entry?.isFolder && comparable(entry.nativePath) === comparable(root)) return entry;
    } catch {
      /* Try the other URL form; report one bounded error below. */
    }
  }
  throw unavailable('The open project folder could not be accessed.');
}
