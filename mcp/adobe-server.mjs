#!/usr/bin/env node
// One MCP server for Premiere and After Effects. It forwards to the two independent
// bridges through their adapters (docs/adapter-contract.md) and adds no commands.
import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAdapter } from './adapter.mjs';
import protocol from '../build/lib/bridge-protocol.cjs';

// Each bridge has its own, shorter deadline. This only stops a call that never settles.
const FORWARD_TIMEOUT_MS = 300_000;

function checkManifest(manifest) {
  const { contract, contractVersion, id, toolPrefix, resourceScheme } = manifest ?? {};
  if (contract !== 'adobe-local-mcp-adapter' || contractVersion !== 1 || ![id, toolPrefix, resourceScheme].every((v) => typeof v === 'string' && v))
    throw new Error('The adapter does not implement adobe-local-mcp-adapter version 1.');
}
async function listAll(client, method, key) {
  const rows = [];
  let cursor;
  do {
    const page = await client.request({ method, params: cursor ? { cursor } : {} });
    rows.push(...page[key]);
    cursor = page.nextCursor;
  } while (cursor);
  return rows;
}

const variantsOf = (schema) => schema?.oneOf ?? schema?.anyOf;
/**
 * Shorten listed schemas that repeat a whole API reference: the After Effects list is 0.5 MB otherwise.
 * Only the listing changes. The bridge that owns the tool still checks every argument against the full contract.
 */
export function compactSchema(schema, nested = false) {
  if (Array.isArray(schema)) return schema.map((entry) => compactSchema(entry, nested));
  if (!schema || typeof schema !== 'object') return schema;
  const variants = variantsOf(schema);
  if (variants?.length > 8 && variants.every((v) => v.properties?.memberId?.const)) {
    const keys = [...new Set(variants.flatMap((v) => Object.keys(v.properties)))], properties = {};
    for (const key of keys) {
      const rows = variants.map((v) => v.properties[key]).filter(Boolean), types = new Set(rows.map((row) => row.type));
      const values = key === 'memberId' ? [] : [...new Set(rows.map((row) => row.const))];
      properties[key] = { ...(types.size === 1 && rows[0].type ? { type: rows[0].type } : {}),
        ...(values.length && values.every((v) => v !== undefined) ? { enum: values } : {}) };
    }
    return { type: 'object', properties, required: keys.filter((key) => variants.every((v) => v.required?.includes(key))),
      description: 'Find memberId with ae_api_search. ae_api_describe lists its routes with the exact mode, target and parameters.' };
  }
  const result = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'children' && nested && variantsOf(value?.items)?.length > 8) {
      result[key] = { type: 'array', items: { type: 'object' }, description: 'Same node types as the outer list. Nesting depth is limited by the bridge.' };
    } else result[key] = compactSchema(value, nested || variants?.length > 8);
  }
  return result;
}

/** Load the After Effects adapter from a local checkout of its bridge. */
export async function loadAfterEffects(directory, { readOnly = false, bridgeRoot } = {}) {
  if (!isAbsolute(directory)) throw new Error('AFTER_EFFECTS_MCP_DIR must be an absolute path.');
  const module = await import(pathToFileURL(join(directory, 'mcp/adapter.mjs')).href);
  const adapter = module.createAdapter({ readOnly, ...(bridgeRoot ? { bridgeRoot } : {}) });
  checkManifest(adapter.manifest);
  if (adapter.manifest.id !== 'after-effects') throw new Error('This folder does not hold the After Effects bridge.');
  return adapter;
}

/** Forward several adapters through one server. Names stay unique, so every call has one owner. */
export async function createCombinedServer(adapters, { notes = [] } = {}) {
  const ids = new Set(), tools = new Map(), resources = new Map(), templates = new Map(), instructions = [], opened = [];
  const add = (map, key, entry) => {
    if (map.has(key)) throw new Error(`Two bridges advertise ${key}.`);
    map.set(key, entry);
  };
  const closeAll = () => Promise.allSettled(opened.map((part) => part.close()));
  try {
    for (const adapter of adapters) {
      const { manifest } = adapter;
      checkManifest(manifest);
      if (ids.has(manifest.id)) throw new Error(`Two bridges use the id ${manifest.id}.`);
      ids.add(manifest.id);
      const inner = adapter.createServer(), client = new Client({ name: 'adobe-mcp-bridge', version: protocol.PLUGIN_VERSION });
      const [near, far] = InMemoryTransport.createLinkedPair();
      opened.push(client, inner);
      await inner.connect(far);
      await client.connect(near);
      for (const tool of await listAll(client, 'tools/list', 'tools')) {
        if (!tool.name.startsWith(manifest.toolPrefix)) throw new Error(`${manifest.id} advertises a tool outside ${manifest.toolPrefix}: ${tool.name}`);
        add(tools, tool.name, { client, tool: { ...tool, inputSchema: compactSchema(tool.inputSchema) } });
      }
      for (const [map, method, key, uri] of [[resources, 'resources/list', 'resources', 'uri'],
        [templates, 'resources/templates/list', 'resourceTemplates', 'uriTemplate']])
        for (const row of await listAll(client, method, key)) {
          if (!row[uri].startsWith(`${manifest.resourceScheme}:`)) throw new Error(`${manifest.id} advertises a foreign resource: ${row[uri]}`);
          add(map, row[uri], { client, row });
        }
      instructions.push(`[${manifest.id}: tools ${manifest.toolPrefix}*] ${client.getInstructions() ?? ''}`);
    }
  } catch (error) {
    await closeAll();
    throw error;
  }
  const server = new Server({ name: 'adobe-mcp-bridge', version: protocol.PLUGIN_VERSION }, {
    capabilities: { tools: {}, resources: {} },
    instructions: [...(ids.size > 1 ? ['This server drives two separate applications. IDs, handles, time units, file folders, jobs and undo belong to one application: never pass them to the other. Premiere uses ticks, After Effects uses seconds. Work across both is not atomic; report each outcome.'] : []),
      ...notes, ...instructions].join('\n\n'),
  });
  const options = (ctx) => ({ signal: ctx.mcpReq.signal, timeout: FORWARD_TIMEOUT_MS });
  server.setRequestHandler('tools/list', () => ({ tools: [...tools.values()].map((entry) => entry.tool) }));
  server.setRequestHandler('tools/call', (request, ctx) => {
    const entry = tools.get(request.params.name);
    if (!entry) return { content: [{ type: 'text', text: `Unknown tool: ${request.params.name}` }], isError: true };
    return entry.client.request({ method: 'tools/call', params: { name: request.params.name, arguments: request.params.arguments ?? {} } }, options(ctx));
  });
  server.setRequestHandler('resources/list', () => ({ resources: [...resources.values()].map((entry) => entry.row) }));
  server.setRequestHandler('resources/templates/list', () => ({ resourceTemplates: [...templates.values()].map((entry) => entry.row) }));
  server.setRequestHandler('resources/read', (request, ctx) => {
    const { uri } = request.params, scheme = uri.slice(0, uri.indexOf(':') + 1);
    const entry = resources.get(uri) ?? [...templates].find(([template]) => scheme.length > 1 && template.startsWith(scheme))?.[1];
    if (!entry) throw new Error(`Unknown resource: ${uri}`);
    return entry.client.request({ method: 'resources/read', params: { uri } }, options(ctx));
  });
  server.onclose = () => void closeAll();
  return server;
}

/** Premiere always; After Effects when its folder is configured. A broken folder must not take Premiere down. */
export async function createAdobeServer(env = process.env) {
  const readOnly = env.PREMIERE_MCP_READ_ONLY === '1', adapters = [createAdapter({ readOnly })], notes = [];
  if (!env.AFTER_EFFECTS_MCP_DIR) notes.push('After Effects is not configured: AFTER_EFFECTS_MCP_DIR is not set.');
  else {
    try {
      adapters.push(await loadAfterEffects(env.AFTER_EFFECTS_MCP_DIR, { readOnly, bridgeRoot: env.AE_MCP_BRIDGE_ROOT }));
    } catch (error) {
      console.error(`After Effects bridge not loaded: ${error.message}`);
      notes.push('After Effects tools are missing: its bridge could not be loaded from the configured folder.');
    }
  }
  return createCombinedServer(adapters, { notes });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handle = serveStdio(() => createAdobeServer());
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void handle.close());
}
