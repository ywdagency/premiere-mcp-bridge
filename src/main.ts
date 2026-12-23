import type * as Premiere from '@adobe/premierepro';
import { BridgeError } from './bridge-protocol';
import { UxpBridge, UxpFile, UxpFolder } from './uxp-bridge';
import { AutoConnection } from './auto-connection';
import { PremiereApi } from './api-runtime';
import { PremiereControl } from './premiere-control';
import { PLUGIN_VERSION } from './identity';
import { describeFileAccess } from './file-access';
import { openProjectFolder } from './project-root';
import { ProjectChatPanel, ChatFolder } from './project-chat';
import { UpdateChecker } from './updates';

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
const { entrypoints, storage, host, versions, shell } = require('uxp');
const fs = storage.localFileSystem;
let connected = false;
let connectionEnabled = true;
let restarting = false;
let activityText = 'Starting…';
let wired = false;
let connectionGeneration = 0;
let connectionError = '';
let chatNotice = '';
const mediaExtension =
  /\.(mp4|mov|mxf|avi|mkv|webm|mp3|wav|aif|aiff|flac|m4a|aac|jpg|jpeg|png|tif|tiff|webp|bmp|psd)$/i;
let localPreferences: Storage | undefined;
try { if (typeof localStorage !== 'undefined') localPreferences = localStorage; } catch { /* Optional storage. */ }
// Drop the folder token saved by releases that used a folder picker.
try { localPreferences?.removeItem('premiere-mcp-media-folder'); } catch { /* Optional storage. */ }
const updates = new UpdateChecker({
  installedVersion: PLUGIN_VERSION, hostVersion: host.version, storage: localPreferences,
  fetcher: typeof fetch === 'function' ? fetch : undefined, onChange: render,
});
const projectChat = new ProjectChatPanel(
  async () => (await (await fs.getDataFolder()).getEntries()).find(
    (entry: { name: string; isFolder?: boolean }) => entry.name === 'mcp-bridge' && entry.isFolder,
  ) as ChatFolder | undefined,
  async () => {
    const project = await ppro.Project.getActiveProject();
    if (!project?.path) return undefined;
    const sequence = await project.getActiveSequence();
    return { id: project.guid.toString(), path: project.path, name: project.name, sequence: sequence?.name };
  },
  () => connected && connectionEnabled,
  () => auto.session,
  notice => {
    if (notice === chatNotice) return;
    chatNotice = notice;
    renderBridgeStatus();
  },
  localPreferences,
);
let openingVersion = false;
let versionOpenFailed = false;
const feedbackCleanup: Array<() => void> = [];

function renderBridgeStatus(): void {
  const strip = document.getElementById('chat-bridge-status');
  const label = document.getElementById('chat-bridge-status-label');
  if (!strip || !label) return;
  const state = !connectionEnabled || connectionError ? 'offline'
    : restarting || !connected || chatNotice ? 'pending' : 'connected';
  const text = !connectionEnabled ? 'Bridge stopped'
    : connectionError || (restarting ? activityText : !connected ? 'Waiting for agent'
      : chatNotice ? 'Bridge connected. ' + chatNotice : 'Bridge connected');
  if (strip.getAttribute('data-state') !== state) strip.setAttribute('data-state', state);
  if (label.textContent !== text) label.textContent = text;
}

function render(): void {
  const connection = document.getElementById('toggle-connection');
  if (connection) {
    connection.textContent = connectionEnabled ? 'Stop' : 'Launch';
    const label = document.getElementById('connection-label');
    if (label) label.textContent = connection.textContent;
    const control = document.getElementById('connection-control');
    if (control) control.className = connectionEnabled ? 'action stop' : 'action launch';
    const hint = connectionEnabled ? 'Pause the agent connection.' : 'Resume the agent connection.';
    connection.setAttribute('title', hint);
    connection.setAttribute('aria-label', `${connection.textContent}. ${hint}`);
  }
  const reload = document.getElementById('reload-bridge') as HTMLButtonElement | null;
  if (reload) {
    reload.disabled = restarting;
    reload.setAttribute('aria-busy', String(restarting));
    reload.setAttribute('title', 'Restart the bridge connection. Premiere stays open.');
  }
  const reloadControl = document.getElementById('reload-control');
  if (reloadControl) reloadControl.className = restarting ? 'action reload disabled' : 'action reload';
  renderBridgeStatus();
  const version = document.getElementById('plugin-version');
  if (version) {
    const indicator = updates.indicator;
    version.textContent = openingVersion ? 'Opening…' : versionOpenFailed ? 'Try again' : `v${PLUGIN_VERSION}`;
    version.setAttribute('aria-busy', String(openingVersion));
    version.setAttribute('data-open', versionOpenFailed ? 'error' : 'ready');
    version.setAttribute('data-update', indicator.state);
    version.setAttribute('href', indicator.url);
    const versionHint = versionOpenFailed ? 'Could not open GitHub. Click to try again.' : indicator.title;
    version.setAttribute('title', versionHint);
    version.setAttribute('aria-label', `Plugin version ${PLUGIN_VERSION}. ${versionHint}`);
  }
}
function report(_message: string, failed = false): void {
  if (failed) {
    connectionError = 'Connection unavailable. Press Reload.';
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
  control,
);
const bridge = new UxpBridge(
  {
    getActiveProject: () => ppro.Project.getActiveProject(),
    name: host.name,
    version: host.version,
    uxpVersion: versions.uxp,
    getUpdateStatus: () => updates.diagnostics,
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
function wire(): void {
  if (wired) {
    render();
    return;
  }
  wired = true;
  if (typeof document.createElement === 'function') projectChat.start();
  wireAction('toggle-connection', 'connection-control', () => {
    if (connectionEnabled) disconnect();
    else void connect();
  });
  wireAction('reload-bridge', 'reload-control', () => void reloadBridge(), () => !restarting);
  const bridgeStatus = document.getElementById('chat-bridge-status');
  const enableBridgeTooltip = () => bridgeStatus?.setAttribute('data-dismissed', 'false');
  bridgeStatus?.addEventListener('mouseenter', enableBridgeTooltip);
  bridgeStatus?.addEventListener('focus', enableBridgeTooltip);
  bridgeStatus?.addEventListener('keydown', event => {
    if (event.key === 'Escape') bridgeStatus.setAttribute('data-dismissed', 'true');
  });
  const version = document.getElementById('plugin-version');
  const versionFeedback = wireFeedback(version, version, () => !openingVersion);
  version?.addEventListener('click', event => {
    event.preventDefault();
    if (openingVersion) return;
    versionFeedback();
    void openVersion();
  });
  version?.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!openingVersion) { versionFeedback(); void openVersion(); }
    }
  });
  render();
}
async function openVersion(): Promise<void> {
  if (openingVersion) return;
  openingVersion = true;
  versionOpenFailed = false;
  render();
  const indicator = updates.indicator;
  try {
    const result = await shell.openExternal(indicator.url,
      indicator.state === 'neutral' ? 'Open the Premiere MCP Bridge repository in your browser.' : 'Open the Premiere MCP Bridge update release in your browser.');
    if (result !== '') throw new Error('Browser did not open.');
  } catch {
    versionOpenFailed = true;
  } finally { openingVersion = false; render(); }
}
// Style the opaque face explicitly: native UXP button skins sit underneath it.
function wireFeedback(button: HTMLElement | null, control: HTMLElement | null, enabled: () => boolean): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => control?.setAttribute('data-pressed', 'false');
  control?.addEventListener('mouseenter', () => control.setAttribute('data-hover', 'true'));
  control?.addEventListener('mouseleave', () => { control.setAttribute('data-hover', 'false'); release(); });
  control?.addEventListener('mousedown', event => {
    if (enabled() && (event.button === undefined || event.button === 0)) control.setAttribute('data-pressed', 'true');
  });
  control?.addEventListener('mouseup', release);
  control?.addEventListener('pointercancel', release);
  button?.addEventListener('focus', () => control?.setAttribute('data-focus', 'true'));
  button?.addEventListener('blur', () => { control?.setAttribute('data-focus', 'false'); release(); });
  button?.addEventListener('keydown', event => {
    if (enabled() && (event.key === 'Enter' || event.key === ' ')) control?.setAttribute('data-pressed', 'true');
    if (event.key === 'Escape') release();
  });
  button?.addEventListener('keyup', release);
  feedbackCleanup.push(() => { if (timer !== undefined) clearTimeout(timer); release(); control?.setAttribute('data-clicked', 'false'); });
  return () => {
    release();
    if (timer !== undefined) clearTimeout(timer);
    control?.setAttribute('data-clicked', 'true');
    timer = setTimeout(() => { timer = undefined; control?.setAttribute('data-clicked', 'false'); }, 180);
  };
}
function wireAction(buttonId: string, controlId: string, action: () => void, enabled = () => true): void {
  const button = document.getElementById(buttonId);
  const control = document.getElementById(controlId);
  const clicked = wireFeedback(button, control, enabled);
  const activate = () => {
    if (!enabled()) return;
    button?.focus?.();
    clicked();
    action();
  };
  control?.addEventListener('click', activate);
  button?.addEventListener('click', event => {
    event?.stopPropagation();
    activate();
  });
}
entrypoints.setup({
  plugin: {
    create() {
      updates.start();
      void connect();
    },
    destroy() {
      feedbackCleanup.forEach(cleanup => cleanup());
      updates.stop();
      projectChat.stop();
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
  panels: { premiereAutoEditorPanel: { create: wire, show: render } },
});
