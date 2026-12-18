import { NextRequest } from 'next/server';
import { handleGsrEventAdjudicatePost } from '../../handlers';

export async function POST(req: NextRequest) {
  return handleGsrEventAdjudicatePost(req);
}
