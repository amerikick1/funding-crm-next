/* eslint-disable @typescript-eslint/no-explicit-any */
import { adminClient, connectedWorkspaces } from '@/lib/google/background';
import { workspaceToken } from '@/lib/google/server';
import { reconcile } from '@/lib/google/gmailReconcile';

export const maxDuration = 120;
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  console.log('[reconcile] hit', new Date().toISOString());
  const want = process.env.CRON_SECRET;
  if (want && req.headers.get('authorization') !== `Bearer ${want}`) return new Response('not allowed', { status: 403 });
  const sb = adminClient();
  if (!sb) return Response.json({ error: 'SUPABASE_SERVICE_ROLE_KEY is not set on the server.' }, { status: 503 });
  const out = [];
  for (const ws of [...new Set((await connectedWorkspaces(sb)).map((c: any) => c.workspace_id))]) {
    try {
      const { token } = await workspaceToken(sb, ws);
      const r = await reconcile(sb, ws, token);
      out.push({ ws, ...r });
    } catch (e) {
      out.push({ ws, error: (e as Error).message });
    }
  }
  return Response.json({ ok: true, at: new Date().toISOString(), ran: out });
}
