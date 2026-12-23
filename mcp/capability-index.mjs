import * as z from 'zod/v4';
import catalog from '../build/lib/command-catalog.cjs';
import policy from '../build/lib/api-policy.cjs';
import { referenceWords } from './manual.mjs';

const synonyms = new Map(Object.entries({
  delete: 'remove', silence: 'pause', folder: 'bin', bins: 'bin',
  render: 'export', sort: 'organize',
}));
const generic = new Set(['premiere', 'bridge', 'tool', 'project']);
const verbs = new Set(['get', 'read', 'make', 'set', 'create', 'edit', 'use', 'add', 'change']);
const toolPrefix = 'tool:';

function tokens(value) {
  const spaced = value.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2');
  return [...new Set(referenceWords(spaced).map(word => synonyms.get(word) ?? word).filter(word => !generic.has(word)))];
}

function indexed(row, keywords, details = '') {
  return { row, name: new Set(tokens(keywords)), details: new Set(tokens(details)) };
}

function match(document, exact, query) {
  if (document.row.id.toLowerCase() === exact || document.row.tool === exact) return 1000;
  if (!query.length) return 1;
  let score = 0;
  let matches = 0;
  for (const term of query) {
    const weight = document.name.has(term) ? 5 : document.details.has(term) ? 1 : 0;
    if (weight) matches++;
    score += weight * (verbs.has(term) ? 0.45 : 1);
  }
  const coverage = matches / query.length;
  return score * coverage * coverage;
}

export function createCapabilityIndex({ members, classes, workflows, articles, describeMember, toolConfigs = new Map(), surface = 'standalone' }) {
  const tools = new Map(catalog.COMMAND_LIST.map(command => ['premiere_' + command.command, command]));
  for (const [name, config] of toolConfigs) {
    if (!tools.has(name)) tools.set(name, { readOnly: config.annotations.readOnlyHint, description: config.description });
  }

  function toolRoute(name, hostVersion) {
    const spec = tools.get(name);
    return {
      tool: name,
      registeredHere: toolConfigs.has(name),
      readOnly: spec?.readOnly ?? null,
      since: spec?.minVersion ?? null,
      versionCompatible: spec?.minVersion && hostVersion ? policy.versionSupported(hostVersion, spec.minVersion) : null,
    };
  }

  const documents = [
    ...workflows.map(item => indexed({ id: 'workflow:' + item.id, type: 'workflow', item },
      [item.id, item.title, ...(item.aliases ?? [])].filter(Boolean).join(' '), item.members.join(' '))),
    ...[...tools].map(([name, spec]) => indexed({ id: toolPrefix + name, type: 'tool', tool: name, item: spec },
      name, spec.description.split('. ')[0])),
    ...members.map(item => indexed({ id: item.id, type: 'api', item }, item.id,
      [item.description, ...item.parameters.map(p => p.name)].join(' '))),
    ...classes.map(item => indexed({ id: item.name, type: 'class', item }, item.name)),
    ...articles.map(item => indexed({ id: item.id, type: 'manual', item }, item.title, item.topics.join(' '))),
  ];
  const rank = { workflow: 1.35, tool: 1.15, api: 1, class: 0.85, manual: 0.75 };

  function workflowRoutes(item, hostVersion) {
    return [...item.exposedTools, ...(item.panelOnlyTools ?? [])].map(name => toolRoute(name, hostVersion));
  }

  function summarize({ id, type, item, tool }, hostVersion) {
    const base = { id, referenceType: type };
    switch (type) {
      case 'workflow':
        return { ...base, title: item.title ?? item.id, implementation: item.implementation,
          tools: workflowRoutes(item, hostVersion), knownLimit: item.missing };
      case 'tool':
        return { ...base, ...toolRoute(tool, hostVersion), summary: item.description.split('. ')[0] };
      case 'api': {
        const { execution } = describeMember(item, hostVersion);
        return { ...base, kind: item.kind, since: item.since, summary: item.description?.slice(0, 200),
          execution: { mode: execution.mode, tool: execution.tool, registeredHere: toolConfigs.has(execution.tool),
            versionCompatible: execution.versionCompatible, liveVerified: execution.liveVerified,
            ...(execution.observedUnavailable && { observedUnavailable: execution.observedUnavailable }) } };
      }
      case 'class':
        return { ...base, since: item.since, members: item.members.length, url: item.source };
      case 'manual':
        return { ...base, title: item.title, url: item.url, releaseChannel: item.releaseChannel, execution: item.execution };
    }
  }

  const counts = { workflows: workflows.length, tools: tools.size, api: members.length, classes: classes.length, manual: articles.length };
  function search({ query = '', hostVersion, offset = 0, limit = 20 } = {}) {
    const terms = tokens(query);
    const exact = query.trim().toLowerCase();
    const found = documents.map(document => ({ row: document.row, score: match(document, exact, terms) * rank[document.row.type] }))
      .filter(result => result.score > 0)
      .sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id, 'en'));
    return { source: 'capabilities', surface, hostVersion: hostVersion ?? null, counts,
      results: found.slice(offset, offset + limit).map(({ row }) => summarize(row, hostVersion)),
      page: { offset, limit, total: found.length, nextOffset: offset + limit < found.length ? offset + limit : null },
      notice: 'Call premiere_api_describe with a result ID for the procedure or exact signature. Registration and version estimates do not verify the host, grant access, or authorize an edit.' };
  }

  function describeTool({ id, hostVersion }) {
    const name = id.slice(toolPrefix.length);
    const spec = tools.get(name);
    if (!spec) throw new Error('Unknown Bridge tool.');
    const config = toolConfigs.get(name);
    return { id, referenceType: 'tool', surface, ...toolRoute(name, hostVersion),
      description: config?.description ?? spec.description,
      inputSchema: config ? z.toJSONSchema(config.inputSchema, { io: 'input', unrepresentable: 'any' }) : null };
  }

  return { search, describeTool, workflowRoutes, counts };
}
