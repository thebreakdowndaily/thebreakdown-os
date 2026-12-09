import { NextRequest } from 'next/server';
import { handleAutopilotOutboxRequeuePost } from './handlers';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  return handleAutopilotOutboxRequeuePost(req, id);
}
