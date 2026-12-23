const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { COMMAND_LIST } = require('../build/lib/command-catalog.cjs');
const { validateArgs } = require('../build/lib/bridge-protocol.cjs');

const read = (name) => readFileSync(join(__dirname, '../skills/premiere-editing', name), 'utf8');

test('the agent skill names only existing tools and its example calls pass the real contracts', async () => {
  const { MEDIA_TOOLS } = await import('../mcp/media-tools.mjs');
  const z = await import('zod/v4');
  const known = new Set([...COMMAND_LIST.map((c) => c.command), ...MEDIA_TOOLS.map((t) => t.name), 'api_search', 'api_describe', 'api_coverage']);
  const skill = read('SKILL.md'), recipes = read('references/recipes.md');
  assert.match(skill, /^---\nname: premiere-editing\ndescription: .{100,1024}\n---\n/);
  const table = skill.split('## Pick the tool')[1].split('All names carry')[0];
  const named = [...table.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]);
  assert.ok(named.length > 30);
  for (const text of [skill, recipes])
    named.push(...[...text.matchAll(/premiere_([a-z_]*[a-z])/g)].map((m) => m[1]));
  for (const name of named) assert.ok(known.has(name), `Unknown tool: ${name}`);

  const examples = [...recipes.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]));
  assert.ok(examples.length >= 9);
  for (const { tool, arguments: args } of examples) {
    const name = tool.replace('premiere_', ''), media = MEDIA_TOOLS.find((t) => t.name === name);
    if (media) z.object(media.fields).strict().parse(args); else validateArgs(name, args);
  }
  for (const [, anchor] of recipes.matchAll(/\]\(#([a-z-]+)\)/g))
    assert.ok([...recipes.matchAll(/^## (.+)$/gm)].some((m) => m[1].toLowerCase().replace(/ /g, '-') === anchor), `Missing section: ${anchor}`);
});
