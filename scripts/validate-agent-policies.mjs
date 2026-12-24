#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const errors = [];
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8").replace(/^\uFEFF/, ""));
const exists = (file) => fs.existsSync(path.join(root, file));
const fail = (message) => errors.push(message);

const registry = readJson(".opencode/core/registry/agents.json");
const policies = readJson(".opencode/core/registry/agent-policies.json");
const workflows = readJson(".opencode/core/registry/workflows.json");

if (!Array.isArray(registry)) fail("Agent registry must be a JSON array.");
if (policies.status !== "mandatory") fail("Policy registry must declare status=mandatory.");
if (!exists(policies.constitution.path)) fail("Ratified Editorial Constitution file is missing.");

const agentIds = new Set();
for (const agent of registry) {
  if (!agent?.id) {
    fail("Agent registry contains an entry without an id.");
    continue;
  }
  if (agentIds.has(agent.id)) fail("Duplicate agent id: " + agent.id);
  agentIds.add(agent.id);

  const binding = policies.agents?.[agent.id];
  if (!binding) {
    fail("No policy binding for registered agent: " + agent.id);
    continue;
  }
  if (!Array.isArray(binding.policies) || !policies.globalPolicies.every((p) => binding.policies.includes(p))) {
    fail("Agent " + agent.id + " must inherit every global policy.");
  }
  for (const policy of binding.policies ?? []) {
    if (!exists(policy)) fail("Missing policy " + policy + " bound to " + agent.id);
  }

  for (const key of ["prompt", "system", "manifest", "contract"]) {
    const value = agent[key];
    if (typeof value === "string" && value.endsWith("/")) continue;
    if (typeof value === "string" && !exists(value)) {
      fail("Agent " + agent.id + " has missing " + key + " path: " + value);
    }
  }
  for (const [key, value] of Object.entries(agent.engine ?? {})) {
    if (typeof value === "string" && !value.endsWith("/") && !exists(value)) {
      fail("Agent " + agent.id + " has missing engine path " + key + ": " + value);
    }
  }
}

for (const id of Object.keys(policies.agents ?? {})) {
  if (!agentIds.has(id)) fail("Policy registry references unregistered agent: " + id);
}

for (const workflow of workflows ?? []) {
  if (!exists(workflow.file)) {
    fail("Workflow " + workflow.id + " points to missing file: " + workflow.file);
    continue;
  }
  const source = fs.readFileSync(path.join(root, workflow.file), "utf8");
  const referencedAgents = [...source.matchAll(/^\s+agent:\s*([a-z0-9-]+)\s*$/gm)].map((m) => m[1]);
  for (const id of referencedAgents) {
    if (!agentIds.has(id)) fail("Workflow " + workflow.id + " references unregistered agent: " + id);
  }
  if (/^\s*publish:\s*true\s*$/m.test(source)) {
    fail("Workflow " + workflow.id + " requests automatic publication. Use publish: false and human approval.");
  }
}

if (agentIds.size !== Object.keys(policies.agents ?? {}).length) {
  fail("Policy coverage mismatch: " + agentIds.size + " registered agents, " + Object.keys(policies.agents ?? {}).length + " policy bindings.");
}

if (errors.length) {
  console.error("Agent policy validation FAILED:");
  for (const error of errors) console.error(" - " + error);
  process.exit(1);
}

console.log("Agent policy validation PASS: " + agentIds.size + " agents mapped; " + workflows.length + " workflows checked; all policy and prompt paths resolve; automatic publication disabled.");
