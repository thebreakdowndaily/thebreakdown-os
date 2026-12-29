import type { Metadata } from 'next';
import EosShell from '@/components/editorial/eos/EosShell';
import EosCollectionsView from '@/components/editorial/eos/EosCollectionsView';
import { authorizeWorkspace, WorkspaceAccessDenied } from '@/features/auth/workspace-server';
import {
  ensureEosSeed,
  getEosCollections,
} from '@/lib/editorial/eos/eos-store';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Editorial Collections — EOS',
};

export default async function EditorCollectionsPage() {
  const access = await authorizeWorkspace('editor', '/editor/collections');
  if (!access.authorized) {
    return <WorkspaceAccessDenied surface="editor" />;
  }

  await ensureEosSeed();
  const collections = getEosCollections();

  return (
    <EosShell
      title="Editorial Collections"
      subtitle="Dynamic rule-based collections over the canonical dataset — the query is the collection, fully reproducible."
      pathname="/editor/collections"
    >
      <EosCollectionsView collections={collections} />
    </EosShell>
  );
}
