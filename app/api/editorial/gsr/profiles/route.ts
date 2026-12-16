import { NextRequest } from 'next/server';
import {
  handleGsrProfilesGet,
  handleGsrProfilesPatch,
  handleGsrProfilesPost,
} from '../handlers';

export async function GET(req: NextRequest) {
  return handleGsrProfilesGet(req);
}

export async function POST(req: NextRequest) {
  return handleGsrProfilesPost(req);
}

export async function PATCH(req: NextRequest) {
  return handleGsrProfilesPatch(req);
}
