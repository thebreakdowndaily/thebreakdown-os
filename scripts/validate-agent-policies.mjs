#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const errors = [];
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8").replace(/^\uFEFF/, ""));
const exists = (file) => fs.existsSync(path.join(root, file));
const fail = (message) => errors.push(message);
const readText = (file) => fs.readFileSync(path.join(root, file), "utf8");

const registry = readJson(".opencode/core/registry/agents.json");
const policies = readJson(".opencode/core/registry/agent-policies.json");
const workflows = readJson(".opencode/core/registry/workflows.json");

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
    if (!binding.policies.includes(expected)) fail("Agent " + agent.id + " is missing profile policy " + expected);
  }
  for (const policyPath of binding.policies ?? []) {
    if (!exists(policyPath)) fail("Missing policy " + policyPath + " bound to " + agent.id);
  }
  const narrativeRoles = ["editorial-thinking-agent", "story-architecture-agent", "writer-agent", "editorial-review-agent"];
  if (binding.profile === "newsroom" && narrativeRoles.includes(agent.id) &&
      !(binding.policies ?? []).includes(policies.profiles.newsroom.narrativeStyleGuide)) {
    fail("Creative/editorial role " + agent.id + " is missing the narrative style guide.");
  }

  let hasPrompt = false;
  for (const key of ["prompt", "system", "manifest", "contract"]) {
    const value = agent[key];
    if (typeof value !== "string") continue;
    if (key === "prompt" || key === "system") hasPrompt = true;
    if (!value.endsWith("/") && !exists(value)) fail("Agent " + agent.id + " has missing " + key + " path: " + value);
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

for (const [legacyPath, binding] of Object.entries(policies.legacyPromptBindings ?? {})) {
  if (!exists(legacyPath)) fail("Missing legacy prompt: " + legacyPath);
  if (binding.status !== "legacy_prompt") fail("Legacy prompt " + legacyPath + " must be labelled legacy_prompt.");
  for (const policyPath of binding.policies ?? []) {
    if (!exists(policyPath)) fail("Legacy prompt " + legacyPath + " references missing policy " + policyPath);
  }
  const legacyText = exists(legacyPath) ? readText(legacyPath) : "";
  if (!legacyText.includes("Mandatory policy inheritance")) {
    fail("Legacy prompt " + legacyPath + " does not declare mandatory policy inheritance.");
  }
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

  const source = readText(workflow.file);
  const referencedAgents = [...source.matchAll(/^\s+agent:\s*([a-z0-9-]+)\s*$/gm)].map((m) => m[1]);
  for (const id of referencedAgents) {
    if (!agentIds.has(id)) fail("Workflow " + workflow.id + " references unregistered agent: " + id);
  }

  const lines = source.split(/\r?\n/);
  const onSuccessIndex = lines.findIndex((line) => /^on_success:[ \t]*$/.test(line));
  if (onSuccessIndex < 0) {
    fail("Workflow " + workflow.id + " must define on_success.publish: false.");
  } else {
    const block = [];
    for (let index = onSuccessIndex + 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.trim() && !/^[ \t]/.test(line) && !/^#/.test(line)) break;
      block.push(line);
    }
    if (!block.some((line) => /^[ \t]+publish:[ \t]*false(?:[ \t]+#.*)?$/.test(line))) {
      fail("Workflow " + workflow.id + " must explicitly set on_success.publish: false.");
    }
    if (block.some((line) => /^[ \t]+publish:[ \t]*true\b/.test(line))) {
      fail("Workflow " + workflow.id + " requests automatic publication.");
    }
  }

  const stepBlocks = [];
  let currentStep = null;
  for (const line of lines) {
    const stepMatch = /^  - id:[ \t]*([a-z0-9_-]+)[ \t]*$/.exec(line);
    if (stepMatch) {
      if (currentStep) stepBlocks.push(currentStep);
      currentStep = { id: stepMatch[1], lines: [] };
    } else if (currentStep) {
      currentStep.lines.push(line);
    }
  }
  if (currentStep) stepBlocks.push(currentStep);
  for (const step of stepBlocks) {
    if (step.id !== "publish") continue;
    const block = step.lines.join("\n");
    if (!/^[ \t]+terminal:[ \t]*true[ \t]*$/m.test(block)) {
      fail("Workflow " + workflow.id + " publish step must be terminal.");
    }
    if (/^[ \t]+agent:[ \t]*/m.test(block)) {
      fail("Workflow " + workflow.id + " terminal publish marker must not invoke an agent.");
    }
  }
}

const workflowDir = path.join(root, ".opencode/workflows");
const registeredWorkflowFiles = new Set(workflows.map((item) => item.file));
for (const filename of fs.readdirSync(workflowDir).filter((name) => name.endsWith(".yaml"))) {
  const file = ".opencode/workflows/" + filename;
  if (!registeredWorkflowFiles.has(file)) fail("Workflow file is not registered: " + file);
}

if (errors.length) {
  console.error("Agent policy validation FAILED:");
  for (const error of errors) console.error(" - " + error);
  process.exit(1);
}
console.log("Agent policy validation PASS: " + agentIds.size + " registered agents and " + workflows.length + " workflows; policy bindings, prompt paths, terminal gates and non-publishing success actions verified.");
