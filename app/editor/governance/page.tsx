import type { Metadata } from 'next';
import EosShell from '@/components/editorial/eos/EosShell';
import EosGovernanceView from '@/components/editorial/eos/EosGovernanceView';
import { authorizeWorkspace, WorkspaceAccessDenied } from '@/features/auth/workspace-server';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Editorial Governance — EOS',
};

export default async function EditorGovernancePage() {
  const access = await authorizeWorkspace('editor', '/editor/governance');
  if (!access.authorized) {
    return <WorkspaceAccessDenied surface="editor" />;
  }

  return (
    <EosShell
      title="Editorial Governance"
      subtitle="Newsroom policy standards derived from the Editorial Constitution v1.1 (locked) and the Product Quality Standard."
      pathname="/editor/governance"
    >
      <EosGovernanceView />
    </EosShell>
  );
}
