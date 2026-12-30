import { NextResponse, type NextRequest } from 'next/server';
import { requireApiPermission } from '@/features/auth/require-role';

const MAX_SEATS = 5;
const ALLOWED_SEAT_ROLES = new Set(['reader', 'researcher', 'analyst', 'editor']);
const currentSeats: { email: string; role: string }[] = [];

export async function GET(request: Request) {
  const auth = await requireApiPermission('user.role.grant', request as NextRequest);
  if ('response' in auth) return auth.response;

  return NextResponse.json({
    seats: currentSeats,
    admin: auth.principal.email,
  });
}

export async function POST(request: Request) {
  const auth = await requireApiPermission('user.role.grant', request as NextRequest);
  if ('response' in auth) return auth.response;

  try {
    const body = (await request.json()) as { email?: unknown; role?: unknown };
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const role = typeof body.role === 'string' ? body.role.trim().toLowerCase() : '';

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email || !emailRegex.test(email)) {
      return NextResponse.json({ error: 'Invalid email' }, { status: 400 });
    }

    if (!role || !ALLOWED_SEAT_ROLES.has(role)) {
      return NextResponse.json({ error: 'Invalid role' }, { status: 400 });
    }

    if (currentSeats.length >= MAX_SEATS) {
      return NextResponse.json({ error: 'Total seat limit (5) reached' }, { status: 400 });
    }

    currentSeats.push({ email, role });

    return NextResponse.json({ success: true, email, role });
  } catch {
    return NextResponse.json({ error: 'Bad Request' }, { status: 400 });
  }
}
