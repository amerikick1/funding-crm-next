/* eslint-disable @typescript-eslint/no-explicit-any */
import { fail, globalContext } from '@/lib/google/server';
import type { BackupManifest } from '@/lib/backup';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const { sb, ws } = await globalContext();
    const s = (sb as any).storage.from('backups');
    const { data, error } = await s.list(ws, { limit: 100, sortBy: { column: 'name', order: 'desc' } });
    if (error) throw new Error(error.message);

    const items = (data || []) as any[];
    const oldFiles = items.filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f.name));
    const dirs = items.filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f.name) && f.id === null);

    const backups: any[] = [];

    for (const d of dirs) {
      let manifest: BackupManifest | null = null;
      try {
        const { data: mf } = await s.download(`${ws}/${d.name}/manifest.json`);
        if (mf) manifest = JSON.parse(await mf.text());
      } catch { /* no manifest */ }

      const tables = manifest?.tables || [];
      const totalRows = tables.reduce((sum, t) => sum + t.rows, 0);
      const tableFiles: string[] = [];
      for (const t of tables) {
        if (t.error) continue;
        for (let c = 0; c < t.chunks; c++) tableFiles.push(`${t.table}_${c}.json`);
      }

      const urls: Record<string, string> = {};
      for (const f of tableFiles.slice(0, 50)) {
        const { data: u } = await s.createSignedUrl(`${ws}/${d.name}/${f}`, 600, { download: `backup-${d.name}-${f}` });
        if (u?.signedUrl) urls[f] = u.signedUrl;
      }

      backups.push({
        day: d.name,
        format: 'batched',
        complete: manifest?.complete ?? false,
        verified: manifest?.verified ?? false,
        databases: manifest?.databases || ['crm'],
        tables: tables.map((t) => ({ table: t.table, db: t.db, rows: t.rows, chunks: t.chunks, error: t.error || null })),
        totalRows,
        missingFiles: manifest?.missing_files || [],
        made_at: manifest?.made_at || null,
        downloadUrls: urls,
      });
    }

    for (const f of oldFiles) {
      const { data: u } = await s.createSignedUrl(`${ws}/${f.name}`, 600, { download: `funding-crm-backup-${f.name}` });
      backups.push({
        day: f.name.replace('.json', ''),
        format: 'legacy',
        complete: true,
        verified: false,
        databases: ['crm'],
        size: f.metadata?.size ?? null,
        url: u?.signedUrl || null,
      });
    }

    backups.sort((a, b) => b.day.localeCompare(a.day));

    return Response.json({ backups });
  } catch (e) { return fail(e); }
}
