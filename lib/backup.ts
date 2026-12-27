import 'server-only';
import { watched } from '@/lib/alerts/errors';
import { getProspectsDb } from '@/lib/supabase/prospects-db';
/* eslint-disable @typescript-eslint/no-explicit-any */

export const CRM_TABLES = ['deals', 'leads', 'merchants', 'submissions', 'offers', 'documents', 'fundings', 'activities', 'tasks', 'calendar_events', 'calls',
  'conversations', 'contacts', 'lenders', 'members', 'invites', 'deal_notes', 'intake_items', 'pipeline_stages', 'do_not_call',
  'nurture_merchants', 'nurture_emails', 'nurture_events',
  'email_workflows', 'email_workflow_steps', 'email_workflow_people', 'email_workflow_history'];

export const PROSPECTS_TABLES = ['prospects', 'prospect_lists', 'prospect_list_items', 'call_history', 'sms_history'];

export const BACKUP_TABLES = CRM_TABLES;

const KEEP = 30;
const BATCH = 500;
const nyDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

async function uploadChunk(storage: any, path: string, data: any): Promise<{ ok: boolean; error?: string }> {
  const body = JSON.stringify(data);
  const r = await storage.upload(path, new Blob([body], { type: 'application/json' }), { upsert: true, contentType: 'application/json' });
  if (r.error) return { ok: false, error: r.error.message };
  return { ok: true };
}

async function backupTable(storage: any, sb: any, table: string, dir: string, ws: string | null): Promise<{ table: string; rows: number; chunks: number; error?: string }> {
  let totalRows = 0, chunk = 0;
  try {
    for (let from = 0; ; from += BATCH) {
      let q = sb.from(table).select('*');
      if (ws) q = q.eq('workspace_id', ws);
      q = q.range(from, from + BATCH - 1);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      const rows = data || [];
      if (rows.length > 0) {
        const up = await uploadChunk(storage, `${dir}/${table}_${chunk}.json`, rows);
        if (!up.ok) throw new Error(`upload chunk ${chunk}: ${up.error}`);
        totalRows += rows.length;
        chunk++;
      }
      if (rows.length < BATCH) break;
    }
    return { table, rows: totalRows, chunks: chunk };
  } catch (e) {
    return { table, rows: totalRows, chunks: chunk, error: (e as Error).message };
  }
}

async function verifyBackup(storage: any, dir: string, tables: any[]): Promise<{ verified: boolean; missing: string[] }> {
  const missing: string[] = [];
  for (const t of tables) {
    if (t.error) continue;
    for (let c = 0; c < t.chunks; c++) {
      const path = `${dir}/${t.table}_${c}.json`;
      const { data } = await storage.download(path);
      if (!data) missing.push(path);
    }
  }
  return { verified: missing.length === 0, missing };
}

export interface BackupManifest {
  workspace_id: string;
  made_at: string;
  databases: string[];
  tables: { table: string; db: string; rows: number; chunks: number; error?: string }[];
  verified: boolean;
  missing_files: string[];
  complete: boolean;
}

export const dailyBackup = (sb: any, ws: string, force = false) => watched(sb, ws, 'Daily backup', () => makeBackup(sb, ws, force));

async function makeBackup(sb: any, ws: string, force: boolean) {
  const day = nyDay(), dir = `${ws}/${day}`;
  const storage = (sb as any).storage.from('backups');

  if (!force) {
    const { data: existing } = await storage.list(`${ws}/${day}`, { limit: 1 });
    if (existing?.length) {
      const hasManifest = existing.some((f: any) => f.name === 'manifest.json');
      if (hasManifest) {
        try {
          const { data: mf } = await storage.download(`${dir}/manifest.json`);
          if (mf) {
            const m = JSON.parse(await mf.text()) as BackupManifest;
            if (m.complete) return { skipped: 'already backed up today', path: dir };
          }
        } catch { /* re-run the backup */ }
      }
    }
  }

  const tables: BackupManifest['tables'] = [];
  const errors: string[] = [];

  for (const t of CRM_TABLES) {
    const r = await backupTable(storage, sb, t, dir, ws);
    tables.push({ ...r, db: 'crm' });
    if (r.error) errors.push(`${t}: ${r.error}`);
  }

  let prospectsOk = false;
  try {
    const pdb = getProspectsDb();
    for (const t of PROSPECTS_TABLES) {
      const r = await backupTable(storage, pdb, t, dir, null);
      tables.push({ ...r, db: 'prospects' });
      if (r.error) errors.push(`prospects.${t}: ${r.error}`);
    }
    prospectsOk = true;
  } catch (e) {
    errors.push(`prospects db: ${(e as Error).message}`);
  }

  const verification = await verifyBackup(storage, dir, tables);

  const manifest: BackupManifest = {
    workspace_id: ws,
    made_at: new Date().toISOString(),
    databases: prospectsOk ? ['crm', 'prospects'] : ['crm'],
    tables,
    verified: verification.verified,
    missing_files: verification.missing,
    complete: verification.verified && errors.length === 0,
  };

  await uploadChunk(storage, `${dir}/manifest.json`, manifest);

  await cleanOldBackups(storage, ws);

  return { path: dir, tables: tables.length, totalRows: tables.reduce((s, t) => s + t.rows, 0), errors, verified: verification.verified, missing: verification.missing, complete: manifest.complete };
}

async function cleanOldBackups(storage: any, ws: string) {
  const { data: items } = await storage.list(ws, { limit: 1000, sortBy: { column: 'name', order: 'desc' } });
  if (!items) return;

  const dirs = (items as any[]).filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f.name) && f.id === null).map((f) => f.name);
  const oldFiles = (items as any[]).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f.name)).map((f) => f.name);

  const allDates = [...dirs, ...oldFiles.map((f) => f.replace('.json', ''))];
  const unique = [...new Set(allDates)].sort().reverse();
  const toRemove = unique.slice(KEEP);

  for (const d of toRemove) {
    if (oldFiles.includes(`${d}.json`)) {
      await storage.remove([`${ws}/${d}.json`]);
    }
    if (dirs.includes(d)) {
      const { data: files } = await storage.list(`${ws}/${d}`, { limit: 1000 });
      if (files?.length) {
        await storage.remove(files.map((f: any) => `${ws}/${d}/${f.name}`));
      }
    }
  }
}
