import { MARKER_FILE, parseMarker, utf8ByteLength, UUID_PATTERN } from './bridge-protocol';
import { renderChatMarkdown } from './chat-markdown';
import type { UxpFolder } from './uxp-bridge';

export const CHAT_VIEW = 'project-chat-view.json';
export const CHAT_REQUEST = /^project-chat-request-([0-9a-f-]{36})\.json$/;
export const CHAT_REQUEST_LIMIT = 128 * 1024;
export const CHAT_VIEW_LIMIT = 1024 * 1024;

export const CHAT_AGENTS = { codex: 'Codex', claude: 'Claude Code' } as const;
export type ChatAgent = keyof typeof CHAT_AGENTS;
export type AgentStatus = 'checking' | 'connected' | 'sign-in' | 'not-installed' | 'unavailable' | 'connecting';
type DisplayAgentStatus = AgentStatus | 'not-connected';

export interface ChatScope { id: string; path: string; name: string; sequence?: string }
export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  requestId?: string;
  contextClips?: number;
  contextFailure?: 'context-changed' | 'timeout' | 'read-failed';
  diagnostic?: 'sign-in' | 'reply-unavailable' | 'codex-thread-busy';
  status?: 'running' | 'interrupted' | 'failed' | 'complete';
}
export interface ChatChoice { id: string; title: string; updated: number; agent?: ChatAgent }
interface BackupCleanupView {
  status: 'checking' | 'preview' | 'empty' | 'removing' | 'removed' | 'changed' | 'references-unavailable' | 'failed';
  entries?: { id: string; name: string }[];
  token?: string;
  expiresAt?: number;
  removed?: number;
}
export interface ChatView {
  version: 1;
  bridgeId: string;
  session: string;
  scope: ChatScope | null;
  updated: number;
  online: boolean;
  reason?: string;
  preferences?: { agent: ChatAgent; claudeEnabled?: boolean; backupsInBin?: boolean; status: Record<ChatAgent, AgentStatus> };
  agent?: ChatAgent;
  workSequence?: string;
  backupCleanup?: BackupCleanupView | null;
  conversations: ChatChoice[];
  selected: string | null;
  messages: ChatMessage[];
  busy: boolean;
  replyPhase?: 'reading-project' | 'preparing-reply' | 'waiting-for-codex' | 'streaming';
  receipt?: { id: string; error?: string };
}
export interface ChatRequest {
  version: 1;
  id: string;
  bridgeId: string;
  session: string;
  scope?: Pick<ChatScope, 'path' | 'id'>;
  expiresAt: number;
  action: 'new' | 'select' | 'send' | 'retry' | 'stop' | 'connect-agent' | 'choose-agent' |
    'set-backup-folder' | 'preview-backups' | 'cleanup-backups';
  agent?: ChatAgent;
  chatId?: string;
  text?: string;
  retryOf?: string;
  backupsInBin?: boolean;
  cleanupToken?: string;
}

export function sameChatScope(a: Pick<ChatScope, 'id' | 'path'> | null | undefined,
  b: Pick<ChatScope, 'id' | 'path'> | null | undefined): boolean {
  return !!a && !!b && !!a.path && a.id === b.id && a.path === b.path;
}

export function parseChatRequest(raw: unknown, id: string, bridgeId: string, session: string, now: number): ChatRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as ChatRequest;
  if (r.version !== 1 || !UUID_PATTERN.test(id) || r.id !== id || r.bridgeId !== bridgeId || r.session !== session ||
    !Number.isSafeInteger(r.expiresAt) || r.expiresAt < now || r.expiresAt > now + 30000) return null;
  if (r.action !== 'retry' && r.retryOf !== undefined ||
      r.action !== 'set-backup-folder' && r.backupsInBin !== undefined ||
      r.action !== 'cleanup-backups' && r.cleanupToken !== undefined) return null;
  if (r.action === 'set-backup-folder') {
    return typeof r.backupsInBin === 'boolean' && r.scope === undefined && r.text === undefined &&
      r.chatId === undefined && r.agent === undefined ? r : null;
  }
  if (r.action === 'connect-agent' || r.action === 'choose-agent') {
    return (r.agent === 'codex' || r.agent === 'claude') && r.scope === undefined &&
      r.text === undefined && r.chatId === undefined ? r : null;
  }
  if (r.agent !== undefined || !r.scope || typeof r.scope.path !== 'string' || r.scope.path.length > 4096 ||
    !r.scope.path || /[\u0000]/.test(r.scope.path) ||
    typeof r.scope.id !== 'string' || !r.scope.id || r.scope.id.length > 128) return null;
  if (r.action === 'preview-backups' || r.action === 'cleanup-backups')
    return r.text === undefined && r.chatId === undefined && (r.action === 'preview-backups' ||
      typeof r.cleanupToken === 'string' && UUID_PATTERN.test(r.cleanupToken)) ? r : null;
  if (r.action === 'new' && r.chatId === undefined && r.text === undefined) return r;
  if (r.action === 'send' && typeof r.text === 'string' && r.text.trim() &&
    utf8ByteLength(r.text) <= 12000 &&
    (r.chatId === undefined || typeof r.chatId === 'string' && UUID_PATTERN.test(r.chatId))) return r;
  if (r.action === 'retry' && typeof r.chatId === 'string' && UUID_PATTERN.test(r.chatId) &&
    typeof r.retryOf === 'string' && UUID_PATTERN.test(r.retryOf) && r.retryOf !== r.id && r.text === undefined) return r;
  if ((r.action === 'select' || r.action === 'stop') && typeof r.chatId === 'string' &&
    UUID_PATTERN.test(r.chatId) && r.text === undefined) return r;
  return null;
}

export function retryableMessage(messages: ChatMessage[]): ChatMessage | undefined {
  const prompt = messages[messages.length - 2];
  const reply = messages[messages.length - 1];
  if (reply?.role === 'assistant' && reply.status === 'failed' && reply.diagnostic === 'codex-thread-busy' &&
    reply.text === '' && prompt?.role === 'user' && typeof prompt.requestId === 'string' &&
    UUID_PATTERN.test(prompt.requestId) && typeof prompt.text === 'string' && prompt.text.trim() &&
    utf8ByteLength(prompt.text) <= 12000) return prompt;
}

const MIN_COMPOSER_HEIGHT = 32;
const MAX_COMPOSER_HEIGHT = 152;
const COMPOSER_LINE_HEIGHT = 18;
const ENTER_TO_SEND_KEY = 'premiere-mcp-chat-enter-to-send';

export function isChatSendShortcut(event: Pick<KeyboardEvent,
  'key' | 'keyCode' | 'defaultPrevented' | 'isComposing' | 'altKey' | 'shiftKey' | 'metaKey' | 'ctrlKey'>,
  enterToSend: boolean): boolean {
  if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
    event.shiftKey || event.altKey) return false;
  return event.metaKey || event.ctrlKey || enterToSend;
}

export function composerHeight(text: string, width: number, measured: number): number {
  const lines = text.split('\n');
  const readableWidth = Math.max(12, Math.floor(width / 6.8));
  const fallbackLines = lines.reduce((count, line) =>
    count + Math.max(1, Math.ceil(Array.from(line).length / readableWidth)), 0);
  const measuredHeight = Number.isFinite(measured) && measured > MIN_COMPOSER_HEIGHT
    ? Math.max(measured, lines.length * COMPOSER_LINE_HEIGHT)
    : fallbackLines * COMPOSER_LINE_HEIGHT;
  return Math.max(MIN_COMPOSER_HEIGHT, Math.min(MAX_COMPOSER_HEIGHT, Math.ceil(measuredHeight)));
}

const legacyReplyDiagnostic = new Set([
  'The project or Codex became unavailable. Try a new message after reconnecting.',
  'Reconnect Codex in Settings.',
  'Reconnect Claude Code in Settings.',
]);

export function conversationText(message: ChatMessage): string {
  if ((message.role !== 'user' && message.role !== 'assistant') || typeof message.text !== 'string' || !message.text.trim()) return '';
  if (message.role === 'assistant' && message.status === 'failed' &&
    legacyReplyDiagnostic.has(message.text)) return '';
  return message.text;
}

function replyDiagnostic(message: ChatMessage | undefined, agent: ChatAgent): string {
  if (message?.role !== 'assistant') return '';
  if (message.status === 'interrupted') return 'Agent reply interrupted.';
  if (message.status !== 'failed') return '';
  if (message.diagnostic === 'codex-thread-busy') return 'Codex is using this session elsewhere. The message is saved.';
  if (message.contextFailure === 'context-changed') return 'The active project or sequence changed while reading it.';
  if (message.contextFailure === 'timeout') return 'Premiere did not return the project context in time.';
  if (message.contextFailure === 'read-failed') return 'The project context could not be read from Premiere.';
  if (message.diagnostic === 'sign-in' || message.text === 'Reconnect ' + CHAT_AGENTS[agent] + ' in Settings.')
    return 'Reconnect ' + CHAT_AGENTS[agent] + ' in Settings.';
  return 'Agent reply unavailable. Try again after reconnecting.';
}

export interface ChatFolder extends UxpFolder { isFolder?: boolean }

type DisplayMessage = Pick<ChatMessage, 'role' | 'text'>;
interface PendingSend { id: string; text: string; draft: string; created: number; chatId?: string }

export class ProjectChatPanel {
  private timer?: ReturnType<typeof setTimeout>;
  private active = false;
  private scope?: ChatScope;
  private view?: ChatView;
  private serviceView?: ChatView;
  private settingsOpen = false;
  private folder?: ChatFolder;
  private dismissedBackupToken?: string;
  private renderedBackupToken?: string;
  private backupError = '';
  private pending?: { id: string; action: ChatRequest['action']; created: number; settings: boolean };
  private pendingSends = new Map<string, PendingSend>();
  private renderedTranscript?: { key: string; messages: DisplayMessage[]; lastBody?: HTMLElement };
  private renderedHistory = '';
  private composerLayout?: { value: string; width: number };
  private drafts = new Map<string, string>();
  private error = '';
  private bridgeId?: string;
  private session?: string;
  private enterToSend = true;
  private readonly element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

  constructor(
    private readonly getFolder: () => Promise<ChatFolder | undefined>,
    private readonly project: () => Promise<ChatScope | undefined>,
    private readonly connected: () => boolean,
    private readonly hostSession: () => string,
    private readonly reportNotice: (notice: string) => void,
    private readonly preferences?: Pick<Storage, 'getItem' | 'setItem'>,
  ) {}

  start(): void {
    if (this.active || !this.element('project-chat')) return;
    this.active = true;
    this.wireControl('chat-title', () => {
      const menu = this.element('chat-history');
      const open = this.element('chat-title').getAttribute('aria-expanded') !== 'true';
      menu.style.display = open ? 'block' : 'none';
      this.element('chat-title').setAttribute('aria-expanded', String(open));
      if (open) (menu.querySelector<HTMLButtonElement>('button[aria-current="true"]') ??
        menu.querySelector<HTMLButtonElement>('button'))?.focus();
    });
    this.wireControl('bridge-menu', () => this.showSettings(!this.settingsOpen));
    this.wireControl('chat-settings-back', () => this.showSettings(false));
    (Object.keys(CHAT_AGENTS) as ChatAgent[]).forEach(agent => {
      this.wireControl('chat-agent-reconnect-' + agent, () =>
        void this.action('connect-agent', undefined, undefined, agent));
      this.wireControl('chat-agent-action-' + agent, () => {
        const status = this.agentStatus(agent);
        if (status === 'connected') void this.action('choose-agent', undefined, undefined, agent);
        else if (status === 'not-connected' || status === 'sign-in' || status === 'unavailable')
          void this.action('connect-agent', undefined, undefined, agent);
      });
    });
    this.wireControl('chat-new', () => {
      if (this.settingsOpen) this.showSettings(false);
      if (this.view?.messages.length) void this.action('new');
    });
    const input = this.element<HTMLTextAreaElement>('chat-input');
    const sendButton = this.element<HTMLButtonElement>('chat-send');
    this.bindControl(sendButton, () => void this.submit());
    sendButton.parentElement?.addEventListener('mousedown', (event: MouseEvent) => {
      if (event.button === 0 && document.activeElement === input && !sendButton.disabled)
        event.preventDefault();
    });
    const sendOnEnter = this.element<HTMLButtonElement>('chat-enter-to-send');
    try { this.enterToSend = this.preferences?.getItem(ENTER_TO_SEND_KEY) !== 'false'; } catch { /* Optional storage. */ }
    this.renderKeyboardPreference();
    sendOnEnter.addEventListener('click', () => {
      this.enterToSend = !this.enterToSend;
      try { this.preferences?.setItem(ENTER_TO_SEND_KEY, String(this.enterToSend)); } catch { /* Keep the session choice. */ }
      this.renderKeyboardPreference();
    });
    this.element<HTMLButtonElement>('chat-backup-folder').addEventListener('click', () => {
      const stored = this.serviceView?.preferences?.backupsInBin;
      if (typeof stored === 'boolean')
        void this.action('set-backup-folder', undefined, undefined, undefined, undefined, { backupsInBin: !stored });
    });
    this.wireControl('chat-backup-preview', () => void this.action('preview-backups'));
    this.wireControl('chat-backup-cancel', () => {
      this.dismissedBackupToken = this.view?.backupCleanup?.token;
      this.controls();
    });
    this.wireControl('chat-backup-confirm', () => {
      const plan = this.currentBackupPlan();
      if (plan) void this.action('cleanup-backups', undefined, undefined, undefined, undefined, { cleanupToken: plan.token });
    });
    this.wireControl('chat-retry', () => {
      const prompt = this.view?.agent === 'codex' ? retryableMessage(this.view.messages) : undefined;
      if (prompt) void this.action('retry', undefined, undefined, undefined, prompt.requestId);
    });
    input.addEventListener('input', () => this.controls());
    input.addEventListener('keydown', (event: KeyboardEvent) => {
      if (!isChatSendShortcut(event, this.enterToSend)) return;
      event.preventDefault();
      if (!event.repeat && !this.view?.busy) void this.submit();
    });
    this.element('project-chat').addEventListener('click', () => this.closeHistory());
    this.element('chat-title').parentElement?.parentElement?.addEventListener('keydown', (event: KeyboardEvent) => {
      const title = this.element<HTMLButtonElement>('chat-title');
      if (event.key !== 'Escape' || title.getAttribute('aria-expanded') !== 'true') return;
      this.closeHistory();
      title.focus();
    });
    void this.poll();
  }

  stop(): void {
    this.active = false;
    if (this.timer !== undefined) clearTimeout(this.timer);
  }

  private wireControl(id: string, action: () => void): void {
    this.bindControl(this.element<HTMLButtonElement>(id), action);
  }

  private bindControl(button: HTMLButtonElement, action: () => void): void {
    const control = button.parentElement;
    const activate = () => { if (!button.disabled) action(); };
    button.addEventListener('click', event => {
      event.stopPropagation();
      activate();
    });
    control?.addEventListener('click', activate);
    button.addEventListener('focus', () => control?.setAttribute('data-focus', 'true'));
    button.addEventListener('blur', () => control?.setAttribute('data-focus', 'false'));
  }

  private renderKeyboardPreference(): void {
    const platform = globalThis.navigator?.platform ?? '';
    const shortcut = /Mac/i.test(platform) ? '⌘Enter' : /Win/i.test(platform) ? 'Ctrl+Enter' : '⌘/Ctrl+Enter';
    this.element('chat-enter-to-send').setAttribute('aria-checked', String(this.enterToSend));
    this.element('chat-enter-help').textContent = this.enterToSend
      ? 'Shift+Enter adds a line.' : 'Enter adds a line. ' + shortcut + ' sends.';
    this.element('chat-send').setAttribute('aria-keyshortcuts', this.enterToSend
      ? 'Enter Meta+Enter Control+Enter' : 'Meta+Enter Control+Enter');
  }

  private setControl(id: string, disabled: boolean, label?: string): HTMLButtonElement {
    const button = this.element<HTMLButtonElement>(id);
    if (button.disabled !== disabled) button.disabled = disabled;
    const control = button.parentElement;
    if (control?.getAttribute('data-disabled') !== String(disabled))
      control?.setAttribute('data-disabled', String(disabled));
    if (label !== undefined && button.textContent !== label) {
      button.textContent = label;
      const face = control?.querySelector('[data-label]');
      if (face) face.textContent = label;
    }
    return button;
  }

  private resizeComposer(input: HTMLTextAreaElement): void {
    if (this.settingsOpen) return;
    const width = input.clientWidth || input.getBoundingClientRect().width;
    if (width <= 0 || this.composerLayout?.value === input.value && this.composerLayout.width === width) return;
    this.composerLayout = { value: input.value, width };
    const scroll = input.scrollTop;
    const transcript = this.element('chat-transcript');
    const following = transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 32;
    input.style.height = MIN_COMPOSER_HEIGHT + 'px';
    const height = composerHeight(input.value, width, input.scrollHeight);
    input.style.height = height + 'px';
    input.scrollTop = scroll;
    if (following) transcript.scrollTop = transcript.scrollHeight;
  }

  private showSettings(open: boolean): void {
    this.settingsOpen = open;
    this.closeHistory();
    const title = this.element('chat-title').parentElement;
    if (title) title.style.visibility = open ? 'hidden' : 'visible';
    this.element('bridge-settings').style.display = open ? 'flex' : 'none';
    this.element('project-chat').style.display = open ? 'none' : 'flex';
    this.element('bridge-menu').setAttribute('aria-expanded', String(open));
    this.render();
  }

  private closeHistory(): void {
    this.element('chat-history').style.display = 'none';
    this.element('chat-title').setAttribute('aria-expanded', 'false');
  }

  private get scopeKey(): string {
    return this.scope ? JSON.stringify([this.scope.path, this.scope.id]) : '';
  }

  private get pendingSend(): PendingSend | undefined {
    return this.pendingSends.get(this.scopeKey);
  }

  private restoreSend(key: string, send: PendingSend, error: string): void {
    if (this.pendingSends.get(key)?.id !== send.id) return;
    this.pendingSends.delete(key);
    const active = key === this.scopeKey;
    const input = this.element<HTMLTextAreaElement>('chat-input');
    const draft = active ? input.value : this.drafts.get(key);
    const restored = draft ? send.draft + '\n\n' + draft : send.draft;
    if (active) {
      input.value = restored;
      this.error = error;
    } else this.drafts.set(key, restored);
  }

  private reconcileSend(view: ChatView): void {
    const send = this.pendingSend;
    if (!send) return;
    const accepted = view.messages.some(message => message.role === 'user' && message.requestId === send.id);
    const receipt = view.receipt?.id === send.id ? view.receipt : undefined;
    if (!accepted && receipt?.error) {
      this.restoreSend(this.scopeKey, send, receipt.error);
    } else if (accepted || receipt) {
      this.pendingSends.delete(this.scopeKey);
      // The first send assigns a chat ID. Keep the on-screen message through that promotion.
      if (!send.chatId && !this.view?.selected && view.selected &&
        this.renderedTranscript?.key === this.transcriptKey(this.view)) {
        this.renderedTranscript.key = this.transcriptKey(view);
      }
    }
  }

  private async poll(): Promise<void> {
    try {
      const scope = await this.project();
      if (!this.active) return;
      if (!sameChatScope(scope, this.scope) && (scope || this.scope)) {
        this.backupError = '';
        const input = this.element<HTMLTextAreaElement>('chat-input');
        if (this.scope) this.drafts.set(this.scopeKey, input.value);
        input.value = scope ? this.drafts.get(JSON.stringify([scope.path, scope.id])) ?? '' : '';
        this.view = undefined;
        this.error = '';
        if (!this.pending?.settings) this.pending = undefined;
        this.closeHistory();
      }
      this.scope = scope;
      this.folder = await this.getFolder();
      const entries = await this.folder?.getEntries() ?? [];
      const marker = entries.find(x => x.isFile && x.name === MARKER_FILE);
      this.bridgeId = marker ? parseMarker(JSON.parse(await marker.read())).bridgeId : undefined;
      const file = entries.find(x => x.isFile && x.name === CHAT_VIEW);
      if (file) {
        const raw = await file.read();
        if (utf8ByteLength(raw) <= CHAT_VIEW_LIMIT) {
          const view = JSON.parse(raw) as ChatView;
          if (view.version === 1 && view.bridgeId === this.bridgeId && view.session === this.hostSession()) {
            this.serviceView = view;
            this.session = view.session;
            const matched = sameChatScope(scope, view.scope);
            if (matched) {
              this.reconcileSend(view);
              this.view = view;
            }
            if (this.pending && (matched || this.pending.settings) && view.receipt?.id === this.pending.id) {
              if (view.receipt.error) {
                if (this.pending.action.includes('backup')) this.backupError = view.receipt.error;
                else this.error = view.receipt.error;
              }
              this.pending = undefined;
            }
          }
        }
      }
    } catch { /* Keep matched history visible through temporary host/storage errors. */ }
    if (!this.active) return;
    const send = this.pendingSend;
    if (send && Date.now() - send.created > 30000)
      this.restoreSend(this.scopeKey, send, 'The chat service did not acknowledge the message. Check your history before trying again.');
    if (this.pending && Date.now() - this.pending.created > 30000) {
      const backupAction = this.pending.action.includes('backup');
      this.pending = undefined;
      if (backupAction) this.backupError = 'The chat service did not acknowledge the backup request.';
      else this.error = 'The chat service did not acknowledge the request. Check your history before trying again.';
    }
    this.render();
    this.timer = setTimeout(() => void this.poll(), 350);
  }

  private get settingsAvailable(): boolean {
    return this.connected() && !!this.serviceView && this.serviceView.session === this.hostSession() &&
      Date.now() - this.serviceView.updated < 6000;
  }

  private get projectAvailable(): boolean {
    return this.settingsAvailable && sameChatScope(this.scope, this.view?.scope);
  }

  private get available(): boolean {
    return this.connected() && !!this.view?.online && Date.now() - this.view.updated < 6000 &&
      sameChatScope(this.scope, this.view.scope);
  }

  private agentStatus(agent: ChatAgent): DisplayAgentStatus {
    const preferences = this.serviceView?.preferences;
    const status = this.settingsAvailable ? preferences?.status[agent] ?? 'checking' : 'checking';
    if (agent === 'claude' && preferences?.claudeEnabled !== true && status !== 'not-installed')
      return 'not-connected';
    return status;
  }

  private controls(): void {
    const input = this.element<HTMLTextAreaElement>('chat-input');
    this.resizeComposer(input);
    const pending = !!this.pending || !!this.pendingSend;
    const busy = !!this.view?.busy || !!this.pendingSend || this.pending?.action === 'stop' || this.pending?.action === 'retry';
    const disabled = pending || (busy ? !this.projectAvailable : !this.available || !input.value.trim());
    const send = this.setControl('chat-send', disabled);
    const mode = busy ? 'stop' : disabled ? 'idle' : 'send';
    if (send.parentElement?.getAttribute('data-mode') !== mode) send.parentElement?.setAttribute('data-mode', mode);
    const label = busy ? 'Stop reply' : 'Send message';
    if (send.getAttribute('aria-label') !== label) {
      send.setAttribute('aria-label', label);
      send.setAttribute('title', label);
    }
    const activity = this.element('chat-activity');
    const activityLabel = this.replyActivity();
    if (activity.textContent !== activityLabel) activity.textContent = activityLabel;
    const canRetry = !busy && this.projectAvailable && this.view?.agent === 'codex' && !!retryableMessage(this.view.messages);
    const retry = this.setControl('chat-retry', !canRetry || pending || !this.available).parentElement;
    if (retry) retry.style.display = canRetry ? 'block' : 'none';
    this.setControl('chat-new', !this.projectAvailable || pending ||
      (!this.settingsOpen && !this.view?.messages.length));
    this.setControl('chat-title', !this.projectAvailable || pending ||
      !this.view?.conversations.length);
    const view = this.view;
    const notice = !this.connected() || !this.scope?.path ? '' : this.error ||
      (!this.available ? view?.reason || 'Waiting for the local chat service…'
        : replyDiagnostic(view?.messages[view.messages.length - 1], view?.agent ?? 'codex'));
    this.reportNotice(notice);
    const preferences = this.serviceView?.preferences;
    this.renderBackups(pending || busy);
    for (const agent of Object.keys(CHAT_AGENTS) as ChatAgent[]) {
      const status = this.agentStatus(agent);
      const selected = preferences?.agent === agent && (!this.view?.selected || this.view?.agent === agent);
      const label: Record<DisplayAgentStatus, string> = {
        checking: 'Checking connection…', connected: 'Connected', 'sign-in': 'Sign-in required',
        'not-installed': 'Not installed on this Mac', unavailable: 'Connection unavailable',
        connecting: 'Finish signing in with the agent', 'not-connected': 'Not connected',
      };
      this.element('chat-agent-status-' + agent).textContent = label[status];
      const statusText = this.element('chat-agent-status-' + agent);
      statusText.setAttribute('data-status', status);
      const reconnect = this.setControl('chat-agent-reconnect-' + agent,
        pending || !!this.view?.busy || !this.settingsAvailable || status !== 'connected');
      if (reconnect.parentElement) reconnect.parentElement.style.visibility = status === 'connected' ? 'visible' : 'hidden';
      // Older companions do not enforce Claude opt-in.
      const supported = agent !== 'claude' || typeof preferences?.claudeEnabled === 'boolean';
      const canConnect = status === 'not-connected' || status === 'sign-in' || status === 'unavailable';
      this.setControl('chat-agent-action-' + agent, pending || !this.settingsAvailable || !supported ||
        (!canConnect && (status !== 'connected' || selected)),
        status === 'connected' ? selected ? 'Selected' : 'Use'
          : status === 'connecting' ? 'Signing in…' : 'Connect');

    }
  }

  private currentBackupPlan(): BackupCleanupView | undefined {
    const plan = this.view?.backupCleanup;
    return plan?.token && plan.token !== this.dismissedBackupToken &&
      (plan.expiresAt ?? 0) > Date.now() ? plan : undefined;
  }

  private renderBackups(busy: boolean): void {
    const preference = this.serviceView?.preferences?.backupsInBin;
    const setting = this.element<HTMLButtonElement>('chat-backup-folder');
    setting.disabled = busy || !this.settingsAvailable || typeof preference !== 'boolean';
    setting.setAttribute('aria-checked', String(preference !== false));
    const state = this.projectAvailable ? this.view?.backupCleanup : undefined;
    const plan = this.projectAvailable ? this.currentBackupPlan() : undefined;
    const blocked = busy || !this.projectAvailable || typeof preference !== 'boolean' ||
      state?.status === 'checking' || state?.status === 'removing';
    this.setControl('chat-backup-preview', blocked || !!plan);
    this.setControl('chat-backup-confirm', blocked || !plan);
    this.setControl('chat-backup-cancel', blocked || !plan);
    this.element('chat-backup-plan').style.display = plan ? 'block' : 'none';
    if (this.renderedBackupToken !== plan?.token) {
      this.renderedBackupToken = plan?.token;
      const list = this.element('chat-backup-list');
      list.textContent = '';
      for (const { name } of plan?.entries ?? []) {
        const row = document.createElement('li');
        row.textContent = name;
        list.appendChild(row);
      }
    }
    const count = state?.removed ?? 0;
    const labels: Record<BackupCleanupView['status'], string> = {
      checking: 'Checking for older backups…',
      preview: plan ? 'Review the backups below before removing them.' : '',
      empty: 'No older backups from this Premiere session are eligible.',
      removing: 'Removing selected backups…',
      removed: count === 1 ? 'Removed 1 backup.' : 'Removed ' + count + ' backups.',
      changed: 'Backup eligibility changed. Preview again.',
      'references-unavailable': count
        ? 'Removed ' + count + ' before Premiere could no longer verify backup references.'
        : 'Premiere could not confirm the backup is unused. The backup was kept.',
      failed: count ? 'Removed ' + count + ' before Premiere stopped confirming changes. Preview again.' :
        'Premiere could not confirm the backup operation. Preview again.',
    };
    const status = this.element('chat-backup-status');
    const label = this.backupError || (state ? labels[state.status] : '');
    if (status.textContent !== label) status.textContent = label;
  }

  private replyActivity(): string {
    if (this.pending?.action === 'stop') return 'Stopping reply…';
    if (this.pending?.action === 'retry') return 'Retrying message…';
    if (this.pendingSend) return 'Sending message…';
    if (!this.projectAvailable || !this.view) return '';
    if (!this.view.busy) return this.view.agent === 'codex' && retryableMessage(this.view.messages)
      ? 'Codex session is busy. Message saved.' : '';
    const agent = CHAT_AGENTS[this.view.agent ?? 'codex'];
    switch (this.view.replyPhase) {
      case 'reading-project': return 'Reading project…';
      case 'preparing-reply': return agent + ' is preparing a reply…';
      case 'waiting-for-codex': return 'Waiting for the Codex session…';
      case 'streaming': return agent + ' is responding…';
      default: return agent + ' is working…';
    }
  }

  private async submit(): Promise<void> {
    const input = this.element<HTMLTextAreaElement>('chat-input');
    if (this.view?.busy) await this.action('stop');
    else if (input.value.trim() && !this.element<HTMLButtonElement>('chat-send').disabled) {
      if (document.activeElement !== input) input.focus({ preventScroll: true });
      await this.action('send', undefined, input.value.trim());
    }
  }

  private async action(action: ChatRequest['action'], chatId = this.view?.selected ?? undefined, text?: string,
    agent?: ChatAgent, retryOf?: string, backup?: Pick<ChatRequest, 'backupsInBin' | 'cleanupToken'>): Promise<void> {
    const settings = action === 'connect-agent' || action === 'choose-agent' || action === 'set-backup-folder';
    const backupAction = action.includes('backup');
    if ((settings ? !this.settingsAvailable : action === 'send' || action === 'retry' ? !this.available : !this.projectAvailable) ||
      this.pending || this.pendingSend || !this.folder || !this.bridgeId || !this.session) return;
    const scope = this.scope;
    const key = this.scopeKey;
    this.closeHistory();
    if (backupAction) this.backupError = '';
    else this.error = '';
    const getRandomValues = globalThis.crypto?.getRandomValues?.bind(globalThis.crypto);
    // This ID correlates responses inside owner-only storage, not authentication.
    const bytes = getRandomValues ? getRandomValues(new Uint8Array(16))
      : Uint8Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, a => a.toString(16).padStart(2, '0')).join('');
    const id = [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-');
    const began = Date.now();
    const folder = this.folder;
    const input = this.element<HTMLTextAreaElement>('chat-input');
    const send = action === 'send' && text ? { id, text, draft: input.value, created: began, chatId } : undefined;
    if (send) {
      this.pendingSends.set(key, send);
      input.value = '';
    } else this.pending = { id, action, created: began, settings };
    this.render();
    if (send) {
      const transcript = this.element('chat-transcript');
      transcript.scrollTop = transcript.scrollHeight;
    }
    let draft;
    try {
      const req: ChatRequest = {
        version: 1, id, bridgeId: this.bridgeId, session: this.session, expiresAt: began + 30000, action,
        ...(!settings && scope ? { scope: { id: scope.id, path: scope.path } } : {}),
        ...(!settings && !backupAction && action !== 'new' && chatId ? { chatId } : {}),
        ...(settings && agent ? { agent } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(retryOf !== undefined ? { retryOf } : {}),
        ...backup,
      };
      if (!parseChatRequest(req, id, this.bridgeId, this.session, began)) throw new Error('Invalid chat request');
      draft = await folder.createFile('project-chat-request-' + id + '.tmp', { overwrite: false });
      await draft.write(JSON.stringify(req));
      await folder.renameEntry(draft, 'project-chat-request-' + id + '.json', { overwrite: false });
    } catch {
      await draft?.delete().catch(() => {});
      if (send) {
        this.restoreSend(key, send, 'Could not send the chat message.');
      } else if (this.pending?.id === id) {
        this.pending = undefined;
        if (backupAction) this.backupError = 'Could not send the backup request.';
        else this.error = 'Could not send the chat request.';
      }
      this.render();
    }
  }

  private render(): void {
    const view = this.view;
    const historySignature = JSON.stringify([this.scope?.name, this.scope?.sequence, view?.selected, view?.conversations]);
    if (historySignature !== this.renderedHistory) {
      this.renderedHistory = historySignature;
      const title = view?.conversations.find(row => row.id === view.selected)?.title ?? 'New chat';
      this.element('chat-title-label').textContent = title;
      this.element('chat-title').setAttribute('aria-label', 'Chat history, ' + title);
      this.element('chat-title').setAttribute('title', title);
      this.element('chat-project').textContent = this.scope?.name ?? 'No project';
      this.element('chat-sequence').textContent = this.scope?.sequence ?? '';
      const history = this.element('chat-history-items');
      history.textContent = '';
      for (const chat of view?.conversations ?? []) {
        const current = chat.id === view?.selected;
        const control = document.createElement('div');
        control.className = 'control control-history';
        const button = document.createElement('button');
        button.textContent = chat.title;
        button.setAttribute('title', chat.title);
        button.type = 'button';
        button.setAttribute('aria-current', String(current));
        control.setAttribute('data-current', String(current));
        const face = document.createElement('span');
        face.className = 'control-face';
        face.setAttribute('aria-hidden', 'true');
        const itemTitle = document.createElement('span');
        itemTitle.className = 'history-title';
        itemTitle.textContent = chat.title;
        face.appendChild(itemTitle);
        if (current) {
          const check = document.createElement('span');
          check.className = 'history-check';
          check.textContent = '✓';
          face.appendChild(check);
        }
        control.appendChild(button);
        control.appendChild(face);
        this.bindControl(button, () => {
          if (!current) {
            void this.action('select', chat.id);
            return;
          }
          this.closeHistory();
          this.element<HTMLButtonElement>('chat-title').focus();
        });
        history.appendChild(control);
      }
    }
    const work = this.element('chat-work');
    const workLabel = view?.workSequence ? 'Working sequence: ' + view.workSequence : '';
    if (work.textContent !== workLabel) {
      work.textContent = workLabel;
      work.setAttribute('title', workLabel);
      work.style.display = workLabel ? 'block' : 'none';
    }
    this.renderTranscript(view);
    this.controls();
  }

  private transcriptKey(view: ChatView | undefined): string {
    return JSON.stringify([this.scopeKey, view?.selected, view?.agent]);
  }

  private renderTranscript(view: ChatView | undefined): void {
    const messages = (view?.messages ?? []).map(message => ({ role: message.role, text: conversationText(message) }))
      .filter(message => !!message.text);
    const send = this.pendingSend;
    if (send && send.chatId === (view?.selected ?? undefined))
      messages.push({ role: 'user', text: send.text });
    const key = this.transcriptKey(view);
    const previous = this.renderedTranscript;
    const sameChat = previous?.key === key;
    const oldMessages = previous?.messages ?? [];
    if (sameChat && messages.length === oldMessages.length &&
      oldMessages.every((old, i) => old.role === messages[i].role && old.text === messages[i].text)) return;

    const transcript = this.element('chat-transcript');
    const scroll = transcript.scrollTop;
    const follow = !sameChat || transcript.scrollHeight - transcript.clientHeight - scroll < 32;
    const keep = sameChat && oldMessages.length > 0 && messages.length >= oldMessages.length &&
      oldMessages.every((old, i) => old.role === messages[i].role &&
        (old.text === messages[i].text || (i === oldMessages.length - 1 && old.role === 'assistant')));
    let lastBody = keep ? previous?.lastBody : undefined;
    if (keep) {
      const oldLast = oldMessages[oldMessages.length - 1];
      const text = messages[oldMessages.length - 1].text;
      if (lastBody && oldLast.text !== text) renderChatMarkdown(lastBody, text);
    } else {
      transcript.textContent = '';
      if (!messages.length) {
        const empty = document.createElement('div');
        empty.className = 'chat-empty';
        const heading = document.createElement('strong');
        heading.textContent = 'Start a conversation';
        const hint = document.createElement('p');
        hint.textContent = 'Ask about clips, tracks, or project bins.';
        empty.appendChild(heading);
        empty.appendChild(hint);
        transcript.appendChild(empty);
      }
    }
    for (const message of messages.slice(keep ? oldMessages.length : 0)) {
      const row = document.createElement('article');
      row.className = 'chat-message chat-message-' + message.role;
      if (message.role === 'assistant') {
        const name = document.createElement('strong');
        name.className = 'chat-message-author';
        name.textContent = CHAT_AGENTS[view?.agent ?? 'codex'];
        name.dataset.agent = view?.agent ?? 'codex';
        row.appendChild(name);
      }
      if (message.role === 'assistant') {
        lastBody = document.createElement('div');
        lastBody.className = 'chat-markdown';
        renderChatMarkdown(lastBody, message.text);
      } else {
        lastBody = document.createElement('p');
        lastBody.textContent = message.text;
      }
      row.appendChild(lastBody);
      transcript.appendChild(row);
    }
    this.renderedTranscript = { key, messages, lastBody };
    if (follow) transcript.scrollTop = transcript.scrollHeight;
    else if (!keep) transcript.scrollTop = scroll;
  }
}
