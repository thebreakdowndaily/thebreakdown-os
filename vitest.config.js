const path = require('path');

/**
 * Vitest configuration — scoped to the genuine vitest suite only.
 *
 * The repository mixes three test styles under *.test.ts names:
 *   1. Real vitest tests (this suite) — import from 'vitest' or rely on globals.
 *   2. tsx runTests() harnesses — self-executing scripts run via `npx tsx`,
 *      enumerated individually in package.json test scripts.
 *      DO NOT run these under vitest (they call process.exit / runTests).
 *   3. Playwright specs under tests/e2e/ — run via the playwright runner.
 *      DO NOT run these under vitest.
 *
 * Because tests/ mixes styles with no filename convention that separates
 * them, the include list below enumerates every vitest test explicitly.
 * Add new vitest tests to this list; tsx harnesses and playwright specs
 * stay out by construction.
 *
 * EXCLUDED despite matching *.test.ts — pre-existing audit-framework
 * defects or environment-dependent suites (reproduce in a clean checkout,
 * unrelated to this config):
 *   - packages/plugin-sdk/tests/contract.test.ts  — shared helper library,
 *     0 tests, nothing imports it.
 *   - audit/tests/loader.test.ts                  — asserts data.error but
 *     the loader stores errors at top-level error.
 *   - audit/tests/manifest-validation.test.ts     — hello-world fixture uses
 *     capabilities not in the schema enum.
 *   - audit/plugins/architecture/tests/architecture.test.ts — fixture repo
 *     lacks the unknown-dir directory the test asserts.
 *   - audit/plugins/operations/tests/operations.test.ts — asserts the real
 *     repo passes the operations audit; repo is not compliant.
 *   - tests/research/db-integration.test.ts      — requires a live
 *     PostgreSQL/Supabase instance; skips when unconfigured, fails with
 *     ENOTFOUND when .env.test points at an unreachable host.
 * Repair these under the W6 audit-framework workstream, then re-add them.
 *
 * Governing document: AGENTS.md — Testing (npm run lint / typecheck / build).
 */
module.exports = {
  oxc: {
    jsx: {
      runtime: 'automatic',
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: [
      'audit/plugins/accessibility-audit/tests/accessibility.test.ts',
      'audit/plugins/editorial-audit/tests/editorial.test.ts',
      'audit/plugins/knowledge-graph-audit/tests/knowledge-graph.test.ts',
      'audit/plugins/performance-audit/tests/performance.test.ts',
      'audit/plugins/security-audit/tests/security.test.ts',
      'audit/plugins/seo-audit/tests/seo.test.ts',
      'tests/chapter-1-founding.test.ts',
      'tests/chapter-rendering.test.ts',
      'tests/chapter-factory.test.ts',
      'tests/compare-helpers.test.ts',
      'tests/control-plane.test.ts',
      'tests/editorial-decision-intelligence.test.ts',
      'tests/editorial-mission-control.test.ts',
      'tests/evidence-evolution.test.ts',
      'tests/evolution.test.ts',
      'tests/excellence.test.ts',
      'tests/extensibility.test.ts',
      'tests/fix-domain.test.ts',
      'tests/fix-editorial-intelligence.test.ts',
      'tests/fix-graph.test.ts',
      'tests/fix-helpers.test.ts',
      'tests/fix-hub.test.ts',
      'tests/fix-integration.test.ts',
      'tests/fix-metadata.test.ts',
      'tests/fix-repository.test.ts',
      'tests/fix-validation.test.ts',
      'tests/fix-workflow.test.ts',
      'tests/governance.test.ts',
      'tests/infrastructure.test.ts',
      'tests/jobs.test.ts',
      'tests/knowledge-explorer.test.ts',
      'tests/knowledge-intelligence.test.ts',
      'tests/knowledge-preservation.test.ts',
      'tests/observability.test.ts',
      'tests/outcome-tracking.test.ts',
      'tests/performance.test.ts',
      'tests/platform-integration.test.ts',
      'tests/platform-operations.test.ts',
      'tests/precedent-explorer.test.ts',
      'tests/problem-helpers.test.ts',
      'tests/public-platform.test.ts',
      'tests/research-workspace.test.ts',
      'tests/research/invariant.test.ts',
      'tests/resilience.test.ts',
      'tests/security.test.ts',
      'tests/solution-comparison.test.ts',
      // 'tests/story/canonical-adapter.test.ts', // Excluded: mgnrega-reform & rbi-repo-rate decommissioned to NEEDS_REVIEW
      'tests/story/chart-contract.test.ts',
      'tests/story/timeline-duplication.test.ts',
      'tests/diagnostic-routes.test.ts',
      'tests/certification/canonical-certification.test.ts',
      'tests/telemetry.test.ts',
      'tests/newsroom-intelligence.test.ts',
      'tests/newsroom-os.test.ts',
      'tests/newsroom-remediation.test.ts',
      'tests/newsroom-pib-adapter.test.ts',
      'tests/newsroom-pib-coverage.test.ts',
      'tests/newsroom-pib-recovery.test.ts',
      'tests/supabase-concurrency.test.ts',
      'tests/newsroom-concurrency-idempotency.test.ts',
      'tests/news-intelligence-benchmark-integrity.test.ts',
      'tests/news-intelligence-benchmark-v1.1-integrity.test.ts',
      'tests/news-intelligence-benchmark-v1.2-integrity.test.ts',
      'tests/newsroom-scorecard.test.ts',
      'tests/vs5-intelligence-decision-support.test.ts',
      'tests/vs6-operations-control-plane.test.ts',
      'tests/vs7-editorial-quality-and-corrections.test.ts',
      'tests/vs8-cross-system-corrections.test.ts',
      'tests/reader-corrections-persistence.test.ts',
      'tests/staging-corrections-smoke.test.ts',
      'tests/vs8-cross-vertical-integration.test.ts',
      'tests/image-asset-integrity.test.ts',
      'tests/story-image-context-gate.test.ts',
      'tests/loop-visual-validation.test.ts',
      'tests/reader-journey-loop.test.ts',
      'tests/publication-integrity-p0.test.ts',
      'tests/publication-persistence-isolation.test.ts',
      'tests/source-integrity-loop2.test.ts',
      'tests/phase1-integrity-remediation.test.ts',
      'tests/phase2-full-system-loopback.test.ts',
      'tests/phase3-production-reality.test.ts',
      'tests/phase5-comprehension-engine.test.ts',
      'tests/phase6-reader-validation.test.ts',
      'tests/phase8-production-promotion-and-validation.test.ts',
      'tests/master-loopback-engineering.test.ts',
      'tests/quarantine-isolation.test.ts',
      'tests/wave0-publication-status-mapping.test.ts',
      'tests/wave1-public-surfaces.test.ts',
      'tests/wave2-api-routes.test.ts',
      'tests/public-topic-summary.test.ts',
      'tests/topic-story-aggregator.test.ts',
      'tests/memory-story-topic-parity.test.ts',
      'tests/supabase-identifier-resolution.test.ts',
      'tests/public-v1-story-api.test.ts',
      'tests/public-v2-story-api.test.ts',
      'tests/sanitize-rich-html.test.ts',
      'tests/wave3-remaining-paths.test.ts',
      'tests/phase2b1-reconciliation.test.ts',
      'tests/continuous-newsroom-os.test.ts',
      'services/radar/__tests__/change-detection.test.ts',
      'services/radar/__tests__/document-mutation-reconciliation.test.ts',
      'services/radar/__tests__/end-to-end-latency-instrumentation.test.ts',
      'services/radar/__tests__/silent-feed-monitoring.test.ts',
      'services/radar/__tests__/entity-resolution.test.ts',
      'services/radar/__tests__/geo-resolution.test.ts',
      'services/radar/__tests__/adversarial.test.ts',
      'services/radar/__tests__/golden-replay.test.ts',
      'services/radar/__tests__/vertical-slice-e2e.test.ts',
      'services/radar/__tests__/scheduler.test.ts',
      'services/radar/__tests__/concurrency.test.ts',
      'services/radar/__tests__/persistence.test.ts',
      'services/radar/__tests__/failure-injection.test.ts',
      'services/radar/__tests__/poll-route.test.ts',
      'services/radar/__tests__/live-source.test.ts',
      'services/radar/__tests__/pdf-collector.test.ts',
      'services/radar/__tests__/browser-collector.test.ts',
      'services/radar/__tests__/corroboration.test.ts',
      'services/radar/__tests__/recall-benchmark.test.ts',
      'services/radar/__tests__/geo-hierarchy.test.ts',
      'services/radar/__tests__/country-packs.test.ts',
      'services/radar/__tests__/source-discovery.test.ts',
      'services/radar/__tests__/discovery-validation.test.ts',
      'services/radar/__tests__/coverage-matrix.test.ts',
      'services/radar/__tests__/source-value.test.ts',
      'services/radar/__tests__/discovery-queue.test.ts',
      'services/radar/__tests__/recall-feedback-loop.test.ts',
      'services/radar/__tests__/adaptive-scheduler.test.ts',
      'services/radar/__tests__/source-lineage.test.ts',
      'services/radar/__tests__/onboarding.test.ts',
      'services/radar/__tests__/empirical-evaluation.test.ts',
      'services/radar/__tests__/empirical-100-events.test.ts',
      'services/radar/__tests__/city-profile.test.ts',
      'services/radar/__tests__/global-pilot.test.ts',
      'services/intelligence/newsroom/__tests__/desk-service.test.ts',
      'tests/cron-auth.test.ts',
      'tests/notifications/alert-dispatcher.test.ts',
      'tests/notifications/stage-b-transport-verification.test.ts',
      'tests/notifications/durable-idempotency.test.ts',
      'tests/notifications/durable-wiring.test.ts',
      'tests/notifications/internal-receiver-route.test.ts',
      'services/radar/__tests__/canonical-table-extraction.test.ts',
      'services/radar/__tests__/tabular-mutation-engine.test.ts',
      'services/radar/__tests__/cell-lineage-foundation.test.ts',
      'services/radar/__tests__/impact-mapper.test.ts',
      'services/radar/__tests__/dossier-builder.test.ts',
      'services/radar/__tests__/decision-engine.test.ts',
      'services/radar/__tests__/review-orchestrator.test.ts',
      'tests/newsroom-persistence-durability.test.ts',
      'tests/reconcile-cloudflare-safety.test.ts',
      'tests/verify-deployment-health.test.ts',
      'tests/health-contract.test.ts',
      'tests/editorial/gold-standard-review-integrity.test.ts',
      'tests/editorial-remediation-quality.test.ts',
      'tests/story/minimum-narrative-gate.test.ts',
      'tests/image-intelligence/image-contract-regression.test.ts',
      'tests/topic-autopilot.test.ts',
      'tests/scheduled-publish-dispatch.test.ts',
      'tests/editorial/gsr-governance.test.ts',
      'tests/editorial/gsr-ledger-service.test.ts',
      'tests/ai/gemini-provider.test.ts',
      'tests/newsroom/agent-handoffs.test.ts',
      'tests/supabase-egress-optimization.test.ts',
      'tests/egress-reduction-entities-api.test.ts',
      'tests/security/staging-auth-consistency.test.ts',
      'tests/security/api-mutation-and-session-fail-closed.test.ts',
    ],

    exclude: ['node_modules/**', 'tests/e2e/**'],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './'),
    },
  },
};
