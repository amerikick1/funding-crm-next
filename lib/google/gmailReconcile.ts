/* eslint-disable @typescript-eslint/no-explicit-any */
import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { listIds } from './jotform';
import { enqueue, queueClient } from '@/lib/jobs/queue';
import { tellErrors } from '@/lib/alerts/errors';

type Sb = SupabaseClient<any>;

export type ReconcileLog = { id: string; status: 'ok' | 'in_progress' | 'requeued' | 'enqueued' | 'orphan_deleted' | 'error'; detail: string };
export type ReconcileResult = {
  checked: number; ok: number; inProgress: number; requeued: number; enqueued: number;
  orphanedDeleted: number; errors: string[]; log: ReconcileLog[]; at: string;
};

const WINDOW_MS = 75 * 60_000; // 75 minutes: 1-hour window + 15-min overlap buffer

export async function reconcile(sb: Sb, ws: string, token: string): Promise<ReconcileResult> {
  const out: ReconcileResult = { checked: 0, ok: 0, inProgress: 0, requeued: 0, enqueued: 0, orphanedDeleted: 0, errors: [], log: [], at: new Date().toISOString() };
  const q = queueClient(sb);
  const sinceMs = Date.now() - WINDOW_MS;

  // 1. fetch all Gmail IDs from the last ~75 minutes
  const ids = await listIds(token, `-in:chats -in:drafts after:${Math.floor(sinceMs / 1000)}`, 500);
  out.checked = ids.length;
  if (!ids.length) return out;

  // 2. check which ones are in job_items
  const jobMap = new Map<string, { id: number; status: string }>();
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    const { data } = await q.from('job_items').select('id, item_id, status')
      .eq('workspace_id', ws).eq('source', 'gmail').in('item_id', batch);
    for (const row of data || []) jobMap.set(row.item_id, { id: row.id, status: row.status });
  }

  // 3. check which ones are in email_suggestions
  const appliedSet = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    const { data } = await sb.from('email_suggestions').select('source_code')
      .eq('workspace_id', ws).in('source_code', batch.map((id) => `gmail:${id}`));
    for (const row of data || []) appliedSet.add(row.source_code.slice(6));
  }

  // 4. categorize each email
  const toEnqueue: string[] = [];
  const toReset: number[] = [];

  for (const id of ids) {
    const job = jobMap.get(id);
    const applied = appliedSet.has(id);

    if (applied) {
      out.ok++;
      continue;
    }

    if (job) {
      if (job.status === 'pending' || job.status === 'working') {
        out.inProgress++;
        out.log.push({ id, status: 'in_progress', detail: `job_items status=${job.status}` });
        continue;
      }

      if (job.status === 'done') {
        // orphaned: marked done but no email_suggestions record — likely deleted from Gmail
        out.orphanedDeleted++;
        out.log.push({ id, status: 'orphan_deleted', detail: 'job done but no email_suggestions (deleted from Gmail)' });
        continue;
      }

      if (job.status === 'failed') {
        toReset.push(job.id);
        out.log.push({ id, status: 'requeued', detail: 'was failed, reset to pending for retry' });
        continue;
      }
    }

    // not in job_items at all — enqueue as new
    toEnqueue.push(id);
    out.log.push({ id, status: 'enqueued', detail: 'missing from job_items, enqueued' });
  }

  // 5. re-enqueue missing emails
  if (toEnqueue.length) {
    try {
      const t0 = Date.now();
      await enqueue(q, ws, 'gmail', toEnqueue.map((id, n) => ({ id, at: t0 - n })));
      out.enqueued = toEnqueue.length;
    } catch (e) {
      out.errors.push(`enqueue: ${(e as Error).message}`);
    }
  }

  // 6. reset failed items back to pending
  if (toReset.length) {
    for (const jobId of toReset) {
      try {
        await q.from('job_items').update({ status: 'pending', attempts: 0, next_try_at: new Date().toISOString(), locked_until: null, updated_at: new Date().toISOString() })
          .eq('id', jobId);
        out.requeued++;
      } catch (e) {
        out.errors.push(`reset job ${jobId}: ${(e as Error).message}`);
      }
    }
  }

  // 7. alert if anything was recovered
  if (out.requeued + out.enqueued > 0) {
    const lines = [`Reconciliation recovered ${out.requeued + out.enqueued} email(s): ${out.requeued} failed retried, ${out.enqueued} missing enqueued.`];
    for (const l of out.log.filter((x) => x.status === 'requeued' || x.status === 'enqueued')) lines.push(`• ${l.id}: ${l.detail}`);
    await tellErrors(sb, ws, 'Gmail reconciliation', lines.slice(0, 15));
  }

  return out;
}
