import { bootstrapServices } from '@/services/bootstrap';
import CMSShell from '@/components/cms/CMSShell';
import StoryListClient from './StoryListClient';
import { authorizeWorkspace, WorkspaceAccessDenied } from '@/features/auth/workspace-server';

export const dynamic = 'force-dynamic';

export default async function CMSStoryListPage() {
  const access = await authorizeWorkspace('cms', '/cms/stories');
  if (!access.authorized) {
    return <WorkspaceAccessDenied surface="cms" />;
  }

  const services = await bootstrapServices();
  const allStoriesRes = await services.stories.getStories({ pageSize: 100 });
  const stories = allStoriesRes.data;

  return (
    <CMSShell stories={stories}>
      <StoryListClient initialStories={stories} />
    </CMSShell>
  );
}
