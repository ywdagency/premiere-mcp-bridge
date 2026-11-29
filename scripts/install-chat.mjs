import { constants } from 'node:fs';
import { access, mkdir, lstat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ChatCodex } from '../mcp/chat-codex.mjs';
import { prepareBridge, readPrivateJson } from '../mcp/file-bridge.mjs';
import { installChatAgent, readChatAgent } from './chat-launch-agent.mjs';

const label = 'com.yeswelldone.premiere-project-chat';
const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const base = join(homedir(), 'Library', 'Application Support', 'Premiere MCP Bridge', 'Project Chat');
const plist = join(homedir(), 'Library', 'LaunchAgents', label + '.plist');
const domain = 'gui/' + process.getuid?.();
const node = process.execPath;
const service = fileURLToPath(new URL('../mcp/chat-service.mjs', import.meta.url));

const xml = value => value.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;',
  '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);
const command = (cmd, args) => execFileSync(cmd, args, { stdio: 'pipe', timeout: 15000 });
const launch = (...args) => command('/bin/launchctl', args);
const target = domain + '/' + label;
const installed = () => {
  try { launch('print', target); return true; }
  catch { return false; }
};
const load = async () => {
  for (let attempt = 0; ; attempt++) {
    try { launch('bootstrap', domain, plist); return; }
    catch (error) {
      if (error.status !== 5 || attempt >= 7) throw error;
      if (installed()) return;
      await delay(500);
    }
  }
};

if (process.platform !== 'darwin') throw new Error('In-panel Codex chat setup currently supports macOS.');
const [mode, requestedExecutable] = process.argv.slice(2);
if (mode !== '--install' && mode !== '--check' || requestedExecutable && !isAbsolute(requestedExecutable) || process.argv.length > 4)
  throw new Error('Use node scripts/install-chat.mjs --check|--install [absolute Codex executable].');
const previous = mode === '--install' ? await readChatAgent(plist, label, base, file =>
  JSON.parse(command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file]).toString('utf8'))) : undefined;
const executable = requestedExecutable ?? previous?.command[3] ?? bundled;
await access(resolve(executable), constants.X_OK);
await mkdir(base, { recursive: true, mode: 0o700 });
const info = await lstat(base);
if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
  throw new Error('Project chat storage must be private.');

const codex = new ChatCodex(executable, base, { premiereTools: true });
try { await codex.start(); }
finally { codex.close(); }

if (mode === '--install') {
  const active = await prepareBridge().then(({ directory }) =>
    readPrivateJson(join(directory, 'project-chat-view.json'), 1024 * 1024)).catch(() => null);
  if (active?.busy && Date.now() - active.updated < 6000)
    throw new Error('Wait for the current Premiere chat reply to finish before updating the companion.');
  await mkdir(dirname(plist), { recursive: true, mode: 0o700 });
  const env = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n';
  const args = [node, service, base, executable].map(value => '<string>' + xml(value) + '</string>').join('');
  const payload = env + '<plist version="1.0"><dict><key>Label</key><string>' + label +
    '</string><key>ProgramArguments</key><array>' + args + '</array><key>RunAtLoad</key><true/>' +
    '<key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer></dict></plist>\n';
  await installChatAgent(plist, payload, previous, {
    loaded: installed, load,
    unload: async () => { launch('bootout', target); },
    restart: async () => { launch('kickstart', '-k', target); },
  });
  if (!installed()) throw new Error('The macOS project chat service could not be loaded.');
}
console.log(JSON.stringify({ codex: 'ready', helperRegistered: installed() }));
