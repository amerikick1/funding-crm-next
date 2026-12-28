import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { authUrl, fail, googleConfig, globalContext } from '@/lib/google/server';

// Starts "Connect Google": sends the owner to Google's consent screen (read-only Sheets + Gmail).
export async function GET(req: NextRequest) {
  try {
    await globalContext();
    const c = googleConfig();
    const fwdHost = req.headers.get('x-forwarded-host');
    const fwdProto = req.headers.get('x-forwarded-proto') || 'https';
    const origin = fwdHost ? `${fwdProto}://${fwdHost}` : (process.env.APP_URL || req.nextUrl.origin);
    if (!c.ok) return NextResponse.redirect(new URL(`/google?error=${encodeURIComponent('Google is not set up on the server yet (missing ' + c.missing.join(', ') + ').')}`, origin));
    const state = randomBytes(24).toString('base64url');
    const res = NextResponse.redirect(authUrl(origin, state));
    res.cookies.set('g_oauth_state', state, { httpOnly: true, sameSite: 'lax', secure: fwdHost ? fwdProto === 'https' : req.nextUrl.protocol === 'https:', path: '/auth/google', maxAge: 600 });
    return res;
  } catch (e) { return fail(e); }
}
