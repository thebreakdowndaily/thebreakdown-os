import { describe, it, expect } from 'vitest';
import { NextRequest } from 'next/server';
import {
  executeAgentHandoff,
  NEWSROOM_WORKFLOW_ORDER,
  SPECIALIST_AGENT_CONTRACTS,
  SPECIALIST_AGENT_POLICY_BINDINGS,
} from '@/services/intelligence/newsroom/agent-handoffs';
import { InMemoryTopicAutopilotStore } from '@/services/editorial/topic-autopilot';
import { handleAutopilotGet } from '@/app/api/v2/newsroom/autopilot/handlers';
import type { Principal } from '@/features/auth/principal';

const EDITOR: Principal = {
  userId: 'u-ed-1',
  email: 'editor@thebreakdown.in',
  name: 'Editor',
  role: 'editor',
  isSuperAdmin: false,
  status: 'active',
  organizationId: null,
};

describe('Specialist Agent Handoffs & Dashboard Runs API (Phase 6)', () => {
  it('covers all 5 newsroom desks and prohibits direct publication or self-approval', () => {
    const desks = new Set(Object.values(SPECIALIST_AGENT_CONTRACTS).map(c => c.desk));
    expect(desks.size).toBe(5);
    expect(NEWSROOM_WORKFLOW_ORDER[0]).toBe('topic');
    expect(NEWSROOM_WORKFLOW_ORDER[NEWSROOM_WORKFLOW_ORDER.length - 1]).toBe('post_publication_monitoring');

    for (const contract of Object.values(SPECIALIST_AGENT_CONTRACTS)) {
      expect(contract.canPublishDirectly).toBe(false);
      expect(contract.canApproveOwnWork).toBe(false);
    }
  });

  it('binds every specialist role to mandatory newsroom policies and records them on handoff events', () => {
    const specialistIds = Object.keys(SPECIALIST_AGENT_CONTRACTS);
    expect(Object.keys(SPECIALIST_AGENT_POLICY_BINDINGS).sort()).toEqual(specialistIds.sort());

    const universal = '.opencode/policies/universal-agent-integrity.md';
    const constitution = '.opencode/policies/editorial-constitution-inheritance.md';
    const narrative = '.opencode/policies/narrative-style-guide.md';

    for (const [id, binding] of Object.entries(SPECIALIST_AGENT_POLICY_BINDINGS)) {
      expect(binding.profile).toBe('newsroom');
      expect(binding.version).toBe('1.0');
      expect(binding.policyPaths).toContain(universal);
      expect(binding.policyPaths).toContain(constitution);
      if (['editor_in_chief', 'managing_editor', 'assignment_editor', 'reporter',
        'investigative_reporter', 'live_desk_editor', 'copy_editor',
        'standards_ethics_editor', 'independent_editorial_reviewer'].includes(id)) {
        expect(binding.policyPaths).toContain(narrative);
      }
    }

    const result = executeAgentHandoff({
      runId: 'run-policy-binding',
      fromAgent: 'desk_researcher',
      toAgent: 'source_verification_specialist',
      actorId: 'system',
      evidenceSufficient: true,
    });

    expect(result.allowed).toBe(true);
    expect(result.event.policyBindings.version).toBe('1.0');
    expect(result.event.policyBindings.from).toContain(universal);
    expect(result.event.policyBindings.to).toContain(constitution);
  });

  it('blocks author self-approval, halts on insufficient evidence, and escalates high legal risk', () => {
    const selfRes = executeAgentHandoff({
      runId: 'run-1',
      fromAgent: 'reporter',
      toAgent: 'independent_fact_checker',
      actorId: 'author-1',
      authorId: 'author-1',
    });
    expect(selfRes.allowed).toBe(false);
    expect(selfRes.event.status).toBe('blocked');

    const evRes = executeAgentHandoff({
      runId: 'run-1',
      fromAgent: 'desk_researcher',
      toAgent: 'source_verification_specialist',
      actorId: 'sys',
      evidenceSufficient: false,
    });
    expect(evRes.allowed).toBe(false);
    expect(evRes.event.status).toBe('blocked');

    const legalRes = executeAgentHandoff({
      runId: 'run-1',
      fromAgent: 'standards_ethics_editor',
      toAgent: 'legal_risk_reviewer',
      actorId: 'u-legal',
      legalRiskHigh: true,
    });
    expect(legalRes.allowed).toBe(false);
    expect(legalRes.event.status).toBe('escalated');
  });

  it('lists persisted production runs and dead-letter counts via GET /api/v2/newsroom/autopilot', async () => {
    const store = new InMemoryTopicAutopilotStore();
    await store.claimOrCreateRun(
      {
        id: '33333333-3333-4333-8333-333333333333',
        idempotencyKey: 'list-test-1',
        topic: 'RBI Digital Lending Guidelines',
        storyType: 'briefing',
        category: 'economy',
        requestedBy: EDITOR.userId,
        stage: 'awaiting_human_approval',
        version: 1,
        attempts: 1,
        sourcesCount: 4,
        claimsCount: 5,
        contradictionsCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        runId: '33333333-3333-4333-8333-333333333333',
        eventType: 'autopilot.awaiting_human_approval',
        actorId: EDITOR.userId,
        fromStage: 'gate_evaluated',
        toStage: 'awaiting_human_approval',
        createdAt: new Date().toISOString(),
      },
    );

    const res = await handleAutopilotGet(
      new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot'),
      { getPrincipal: async () => EDITOR, getStore: () => store },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.runs.length).toBe(1);
    expect(body.countsByStage.awaiting_human_approval).toBe(1);
    expect(Array.isArray(body.deadLetterOutbox)).toBe(true);
  });
});
