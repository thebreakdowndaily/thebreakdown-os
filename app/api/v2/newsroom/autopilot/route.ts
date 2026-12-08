import { NextRequest } from 'next/server';
import { handleAutopilotPost } from './handlers';

export async function POST(req: NextRequest) {
  return handleAutopilotPost(req);
}
