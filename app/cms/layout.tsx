import React from 'react';
import CMSHeaderShell from '@/components/cms/CMSHeaderShell';
import { authorizeWorkspace, WorkspaceAccessDenied } from '@/features/auth/workspace-server';
import { intelRoleLabel } from '@/features/auth/roles';

export default async function CMSLayout({ children }: { children: React.ReactNode }) {
  const access = await authorizeWorkspace('cms', '/cms');
  if (!access.authorized) {
    return <WorkspaceAccessDenied surface="cms" />;
  }

  const roleLabel = intelRoleLabel(access.principal.role) || 'Editorial Staff';
  const userDisplay = access.principal.name || access.principal.email || roleLabel;
  const userInitial = userDisplay.trim().slice(0, 1).toUpperCase() || 'S';

  return (
    <CMSHeaderShell
      roleLabel={roleLabel}
      userInitial={userInitial}
      userDisplay={userDisplay}
    >
      {children}
    </CMSHeaderShell>
  );
}
