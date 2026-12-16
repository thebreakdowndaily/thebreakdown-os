import { NextRequest } from 'next/server';
import { handleGsrAssignmentsPost } from '../handlers';

export async function POST(req: NextRequest) {
  return handleGsrAssignmentsPost(req);
}
