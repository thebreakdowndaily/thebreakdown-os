'use client';

import React, { useCallback, useEffect, useState } from 'react';
import type { StoryProductionRun, AutopilotOutboxEntry } from '@/services/editorial/topic-autopilot';

export interface AutopilotOperationsPanelProps {
  mode: 'runs' | 'diagnostics';
  userRole?: string;
}

interface HealthSnapshot {
  status: string;
  check: string;
  commitSha?: string;
  timestamp?: string;
  subsystems?: Record<string, string>;
}

export function AutopilotOperationsPanel({ mode, userRole = 'reporter' }: AutopilotOperationsPanelProps) {
  const [runs, setRuns] = useState<StoryProductionRun[]>([]);
  const [deadLetters, setDeadLetters] = useState<AutopilotOutboxEntry[]>([]);
  const [countsByStage, setCountsByStage] = useState<Record<string, number>>({});
  const [health, setHealth] = useState<HealthSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  const [topic, setTopic] = useState('');
  const [category, setCategory] = useState('policy');
  const [storyType, setStoryType] = useState<'briefing' | 'analysis' | 'explainer' | 'standard'>('briefing');
  const [submitting, setSubmitting] = useState(false);

  const canApprove = ['editor', 'managing_editor', 'owner'].includes(userRole);

  const refreshData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [runsRes, healthRes] = await Promise.all([
        fetch('/api/v2/newsroom/autopilot?limit=50'),
        fetch('/api/health'),
      ]);

      if (runsRes.ok) {
        const data = await runsRes.json();
        setRuns(data.runs || []);
        setDeadLetters(data.deadLetterOutbox || []);
        setCountsByStage(data.countsByStage || {});
      } else {
        const errBody = await runsRes.json().catch(() => ({}));
        setError(errBody.detail || errBody.error || `Failed to load production runs (HTTP ${runsRes.status})`);
      }

      const healthBody = await healthRes.json().catch(() => null);
      if (healthBody) setHealth(healthBody);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to connect to newsroom API');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshData();
  }, [refreshData]);

  const handleSubmitTopic = async (e: React.FormEvent) => {
    e.preventDefault();
    if (topic.trim().length < 3) return;
    setSubmitting(true);
    setActionMsg(null);
    setError(null);
    try {
      const res = await fetch('/api/v2/newsroom/autopilot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: topic.trim(), category, storyType }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.detail || body.error || `Topic submission failed (HTTP ${res.status})`);
      } else {
        setTopic('');
        setActionMsg(`Run ${body.run?.id} created at stage: ${body.run?.stage}`);
        await refreshData();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleApproveRun = async (runId: string) => {
    setActionMsg(null);
    setError(null);
    const res = await fetch(`/api/v2/newsroom/autopilot/${runId}/approve`, { method: 'POST' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(body.error || `Approval blocked (HTTP ${res.status})`);
    } else {
      setActionMsg(`Run ${runId} approved & published.`);
    }
    await refreshData();
  };

  const handleCancelRun = async (runId: string) => {
    setActionMsg(null);
    setError(null);
    const res = await fetch(`/api/v2/newsroom/autopilot/${runId}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Cancelled from Editorial Desk' }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(body.error || `Cancellation failed (HTTP ${res.status})`);
    } else {
      setActionMsg(`Run ${runId} cancelled.`);
    }
    await refreshData();
  };

  if (mode === 'diagnostics') {
    return (
      <section aria-label="System Diagnostics & Outbox Health" style={{ gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 700 }}>Newsroom Persistence, Outbox &amp; Readiness Diagnostics</h2>
          <button
            type="button"
            onClick={() => void refreshData()}
            style={{ padding: '6px 12px', borderRadius: '6px', border: '1px solid #d1d5db', background: '#fff', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
          >
            Refresh Diagnostics
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
          <div style={{ padding: '14px', borderRadius: '8px', border: '1px solid #e5e7eb', background: '#fff' }}>
            <div style={{ fontSize: '11px', color: '#6b7280', textTransform: 'uppercase' }}>Live Readiness (/api/health)</div>
            <div style={{ fontSize: '18px', fontWeight: 700, marginTop: '4px', color: health?.status === 'healthy' ? '#047857' : '#b91c1c' }}>
              {health?.status || (loading ? 'Checking...' : 'Unavailable')}
            </div>
            <div style={{ fontSize: '11px', color: '#6b7280', marginTop: '4px' }}>
              Commit: {health?.commitSha ? health.commitSha.slice(0, 8) : 'N/A'}
            </div>
          </div>

          <div style={{ padding: '14px', borderRadius: '8px', border: '1px solid #e5e7eb', background: '#fff' }}>
            <div style={{ fontSize: '11px', color: '#6b7280', textTransform: 'uppercase' }}>Persisted Production Runs</div>
            <div style={{ fontSize: '18px', fontWeight: 700, marginTop: '4px' }}>{runs.length}</div>
            <div style={{ fontSize: '11px', color: '#6b7280', marginTop: '4px' }}>
              Awaiting review: {countsByStage.awaiting_human_approval || 0} · Blocked/Failed: {(countsByStage.blocked || 0) + (countsByStage.failed || 0)}
            </div>
          </div>

          <div style={{ padding: '14px', borderRadius: '8px', border: '1px solid #e5e7eb', background: '#fff' }}>
            <div style={{ fontSize: '11px', color: '#6b7280', textTransform: 'uppercase' }}>Dead-Letter Outbox Effects</div>
            <div style={{ fontSize: '18px', fontWeight: 700, marginTop: '4px', color: deadLetters.length > 0 ? '#b91c1c' : '#047857' }}>
              {deadLetters.length}
            </div>
            <div style={{ fontSize: '11px', color: '#6b7280', marginTop: '4px' }}>
              {deadLetters.length === 0 ? 'Zero dead-lettered effects' : 'Requires operator requeue'}
            </div>
          </div>
        </div>

        {error && (
          <div role="alert" style={{ padding: '10px 14px', borderRadius: '6px', background: '#fef2f2', color: '#991b1b', fontSize: '12px' }}>
            {error}
          </div>
        )}
      </section>
    );
  }

  return (
    <section aria-label="Production Runs & Assignments" style={{ gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <form
        onSubmit={handleSubmitTopic}
        style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', padding: '14px', background: '#fff', borderRadius: '8px', border: '1px solid #e5e7eb' }}
      >
        <input
          type="text"
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          placeholder="Submit news topic to durable autopilot..."
          aria-label="News topic"
          style={{ flex: '1 1 260px', padding: '8px 10px', borderRadius: '6px', border: '1px solid #d1d5db', fontSize: '13px' }}
        />
        <select
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          aria-label="Category"
          style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #d1d5db', fontSize: '13px', background: '#fff' }}
        >
          <option value="policy">Policy</option>
          <option value="economy">Economy</option>
          <option value="governance">Governance</option>
          <option value="technology">Technology</option>
          <option value="environment">Environment</option>
        </select>
        <select
          value={storyType}
          onChange={(e) => setStoryType(e.target.value as any)}
          aria-label="Story type"
          style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #d1d5db', fontSize: '13px', background: '#fff' }}
        >
          <option value="briefing">Briefing</option>
          <option value="analysis">Analysis</option>
          <option value="explainer">Explainer</option>
          <option value="standard">Standard</option>
        </select>
        <button
          type="submit"
          disabled={submitting || topic.trim().length < 3}
          style={{ padding: '8px 14px', borderRadius: '6px', border: 'none', background: '#111827', color: '#fff', fontSize: '13px', fontWeight: 600, cursor: 'pointer' }}
        >
          {submitting ? 'Starting Run...' : 'Start Production Run'}
        </button>
        <button
          type="button"
          onClick={() => void refreshData()}
          style={{ padding: '8px 12px', borderRadius: '6px', border: '1px solid #d1d5db', background: '#fff', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
        >
          Refresh
        </button>
      </form>

      {actionMsg && (
        <div role="status" style={{ padding: '10px 14px', borderRadius: '6px', background: '#ecfdf5', color: '#065f46', fontSize: '12px' }}>
          {actionMsg}
        </div>
      )}
      {error && (
        <div role="alert" style={{ padding: '10px 14px', borderRadius: '6px', background: '#fef2f2', color: '#991b1b', fontSize: '12px' }}>
          {error}
        </div>
      )}

      {loading ? (
        <div style={{ padding: '24px', textAlign: 'center', fontSize: '13px', color: '#6b7280' }}>Loading persisted production runs...</div>
      ) : runs.length === 0 ? (
        <div style={{ padding: '24px', textAlign: 'center', fontSize: '13px', color: '#6b7280', background: '#fff', borderRadius: '8px', border: '1px dashed #d1d5db' }}>
          No persisted StoryProductionRun records found. Submit a topic above to begin an evidence-backed workflow.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {runs.map((run) => (
            <article
              key={run.id}
              style={{ padding: '14px', background: '#fff', borderRadius: '8px', border: '1px solid #e5e7eb', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px', alignItems: 'center' }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: '14px' }}>{run.topic}</strong>
                  <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: '#f3f4f6', color: '#111827' }}>
                    {run.stage}
                  </span>
                  <span style={{ fontSize: '11px', color: '#6b7280' }}>v{run.version} · {run.category}</span>
                </div>
                <div style={{ fontSize: '12px', color: '#4b5563', marginTop: '4px' }}>
                  Sources: {run.sourcesCount} · Claims: {run.claimsCount} · Contradictions: {run.contradictionsCount}
                  {run.storySlug ? ` · Story: /story/${run.storySlug}` : ''}
                </div>
                {run.lastError && (
                  <div style={{ fontSize: '11px', color: '#b91c1c', marginTop: '4px' }}>{run.lastError}</div>
                )}
              </div>

              <div style={{ display: 'flex', gap: '8px' }}>
                {canApprove && (run.stage === 'awaiting_human_approval' || run.stage === 'blocked') && (
                  <button
                    type="button"
                    onClick={() => void handleApproveRun(run.id)}
                    style={{ padding: '6px 12px', borderRadius: '6px', border: 'none', background: '#047857', color: '#fff', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
                  >
                    Approve &amp; Publish
                  </button>
                )}
                {run.stage !== 'published' && run.stage !== 'publishing' && (
                  <button
                    type="button"
                    onClick={() => void handleCancelRun(run.id)}
                    style={{ padding: '6px 12px', borderRadius: '6px', border: '1px solid #d1d5db', background: '#fff', color: '#374151', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
                  >
                    Cancel Run
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
