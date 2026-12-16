import { NextRequest } from 'next/server';
import { handleGsrEventsPost } from '../handlers';

export async function POST(req: NextRequest) {
  return handleGsrEventsPost(req);
}
