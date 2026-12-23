import type * as Premiere from '@adobe/premierepro';
import { BridgeError } from './bridge-protocol';
import { UxpBridge, UxpFile, UxpFolder } from './uxp-bridge';
import { AutoConnection } from './auto-connection';
import { PremiereApi } from './api-runtime';
import { PremiereControl } from './premiere-control';
import { PLUGIN_VERSION } from './identity';
import { describeFileAccess } from './file-access';
import { openProjectFolder } from './project-root';

declare function require(name: string): any;
interface ProjectFolder extends UxpFolder {
  name: string;
  nativePath: string;
  isFolder: boolean;
}
interface MediaEntry extends UxpFile {
  getMetadata(): Promise<{ size: number }>;
  nativePath: string;
  isFolder: boolean;
  getEntries(): Promise<MediaEntry[]>;
}
const ppro = require('premierepro') as Premiere.premierepro;
const { entrypoints, storage, host, versions } = require('uxp');
const fs = storage.localFileSystem;
let connected = false;
let connectionEnabled = true;
let restarting = false;
let activityText = 'Starting…';
let connectionGeneration = 0;
let connectionError = '';
let working = '';
let workingTimer: ReturnType<typeof setTimeout> | undefined;
const mediaExtension =
  /\.(mp4|mov|mxf|avi|mkv|webm|mp3|wav|aif|aiff|flac|m4a|aac|jpg|jpeg|png|tif|tiff|webp|bmp|psd)$/i;
// Drop the folder token saved by releases that used a folder picker.
try { if (typeof localStorage !== 'undefined') localStorage.removeItem('premiere-mcp-media-folder'); } catch { /* Optional storage. */ }

function render(): void {
  const strip = document.getElementById('bridge-status');
  const label = document.getElementById('bridge-status-label');
  if (!strip || !label) return;
  const [state, text] = !connectionEnabled ? ['offline', 'Stopped']
    : connectionError ? ['offline', connectionError]
      : restarting ? ['pending', activityText]
        : !connected ? ['pending', 'Waiting for agent']
          : working ? ['working', working] : ['connected', 'Connected'];
  if (strip.getAttribute('data-state') !== state) strip.setAttribute('data-state', state);
  if (label.textContent !== text) label.textContent = text;
  strip.setAttribute('title', `Premiere MCP Bridge ${PLUGIN_VERSION}`);
}
// Commands often finish within milliseconds; keep the label long enough to read.
function showActivity(command: { readOnly: boolean } | undefined): void {
  if (workingTimer !== undefined) clearTimeout(workingTimer);
  workingTimer = undefined;
  if (command) working = command.readOnly ? 'Reading project…' : 'Editing…';
  else workingTimer = setTimeout(() => { working = ''; workingTimer = undefined; render(); }, 1500);
  render();
}
function report(_message: string, failed = false): void {
  if (failed) {
    connectionError = 'No connection. Use Reload in the plugin menu.';
    auto.lost();
    connected = false;
  }
  render();
}
async function resolveMedia(paths: string[]): Promise<string[]> {
  if (paths.some((path) => !mediaExtension.test(path)))
    throw new BridgeError(
      'MEDIA_TYPE_NOT_ALLOWED',
      'Only supported media file extensions may be imported.',
    );
  return Promise.all(paths.map((path) => resolveApiPath(path, 'read')));
}
async function projectFolder(): Promise<ProjectFolder> {
  const project = await ppro.Project.getActiveProject();
  const requested = bridge.requestProjectId;
  if (requested && project?.guid.toString() !== requested)
    throw new BridgeError('ACTIVE_CONTEXT_CHANGED', 'The requested project is no longer active.');
  return openProjectFolder<ProjectFolder>(fs, project?.path);
}
async function resolveApiPath(
  relative: string,
  mode: 'read' | 'write' | 'directory',
): Promise<string> {
  return (await resolveProjectPath(relative, mode)).nativePath;
}
async function resolveProjectPath(
  relative: string,
  mode: 'read' | 'write' | 'directory',
): Promise<{ nativePath: string; root: ProjectFolder }> {
  const rootDirectory = relative === '.' && mode === 'directory';
  if (
    !rootDirectory &&
    (!relative ||
      relative.length > 1024 ||
      relative.includes('\\') ||
      relative.split('/').some(
        (part) => !part || part === '.' || part === '..' || part.includes(':') || part.includes(String.fromCharCode(0)),
      ))
  )
    throw new BridgeError(
      'INVALID_API_ARGUMENT',
      'Paths must be relative inside the project folder, without traversal.',
    );
  if (!connected || !connectionEnabled)
    throw new BridgeError('WRITES_DISABLED', 'Launch Premiere MCP Bridge first.');
  const root = await projectFolder();
  // Bind before asynchronous Entry traversal so a late result cannot join another request.
  const authorize = bridge.fileAuthorization(root.nativePath, relative, mode);
  const granted = async () => ({ nativePath: await authorize(), root });
  if (rootDirectory) return granted();
  const parts = relative.split('/');
  const base = root.nativePath.replace(/\\/g, '/').replace(/\/$/, '');
  let folder = root as unknown as MediaEntry;
  for (let i = 0; i < parts.length; i++) {
    const entry = (await folder.getEntries()).find((v) => v.name === parts[i]);
    const last = i === parts.length - 1;
    if (last && mode === 'write') {
      if (entry)
        throw new BridgeError(
          'OUTPUT_EXISTS',
          'Output already exists; overwriting is not allowed.',
        );
      return granted();
    }
    if (!entry)
      throw new BridgeError('FILE_NOT_FOUND', 'The requested entry does not exist in the project folder.');
    const native = entry.nativePath.replace(/\\/g, '/');
    if (!native.startsWith(base + '/'))
      throw new BridgeError(
        'MEDIA_OUTSIDE_GRANT',
        'The resolved entry is outside the project folder.',
      );
    if (
      (!last && !entry.isFolder) ||
      (last && (mode === 'directory' ? !entry.isFolder : !entry.isFile))
    )
      throw new BridgeError(
        'INVALID_API_ARGUMENT',
        'The entry in the project folder has the wrong file/folder type.',
      );
    if (last) return granted();
    folder = entry;
  }
  throw new BridgeError('INVALID_API_ARGUMENT', 'Invalid project path.');
}
async function readApiText(relative: string): Promise<string> {
  const { root } = await resolveProjectPath(relative, 'read');
  let entry = root as unknown as MediaEntry;
  for (const part of relative.split('/'))
    entry = (await entry.getEntries()).find((v) => v.name === part)!;
  const stats = await entry.getMetadata();
  if (typeof stats.size !== 'number' || stats.size > 1048576)
    throw new BridgeError('TEXT_FILE_TOO_LARGE', 'Text inputs are limited to 1 MiB.');
  const text = await entry.read();
  if (typeof text !== 'string' || text.includes(String.fromCharCode(0)))
    throw new BridgeError('INVALID_TEXT_FILE', 'Expected UTF-8 text without NUL.');
  return text;
}
const control = new PremiereControl({
  getActiveProject: () => ppro.Project.getActiveProject(),
  tickTime: (ticks) => ppro.TickTime.createWithTicks(ticks),
  clipType: ppro.Constants.TrackItemType.CLIP,
  writesEnabled: () => connected && connectionEnabled,
  projectItem: (item) => ppro.ProjectItem.cast(item),
  resolveMedia,
});
const api = new PremiereApi(
  {
    module: ppro,
    version: host.version,
    getActiveProject: () => ppro.Project.getActiveProject(),
    writesEnabled: () => connected && connectionEnabled,
    path: resolveApiPath,
    readText: readApiText,
  },
);
const bridge = new UxpBridge(
  {
    getActiveProject: () => ppro.Project.getActiveProject(),
    name: host.name,
    version: host.version,
    uxpVersion: versions.uxp,
    getFileAccess: async (includePath) => {
      try {
        return describeFileAccess(await projectFolder(), includePath);
      } catch (error) {
        return describeFileAccess(undefined, false, error);
      }
    },
    clipConstants: {
      clipType: ppro.Constants.TrackItemType.CLIP,
      displayFormats: ppro.Constants.VideoDisplayFormatType,
    },
  },
  report,
  control,
  api,
  showActivity,
);

const auto = new AutoConnection(
  () => fs.getDataFolder(),
  bridge,
  { name: host.name, version: host.version },
  (ready, message, failed) => {
    connected = ready;
    if (ready) connectionError = '';
    report(message, failed);
  },
);
async function connect(): Promise<void> {
  await startBridge('Starting…');
}
async function reloadBridge(): Promise<void> {
  await startBridge('Reloading…');
}
async function startBridge(activity: string): Promise<void> {
  const generation = ++connectionGeneration;
  connectionEnabled = true;
  connected = false;
  auto.stop();
  restarting = true;
  working = '';
  activityText = activity;
  connectionError = '';
  render();
  try {
    await auto.start();
  } finally {
    if (generation === connectionGeneration) {
      restarting = false;
      render();
    }
  }
}
function disconnect(): void {
  connectionGeneration++;
  auto.stop();
  connectionEnabled = false;
  connected = false;
  restarting = false;
  connectionError = '';
  render();
}
entrypoints.setup({
  plugin: {
    create() {
      void connect();
    },
    destroy() {
      if (workingTimer !== undefined) clearTimeout(workingTimer);
      connectionGeneration++;
      connectionEnabled = false;
      connected = false;
      api.dispose();
      auto.stop();
    },
  },
  commands: {
    connectReadOnlyMcp: connect,
    disconnectReadOnlyMcp: disconnect,
    reloadBridge,
  },
  panels: { premiereAutoEditorPanel: { create: render, show: render } },
});
