import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export async function readChatAgent(path, label, stateDir, decode) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return;
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o022)
    throw new Error('Project chat launch registration is not a user-owned regular file.');
  const contents = await readFile(path, 'utf8');
  const args = decode(path);
  const { ProgramArguments: command, ...settings } = args;
  const expected = { Label: label, RunAtLoad: true, KeepAlive: true, ThrottleInterval: 10 };
  if (Object.keys(settings).length !== Object.keys(expected).length ||
      !Object.entries(expected).every(([key, value]) => settings[key] === value) ||
      !Array.isArray(command) || command.length !== 4 ||
      !command.every(value => typeof value === 'string' && isAbsolute(value)) ||
      !command[1].endsWith('/mcp/chat-service.mjs') || command[2] !== stateDir)
    throw new Error('The existing launch registration does not match the managed Premiere project chat.');
  return { contents, command };
}

async function replace(path, contents) {
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, contents, { flag: 'wx', mode: 0o600 });
  try { await rename(temp, path); }
  finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

export async function installChatAgent(path, payload, previous, launcher) {
  const current = await readFile(path, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (current !== previous?.contents)
    throw new Error('The project chat launch registration changed during setup.');
  const wasLoaded = launcher.loaded();
  if (wasLoaded && !previous) throw new Error('A project chat helper is loaded without a managed registration.');
  if (wasLoaded && current === payload) {
    await launcher.restart();
    return;
  }
  if (wasLoaded) await launcher.unload();
  try {
    if (previous) await replace(path, payload);
    else await writeFile(path, payload, { flag: 'wx', mode: 0o600 });
    await launcher.load();
  } catch (error) {
    if (launcher.loaded()) await launcher.unload();
    const registered = await readFile(path, 'utf8').catch(() => null);
    if (registered === payload) {
      if (previous) await replace(path, previous.contents);
      else await unlink(path);
    }
    if (wasLoaded) await launcher.load();
    throw error;
  }
}
