/* eslint-disable @typescript-eslint/no-explicit-any */
import { fail, HttpError, ownerContext } from '@/lib/google/server';
import { adminClient } from '@/lib/google/background';
import { FOLDERS } from '@/lib/workflows/folders';
import { templateSteps } from '@/lib/nurture/templates';

export const maxDuration = 60;

export async function POST(req: Request) {
  try {
    const c = await ownerContext(), db = adminClient();
    if (!db) throw new HttpError(503, 'SUPABASE_SERVICE_ROLE_KEY is not set.');
    const { ws, memberId } = c;
    const body = await req.json().catch(() => ({}));
    const folders: string[] = Array.isArray(body.folders) ? body.folders : Object.keys(FOLDERS);

    const created: string[] = [], skipped: string[] = [];
    for (const f of folders) {
      if (!FOLDERS[f]) { skipped.push(`${f}: unknown folder`); continue; }
      const { data: has } = await db.from('email_workflows').select('id').eq('workspace_id', ws).eq('folder', f).neq('status', 'deleted').limit(1);
      if (has?.length) { skipped.push(`${f}: workflow already exists`); continue; }

      const made = (await db.from('email_workflows').insert({ workspace_id: ws, name: FOLDERS[f], folder: f, created_by: memberId }).select('id').single());
      if (made.error?.code === '23505') { skipped.push(`${f}: duplicate`); continue; }
      if (made.error) throw new Error(`${f}: ${made.error.message}`);

      const steps = templateSteps(f).map((s) => ({
        id: crypto.randomUUID(), kind: s.kind, subject: s.subject, body: s.body,
        wait_minutes: s.wait_minutes, workdays: s.workdays,
      }));

      const r = await db.rpc('email_workflow_save', { p_ws: ws, p_workflow: made.data.id, p_version: 0, p_name: FOLDERS[f], p_steps: steps, p_preview: false });
      if (r.error) throw new Error(`${f} save: ${r.error.message}`);
      created.push(f);
    }
    return Response.json({ created, skipped });
  } catch (e) { return fail(e); }
}
