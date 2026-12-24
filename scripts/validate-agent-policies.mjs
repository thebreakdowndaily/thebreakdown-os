#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const errors = [];
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8").replace(/^\uFEFF/, ""));
const exists = (file) => fs.existsSync(path.join(root, file));
const fail = (message) => errors.push(message);

const registryPath = ".opencode/core/registry/agents.json";
const policyRegistryPath = ".opencode/core/registry/agent-policies.json";
const workflowRegistryPath = ".opencode/core/registry/workflows.json";
const registry = readJson(registryPath);
const policies = readJson(policyRegistryPath);
const workflows = readJson(workflowRegistryPath);

if (!Array.isArray(registry)) fail("Agent registry must be an array.");
if (!Array.isArray(workflows)) fail("Workflow registry must be an array.");
if (policies.status !== "mandatory") fail("Policy registry must declare status=mandatory.");
if (!exists(policies.constitution?.path)) fail("Ratified Editorial Constitution file is missing.");

for (const policyPath of policies.globalPolicies ?? []) {
  if (!exists(policyPath)) fail("Missing global policy: " + policyPath);
}
for (const [profileName, profile] of Object.entries(policies.profiles ?? {})) {
  for (const policyPath of profile.policies ?? []) {
    if (!exists(policyPath)) fail("Missing " + profileName + " profile policy: " + policyPath);
  }
  if (profile.narrativeStyleGuide && !exists(profile.narrativeStyleGuide)) {
    fail("Missing narrative style guide for profile " + profileName);
  }
}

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
  if (!["newsroom", "workforce"].includes(binding.profile)) {
    fail("Agent " + agent.id + " has an unknown policy profile.");
  }
  if (!Array.isArray(binding.policies) || !policies.globalPolicies.every((p) => binding.policies.includes(p))) {
    fail("Agent " + agent.id + " must inherit every global policy.");
  }
  const expectedProfilePolicies = policies.profiles?.[binding.profile]?.policies ?? [];
  for (const expected of expectedProfilePolicies) {
    if (!binding.policies.includes(expected)) {
      fail("Agent " + agent.id + " is missing profile policy " + expected);
    }
  }
  for (const policyPath of binding.policies ?? []) {
    if (!exists(policyPath)) fail("Missing policy " + policyPath + " bound to " + agent.id);
  }
  if (binding.profile === "newsroom" && binding.policies.includes(policies.profiles.newsroom.narrativeStyleGuide) === false &&
      ["editorial-thinking-agent", "story-architecture-agent", "writer-agent", "editorial-review-agent"].includes(agent.id)) {
    fail("Creative/editorial role " + agent.id + " is missing the narrative style guide.");
  }

  let hasPrompt = false;
  for (const key of ["prompt", "system", "manifest", "contract"]) {
    const value = agent[key];
    if (typeof value !== "string") continue;
    if (key === "prompt" || key === "system") hasPrompt = true;
    if (value.endsWith("/")) continue;
    if (!exists(value)) fail("Agent " + agent.id + " has missing " + key + " path: " + value);
  }
  if (!hasPrompt) fail("Agent " + agent.id + " has no prompt or system path.");
  for (const [key, value] of Object.entries(agent.engine ?? {})) {
    if (typeof value === "string" && !value.endsWith("/") && !exists(value)) {
      fail("Agent " + agent.id + " has missing engine path " + key + ": " + value);
    }
  }
}

for (const id of Object.keys(policies.agents ?? {})) {
  if (!agentIds.has(id)) fail("Policy registry references unregistered agent: " + id);
}
if (agentIds.size !== Object.keys(policies.agents ?? {}).length) {
  fail("Policy coverage mismatch: " + agentIds.size + " registered agents, " + Object.keys(policies.agents ?? {}).length + " bindings.");
}

const workflowIds = new Set();
for (const workflow of workflows) {
  if (!workflow?.id || !workflow?.file) {
    fail("Workflow registry contains an entry without id or file.");
    continue;
  }
  if (workflowIds.has(workflow.id)) fail("Duplicate workflow id: " + workflow.id);
  workflowIds.add(workflow.id);
  if (!exists(workflow.file)) {
    fail("Workflow " + workflow.id + " points to missing file: " + workflow.file);
    continue;
  }
  const source = fs.readFileSync(path.join(root, workflow.file), "utf8");
  const referencedAgents = [...source.matchAll(/^\s+agent:\s*([a-z0-9-]+)\s*$/gm)].map((m) => m[1]);
  for (const id of referencedAgents) {
    if (!agentIds.has(id)) fail("Workflow " + workflow.id + " references unregistered agent: " + id);
  }
  if (!/^\s*on_success:\s*$(?:\r?\n)\s+publish:\s*false\s*$/m.test(source)) {
    fail("Workflow " + workflow.id + " must explicitly set on_success.publish: false.");
  }
  if (/^\s+publish:\s*true\s*$/m.test(source)) {
    fail("Workflow " + workflow.id + " requests automatic publication.");
  }

  const stepBlocks = [...source.matchAll(/^\s+- id:\s*([a-z0-9_-]+)\s*\n((?:(?!^\s+- id:)[^\n]*\n)*)/gm)];
  for (const match of stepBlocks) {
    if (match[1] !== "publish") continue;
    const block = match[2];
    if (!/^\s+terminal:\s*true\s*$/m.test(block)) {
      fail("Workflow " + workflow.id + " publish step must be terminal.");
    }
    if (/^\s+agent:\s*/m.test(block)) {
      fail("Workflow " + workflow.id + " terminal publish marker must not invoke an agent.");
    }
  }
}

const registryWorkflowFiles = new Set(workflows.map((item) => item.file));
const onDiskWorkflowFiles = fs.readdirSync(path.join(root, ".opencode/workflows"))
  .filter((name) => name.endsWith(".yaml"))
  .map((name) => ".opencode/workflows/" + name);
for (const file of onDiskWorkflowFiles) {
  if (!registryWorkflowFiles.has(file)) fail("Workflow file is not registered: " + file);
}

if (errors.length) {
  console.error("Agent policy validation FAILED:");
  for (const error of errors) console.error(" - " + error);
  process.exit(1);
}
console.log("Agent policy validation PASS: " + agentIds.size + " registered agents and " + workflows.length + " workflows; policy bindings, prompt paths, terminal gates and non-publishing success actions verified.");
