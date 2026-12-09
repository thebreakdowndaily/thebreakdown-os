import { NextRequest } from 'next/server';
import { handleAutopilotOutboxDlqGet } from './handlers';

export async function GET(req: NextRequest) {
  return handleAutopilotOutboxDlqGet(req);
}
