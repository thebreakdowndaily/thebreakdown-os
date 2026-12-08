import { NextRequest } from 'next/server';
import { handleAutopilotApprovePost } from './handlers';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  return handleAutopilotApprovePost(req, id);
}
