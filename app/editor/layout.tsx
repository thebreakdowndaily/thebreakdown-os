import React from 'react';
import { authorizeWorkspace, WorkspaceAccessDenied } from '@/features/auth/workspace-server';

export default async function EditorLayout({ children }: { children: React.ReactNode }) {
  const access = await authorizeWorkspace('editor', '/editor');
  if (!access.authorized) {
    return <WorkspaceAccessDenied surface="editor" />;
  }
  return <>{children}</>;
}
