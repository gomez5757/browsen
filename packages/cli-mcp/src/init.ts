import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const clients = ['claude-code', 'codex', 'cursor', 'paseo', 't3-code', 'opencode', 'antigravity'] as const;
export type Client = typeof clients[number];
export const clientSchema = z.enum(clients);
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected an object.');
  return value as Record<string, unknown>;
}
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const binPath = fileURLToPath(new URL('./bin.js', import.meta.url));
const launcherFor = (interactive: boolean) => ({ command: process.execPath, args: [binPath, 'mcp', ...(interactive ? ['--mode', 'interactive'] : [])] });

function collidesWithBrowsen(source: string): boolean {
  const key = String.raw`(?:[A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')`;
  const statement = new RegExp(String.raw`^\s*(\[\[?)?\s*(${key}(?:\s*\.\s*${key})*)\s*(?=[=\]])`, 'gm');
  const statements = source.replace(/"""(?:\\[\s\S]|(?!""")[^\\])*"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/g,
    token => token.startsWith('"""') || token.startsWith("'''") || token.startsWith('#') ? token.replace(/[^\r\n]/g, ' ') : token);
  const decode = (part: string) => part.startsWith('"')
    ? part.slice(1, -1).replace(/\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8}))/g, (escape, short, long) => {
      const codePoint = Number.parseInt(short ?? long, 16);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : escape;
    })
    : part.startsWith("'") ? part.slice(1, -1) : part;
  let scope: string[] = [];
  for (const [, table, path] of statements.matchAll(statement)) {
    if (path === undefined) continue;
    const parts = [...path.matchAll(new RegExp(key, 'g'))].map(([part]) => decode(part));
    if (table) {
      scope = parts;
      if (parts[0] === 'mcp_servers' && (parts[1] === 'browsen' || (table === '[[' && parts.length === 1))) return true;
    } else {
      const [root, child] = [...scope, ...parts];
      if (root === 'mcp_servers' && (child === undefined || child === 'browsen')) return true;
    }
  }
  return false;
}

function parseSettings(source: string, jsonc: boolean) {
  // Keep offsets aligned with the original so adding a property never rewrites existing values or comments.
  let normalized = source.replace(/^\uFEFF/, ' ');
  if (jsonc) {
    normalized = normalized.replace(/"(?:\\[\s\S]|[^"\\])*"|(\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)/g,
      (token, comment) => comment ? token.replace(/[^\r\n]/g, ' ') : token);
    normalized = normalized.replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g, (token, index: number, input: string) =>
      token === ',' && /[\w"\]}]\s*$/.test(input.slice(0, index)) ? ' ' : token);
  }
  const config = object(JSON.parse(normalized));
  const insert = (key: string, value: unknown, parent?: string) => {
    let start = normalized.indexOf('{');
    if (parent !== undefined) {
      let depth = 0;
      for (const match of normalized.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]]/g)) {
        const [token] = match;
        if (token.startsWith('"') && depth === 1 && JSON.parse(token) === parent) {
          const colon = /^\s*:\s*/.exec(normalized.slice(match.index + token.length));
          if (colon) start = match.index + token.length + colon[0].length;
        } else if (token === '{' || token === '[') depth++;
        else if (token === '}' || token === ']') depth--;
      }
    }
    const populated = !/^\s*}/.test(normalized.slice(start + 1));
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const line = source.slice(source.lastIndexOf('\n', start) + 1, start);
    const indent = `${/^[\t ]*/.exec(line)?.[0] ?? ''}  `;
    const property = `${JSON.stringify(key)}: ${JSON.stringify(value, null, 2).replaceAll('\n', newline + indent)}`;
    const suffix = /^[\t ]*\r?\n/.test(source.slice(start + 1)) ? '' : newline;
    return source.slice(0, start + 1) + newline + indent + property + (populated ? ',' : '') + suffix + source.slice(start + 1);
  };
  return { config, insert };
}

export function configuration(client: Client, interactive = false) {
  const launcher = launcherFor(interactive);
  const home = homedir();
  const codexHome = process.env.CODEX_HOME || join(home, '.codex');
  switch (client) {
    case 'codex':
    case 'paseo':
    case 't3-code':
      return { file: join(codexHome, 'config.toml'), key: 'mcp_servers', entry: launcher, toml: true };
    case 'claude-code':
      return { file: join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json'), key: 'mcpServers', entry: { type: 'stdio', ...launcher } };
    case 'cursor':
      return { file: join(home, '.cursor', 'mcp.json'), key: 'mcpServers', entry: launcher };
    case 'opencode':
      return {
        file: process.env.OPENCODE_CONFIG || join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'opencode.json'),
        key: 'mcp', entry: { type: 'local', command: [launcher.command, ...launcher.args], enabled: true },
      };
    case 'antigravity':
      return { file: join(home, '.gemini', 'config', 'mcp_config.json'), key: 'mcpServers', entry: launcher };
  }
}

function proposed(client: Client, file: string, before: string | null, interactive = false) {
  const { key, entry, toml } = configuration(client, interactive), launcher = launcherFor(interactive);
  if (toml) {
    const block = `[mcp_servers.browsen]\ncommand = ${JSON.stringify(launcher.command)}\nargs = ${JSON.stringify(launcher.args)}\n`;
    const source = before ?? '';
    const normalized = source.replaceAll('\r\n', '\n');
    const installed = normalized.endsWith(block) && (normalized.length === block.length || normalized.at(-block.length - 1) === '\n');
    if (collidesWithBrowsen(installed ? normalized.slice(0, -block.length) : normalized)) {
      throw new Error('MCP configuration may already define Browsen or use inline TOML. Add the Browsen server in the client settings.');
    }
    if (installed) return null;
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const patch = [{ op: 'add', path: '/mcp_servers/browsen', value: entry }];
    return { after: source + (source.length ? newline + (source.endsWith('\n') ? '' : newline) : '') + block.replaceAll('\n', newline),
      patch, preview: json(patch) };
  }

  let settings: ReturnType<typeof parseSettings>;
  try {
    settings = parseSettings(before ?? '{}', client === 'opencode' || extname(file).toLowerCase() === '.jsonc');
  } catch {
    throw new Error('Expected a valid JSON settings object. Select a supported JSON file with --config.');
  }
  const { config, insert } = settings;
  const servers = Object.hasOwn(config, key) ? object(config[key]) : undefined;
  if (servers && Object.hasOwn(servers, 'browsen')) {
    if (isDeepStrictEqual(servers.browsen, entry)) return null;
    throw new Error('A different Browsen server already exists. Rename or remove it in the client settings first.');
  }
  const updated = { ...servers, browsen: entry };
  const patch = [servers ? { op: 'add', path: `/${key}/browsen`, value: entry } : { op: 'add', path: `/${key}`, value: updated }];
  return {
    after: servers ? insert('browsen', entry, key) : insert(key, updated),
    patch, preview: json(patch),
  };
}

const backupSchema = z.strictObject({
  before: z.string().nullable(),
  installedHash: z.string().regex(/^[a-f0-9]{64}$/),
  undoPatch: z.array(z.strictObject({ op: z.literal('remove'), path: z.string() })).length(1),
});
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

async function readConfig(file: string) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile()) throw new Error('Select a regular settings file.');
    const bytes = await readFile(file);
    return { before: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), mode: stat.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { before: null, mode: 0o600 };
  }
}

async function replace(file: string, content: string, mode: number) {
  const temporary = `${file}.browsen-${randomUUID()}.tmp`;
  await writeFile(temporary, content, { flag: 'wx', mode });
  try {
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
}

export async function configureClient(options: {
  client: Client;
  file?: string;
  undo?: boolean;
  dryRun?: boolean;
  /** Lets the agent open pages and act. Without it the client only gets the reading tools. */
  interactive?: boolean;
  print: (line: string) => void;
}): Promise<'changed' | 'unchanged' | 'preview'> {
  const { client, print } = options;
  const file = resolve(options.file ?? configuration(client).file);
  const prefix = `${basename(file)}.browsen-backup-`;
  const change = async () => {
    const { before, mode } = await readConfig(file);
    if (options.undo) {
      const names = await readdir(dirname(file)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const latest = names.filter(name => name.startsWith(prefix) && name.endsWith('.json')).sort().at(-1);
      if (!latest) return 'unchanged';
      const backupPath = join(dirname(file), latest);
      const backup = backupSchema.parse(JSON.parse(await readFile(backupPath, 'utf8')));
      if (before === backup.before) {
        if (!options.dryRun) await unlink(backupPath);
        return 'unchanged';
      }
      if (before === null || hash(before) !== backup.installedHash) {
        throw new Error('Settings changed since installation. Remove the Browsen entry manually to keep your later edits.');
      }
      print(json(backup.undoPatch));
      if (options.dryRun) return 'preview';
      if ((await readConfig(file)).before !== before) throw new Error('Settings changed during undo. Run init --undo again.');
      if (backup.before === null) await unlink(file);
      else await replace(file, backup.before, mode);
      await unlink(backupPath);
      return 'changed';
    }
    const proposal = proposed(client, file, before, options.interactive);
    if (!proposal) return 'unchanged';
    print(proposal.preview);
    if (options.dryRun) return 'preview';
    const stamp = new Date().toISOString().replaceAll(':', '-');
    const backupPath = join(dirname(file), `${prefix}${stamp}-${randomUUID()}.json`);
    await writeFile(backupPath, json({
      before, installedHash: hash(proposal.after),
      undoPatch: proposal.patch.map(({ path }) => ({ op: 'remove', path })),
    }), { flag: 'wx', mode: 0o600 });
    try {
      if ((await readConfig(file)).before !== before) throw new Error('Settings changed during setup. Run init again.');
      await replace(file, proposal.after, mode);
    } catch (error) {
      await unlink(backupPath);
      throw error;
    }
    return 'changed';
  };
  if (options.dryRun) return change();
  if (options.undo && (await readConfig(file)).before === null) return 'unchanged';
  await mkdir(dirname(file), { recursive: true });
  const lockPath = `${file}.browsen-lock`;
  const lock = await open(lockPath, 'wx', 0o600);
  try {
    return await change();
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}

export async function main(args: string[]): Promise<void> {
  const configIndex = args.indexOf('--config');
  const file = configIndex < 0 ? undefined : args[configIndex + 1];
  const modeIndex = args.indexOf('--mode'), mode = modeIndex < 0 ? 'strict_read' : args[modeIndex + 1];
  const positional = args.filter((_, index) => [configIndex, modeIndex].every(option => option < 0 || (index !== option && index !== option + 1)))
    .filter(value => value !== '--undo' && value !== '--dry-run');
  const client = clientSchema.safeParse(positional[0]);
  if (!client.success || positional.length !== 1 || (mode !== 'strict_read' && mode !== 'interactive') || (configIndex >= 0 && (!file || file.startsWith('--')))) {
    const usage = `Uso: browsen init <${clients.join('|')}> [--mode interactive] [--config <file>] [--dry-run] [--undo]`;
    if (!args.some(arg => arg === '--help' || arg === '-h')) throw new Error(usage);
    console.log(usage);
    return;
  }
  if (client.data === 'paseo' || client.data === 't3-code') {
    console.log('Esta instalación usa la configuración MCP del proveedor Codex.');
  }
  const result = await configureClient({
    client: client.data, ...(file === undefined ? {} : { file }),
    undo: args.includes('--undo'), dryRun: args.includes('--dry-run'), interactive: mode === 'interactive', print: console.log,
  });
  if (result !== 'unchanged' && mode === 'strict_read' && !args.includes('--undo'))
    console.log('El agente solo podrá leer páginas. Para que también las abra y actúe, usa --undo y repite con --mode interactive.');
  if (result === 'unchanged') console.log('Sin cambios en la configuración de Browsen.');
}
