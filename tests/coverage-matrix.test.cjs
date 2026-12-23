const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { COMMAND_LIST } = require("../build/lib/runtime.cjs");

test("exhaustive expansion matrix stays aligned with the catalog, routes, versions and separate native evidence", async () => {
  const { buildMatrix } = await import("../scripts/api-coverage-matrix.mjs");
  const matrix = buildMatrix();
  const stored = JSON.parse(
    readFileSync(
      resolve(__dirname, "../data/api-coverage-matrix.json"),
      "utf8",
    ),
  );
  assert.deepEqual(stored, matrix);
  assert.equal(matrix.members.length, 707);
  assert.equal(new Set(matrix.members.map((entry) => entry.id)).size, 707);
  const { MEDIA_TOOLS } = await import("../mcp/media-tools.mjs");
  const routes = new Set(
    [...COMMAND_LIST.map((entry) => entry.command), ...MEDIA_TOOLS.map((tool) => tool.name)].map((name) => `premiere_${name}`),
  );
  assert.equal(matrix.workflowCoverage.adobeDocsCommit, matrix.provenance.commit);
  assert.equal(new Set(matrix.workflowCoverage.workflows.map(workflow => workflow.id)).size,
    matrix.workflowCoverage.workflows.length);
  for (const workflow of matrix.workflowCoverage.workflows) {
    assert.ok(workflow.implementation && workflow.nativeVerification && workflow.missing);
    for (const id of workflow.members) assert.ok(matrix.members.some(m => m.id === id));
    for (const route of workflow.exposedTools) assert.ok(routes.has(route));
    for (const step of workflow.steps ?? []) {
      assert.ok(workflow.exposedTools.includes(step.tool));
      assert.ok(step.purpose);
      if (step.memberId) assert.ok(workflow.members.includes(step.memberId));
    }
  }
  assert.equal(matrix.workflowCoverage.workflows.find(w => w.id === 'lossless-custom-replace-and-restore').exposedTools.length, 0);
  for (const member of matrix.members) {
    if (member.route)
      assert.ok(routes.has(member.route), `Unregistered route: ${member.id}`);
    assert.ok(member.scenario && member.source);
    if (
      member.adapterStatus === "internal" ||
      member.adapterStatus === "declarative-alternative"
    ) {
      assert.equal(member.route, null);
      assert.ok(member.reason);
    }
  }
  for (const id of [
    "Project#importAEComps",
    "Project#importAllAEComps",
    "Project#importSequences",
    "Project#close",
    "Project#closeSequence",
    "Project#pauseGrowing",
  ]) {
    const member = matrix.members.find((entry) => entry.id === id);
    assert.equal(member.policy, "dedicated");
    assert.equal(member.verification.state, "pending-live-check");
  }
  const missing = matrix.members.find((entry) => entry.id === "new MogrtText");
  assert.equal(missing.verification.state, "observed-unavailable");
  assert.notEqual(missing.adapterStatus, "not-adapted"); // Catalog/routing is separate from runtime support.
});
