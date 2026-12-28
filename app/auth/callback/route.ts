import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';

// Email confirmation, password reset and Google sign-in all land here with a one-time code.
export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const fwdHost = req.headers.get('x-forwarded-host');
  const fwdProto = req.headers.get('x-forwarded-proto') || 'https';
  const origin = fwdHost ? `${fwdProto}://${fwdHost}` : (process.env.APP_URL || url.origin);
  const code = url.searchParams.get('code');
  const n = url.searchParams.get('next');
  const next = n && n.startsWith('/') && !n.startsWith('//') ? n : '/';
  if (code) {
    const sb = await createClient();
    const { error } = await sb.auth.exchangeCodeForSession(code);
    if (!error) return NextResponse.redirect(new URL(next, origin));
  }
  return NextResponse.redirect(new URL('/login?error=link', origin));
}
