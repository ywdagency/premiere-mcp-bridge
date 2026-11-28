import { constants } from 'node:fs';
import { access, mkdir, lstat, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChatCodex } from '../mcp/chat-codex.mjs';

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
const installed = () => {
  try { command('/bin/launchctl', ['print', domain + '/' + label]); return true; }
  catch { return false; }
};

if (process.platform !== 'darwin') throw new Error('In-panel Codex chat setup currently supports macOS.');
const [mode, executable = bundled] = process.argv.slice(2);
if (mode !== '--install' && mode !== '--check' || !isAbsolute(executable) || process.argv.length > 4)
  throw new Error('Use node scripts/install-chat.mjs --check|--install [absolute Codex executable].');
await access(resolve(executable), constants.X_OK);
await mkdir(base, { recursive: true, mode: 0o700 });
const info = await lstat(base);
if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
  throw new Error('Project chat storage must be private.');

const codex = new ChatCodex(executable, base);
try { await codex.start(); }
finally { codex.close(); }

if (mode === '--install') {
  await mkdir(dirname(plist), { recursive: true, mode: 0o700 });
  const env = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n';
  const args = [node, service, base, executable].map(value => '<string>' + xml(value) + '</string>').join('');
  const payload = env + '<plist version="1.0"><dict><key>Label</key><string>' + label +
    '</string><key>ProgramArguments</key><array>' + args + '</array><key>RunAtLoad</key><true/>' +
    '<key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer></dict></plist>\n';
  try { await writeFile(plist, payload, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST' || await readFile(plist, 'utf8') !== payload)
      throw new Error('A different project chat helper already uses this launch service name.');
  }
  if (!installed()) command('/bin/launchctl', ['bootstrap', domain, plist]);
  if (!installed()) throw new Error('The macOS project chat service could not be loaded.');
}
console.log(JSON.stringify({ codex: 'ready', helperRegistered: installed() }));
