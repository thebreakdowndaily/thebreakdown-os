import { NextRequest } from 'next/server';
import { handleGsrStatusGet } from './handlers';

export async function GET(req: NextRequest) {
  return handleGsrStatusGet(req);
}
