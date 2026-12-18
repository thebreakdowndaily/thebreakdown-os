import { NextRequest } from 'next/server';
import { handleGsrPhase6Post } from '../handlers';

export async function POST(req: NextRequest) {
  return handleGsrPhase6Post(req);
}
