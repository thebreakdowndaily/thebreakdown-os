import { buildKnowledgeDashboard, computeInstitutionalTrustIndex } from '@/features/editorial/knowledge-service';
import KnowledgeMissionControl from '@/components/editorial/KnowledgeMissionControl';
import { authorizeWorkspace, WorkspaceAccessDenied } from '@/features/auth/workspace-server';

export const dynamic = 'force-dynamic';

export default async function KnowledgeEditorialPage() {
  const access = await authorizeWorkspace('editorial', '/editorial/knowledge');
  if (!access.authorized) {
    return <WorkspaceAccessDenied surface="editorial" />;
  }

  const data = buildKnowledgeDashboard();
  const trustIndex = computeInstitutionalTrustIndex();

  return <KnowledgeMissionControl chapters={data.chapters} trustIndex={trustIndex} />;
}
