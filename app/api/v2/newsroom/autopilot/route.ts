import { NextRequest } from 'next/server';
import { handleAutopilotGet, handleAutopilotPost } from './handlers';

export async function GET(req: NextRequest) {
  return handleAutopilotGet(req);
}

export async function POST(req: NextRequest) {
  return handleAutopilotPost(req);
}
