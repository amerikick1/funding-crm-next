/* eslint-disable @typescript-eslint/no-explicit-any */
import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { getProspectsDb } from '@/lib/supabase/prospects-db';
import { HttpError } from '@/lib/google/server';

function json(d: unknown, s = 200) { return NextResponse.json(d, { status: s }); }

async function memberContext() {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) throw new HttpError(401, 'Please log in again.');
  const { data: m } = await sb.from('members').select('id, workspace_id, role, name').eq('user_id', user.id).eq('active', true).maybeSingle();
  if (!m) throw new HttpError(403, 'Not part of a workspace.');
  return { sb: sb as any, memberId: m.id as string, ws: m.workspace_id as string };
}

export async function GET(req: NextRequest) {
  try {
    const { sb, ws } = await memberContext();
    const pdb = getProspectsDb();
    const url = new URL(req.url);
    const tab = url.searchParams.get('tab') || '';
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1'));
    const pageSize = Math.min(100, Math.max(10, parseInt(url.searchParams.get('pageSize') || '50')));
    const search = (url.searchParams.get('search') || '').trim();
    const offset = (page - 1) * pageSize;

    const [lists, members] = await Promise.all([
      pdb.from('prospect_lists').select('*').eq('status', 'active').order('created_at', { ascending: false }),
      sb.from('members').select('id, name, role, color').eq('workspace_id', ws).eq('active', true),
    ]);

    if (tab === 'prospects') {
      let q = pdb.from('prospects').select('*', { count: 'exact' }).eq('type', 'vapi').eq('status', 'active').order('created_at', { ascending: false });
      if (search) q = q.or(`name.ilike.%${search}%,business_name.ilike.%${search}%,phone.ilike.%${search}%`);
      const { data, count } = await q.range(offset, offset + pageSize - 1);
      return json({ prospects: data || [], total: count ?? 0, page, pageSize, lists: lists.data || [], members: members.data || [] });
    }

    if (tab === 'deals') {
      const source = url.searchParams.get('source') || '';
      const state = url.searchParams.get('state') || '';
      const industry = url.searchParams.get('industry') || '';
      const owner = url.searchParams.get('owner') || '';
      let q = sb.from('deals').select('id, code, business, contact_name, contact_phone, contact_email, stage, state, industry, source, amount, owner_id, agent_name, created_at', { count: 'exact' }).eq('workspace_id', ws);
      if (search) q = q.or(`business.ilike.%${search}%,contact_name.ilike.%${search}%,contact_phone.ilike.%${search}%`);
      if (source) q = q.eq('source', source);
      if (state) q = q.eq('state', state);
      if (industry) q = q.eq('industry', industry);
      if (owner) q = q.eq('owner_id', owner);
      const { data, count } = await q.order('created_at', { ascending: false }).range(offset, offset + pageSize - 1);
      return json({ deals: data || [], total: count ?? 0, page, pageSize, lists: lists.data || [], members: members.data || [] });
    }

    if (tab === 'leads') {
      const source = url.searchParams.get('source') || '';
      const state = url.searchParams.get('state') || '';
      const industry = url.searchParams.get('industry') || '';
      const owner = url.searchParams.get('owner') || '';
      let q = sb.from('leads').select('id, code, name, business, phone, email, city, state, source, amount, status, owner_id, created_at, industry', { count: 'exact' }).eq('workspace_id', ws);
      if (search) q = q.or(`name.ilike.%${search}%,business.ilike.%${search}%,phone.ilike.%${search}%`);
      if (source) q = q.eq('source', source);
      if (state) q = q.eq('state', state);
      if (industry) q = q.eq('industry', industry);
      if (owner) q = q.eq('owner_id', owner);
      const { data, count } = await q.order('created_at', { ascending: false }).range(offset, offset + pageSize - 1);
      return json({ leads: data || [], total: count ?? 0, page, pageSize, lists: lists.data || [], members: members.data || [] });
    }

    if (tab === 'history') {
      let q = pdb.from('call_history').select('*', { count: 'exact' }).order('started_at', { ascending: false });
      if (search) q = q.or(`name.ilike.%${search}%,phone.ilike.%${search}%`);
      const { data, count } = await q.range(offset, offset + pageSize - 1);
      const calls = (data || []).map((c: any) => ({
        id: c.id, phone: c.phone, name: c.name, outcome: c.outcome,
        duration: c.duration_sec, notes: c.notes, calledAt: c.started_at,
        vapiCallId: c.vapi_call_id, sessionId: c.session_id, prospectId: c.prospect_id,
      }));
      return json({ calls, total: count ?? 0, page, pageSize, lists: lists.data || [], members: members.data || [] });
    }

    const [prospects, callHistory, deals, leads] = await Promise.all([
      pdb.from('prospects').select('*', { count: 'exact' }).eq('type', 'vapi').eq('status', 'active').order('created_at', { ascending: false }).range(0, pageSize - 1),
      pdb.from('call_history').select('*', { count: 'exact' }).order('started_at', { ascending: false }).range(0, pageSize - 1),
      sb.from('deals').select('id, code, business, contact_name, contact_phone, contact_email, stage, state, industry, source, amount, owner_id, agent_name, created_at', { count: 'exact' }).eq('workspace_id', ws).order('created_at', { ascending: false }).range(0, pageSize - 1),
      sb.from('leads').select('id, code, name, business, phone, email, city, state, source, amount, status, owner_id, created_at, industry', { count: 'exact' }).eq('workspace_id', ws).order('created_at', { ascending: false }).range(0, pageSize - 1),
    ]);

    const calls = (callHistory.data || []).map((c: any) => ({
      id: c.id, phone: c.phone, name: c.name, outcome: c.outcome,
      duration: c.duration_sec, notes: c.notes, calledAt: c.started_at,
      vapiCallId: c.vapi_call_id, sessionId: c.session_id, prospectId: c.prospect_id,
    }));
    const totalCalls = (callHistory as any).count ?? calls.length;
    const connected = calls.filter((c: any) => !['no_answer', 'voicemail', 'busy', 'wrong_number'].includes(c.outcome)).length;

    return json({
      lists: lists.data || [],
      prospects: prospects.data || [], prospectsTotal: (prospects as any).count ?? 0,
      calls, callsTotal: totalCalls,
      deals: deals.data || [], dealsTotal: (deals as any).count ?? 0,
      leads: leads.data || [], leadsTotal: (leads as any).count ?? 0,
      members: members.data || [],
      stats: { totalCalls, connected, connectionRate: totalCalls ? Math.round(connected / totalCalls * 100) : 0 },
      page: 1, pageSize,
    });
  } catch (e: any) { return json({ error: e.message }, 500); }
}

export async function POST(req: NextRequest) {
  try {
    const { sb, ws, memberId } = await memberContext();
    const pdb: any = getProspectsDb();
    const body = await req.json();
    const { action } = body;

    if (action === 'start_session') {
      const code = `ses_${Date.now().toString(36)}`;
      const { data, error } = await sb.from('dialer_sessions').insert({
        workspace_id: ws, code, name: body.name || 'Calling Session', mode: body.mode || 'power',
        lines: Math.min(body.lines || 1, 5), list_id: body.listId || null, started_by: memberId, status: 'active',
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, session: data });
    }

    if (action === 'update_session') {
      const { error } = await sb.from('dialer_sessions').update({
        status: body.status, ended_at: body.status === 'stopped' || body.status === 'completed' ? new Date().toISOString() : null,
        calls_made: body.callsMade, calls_connected: body.callsConnected, callbacks: body.callbacks,
      }).eq('id', body.sessionId);
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }

    if (action === 'add_prospect') {
      const phone = digits(body.phone);
      if (!phone || phone.length < 10) return json({ error: 'Invalid phone number' }, 400);
      const { data, error } = await pdb.from('prospects').insert({
        name: body.name || '', phone, business_name: body.business || '',
        email: body.email || '', type: body.type || 'vapi', source: body.source || 'manual',
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, prospect: data });
    }

    if (action === 'create_list') {
      const type = body.type || 'vapi';
      const { data, error } = await pdb.from('prospect_lists').insert({
        name: body.name, type, description: body.description || '',
        filter_criteria: body.filters || {}, created_by: body.createdBy || '',
      }).select().single();
      if (error) return json({ error: error.message }, 400);

      if (body.prospectIds?.length) {
        const items = body.prospectIds.map((pid: string, i: number) => ({
          list_id: data.id, prospect_id: pid, position: i,
        }));
        await pdb.from('prospect_list_items').insert(items);
      } else if (body.items?.length) {
        const inserts = body.items.map((it: any) => ({
          name: it.name || '', phone: digits(it.phone), business_name: it.business || '',
          email: it.email || '', type, source: 'list',
        }));
        const { data: prospects } = await pdb.from('prospects').upsert(inserts, { onConflict: 'phone,type', ignoreDuplicates: true }).select();
        if (prospects?.length) {
          const listItems = prospects.map((p: any, i: number) => ({
            list_id: data.id, prospect_id: p.id, position: i,
          }));
          await pdb.from('prospect_list_items').insert(listItems);
        }
      }
      return json({ ok: true, list: data });
    }

    if (action === 'get_list_items') {
      const { data } = await pdb.from('prospect_list_items')
        .select('*, prospect:prospects(*)')
        .eq('list_id', body.listId)
        .order('position');
      return json({ items: data || [] });
    }

    if (action === 'log_call') {
      const { data, error } = await pdb.from('call_history').insert({
        prospect_id: body.prospectId || null, phone: body.phone, name: body.name || '',
        vapi_call_id: body.vapiCallId || '', duration_sec: body.duration || 0,
        outcome: body.outcome || '', notes: body.notes || '', session_id: body.sessionId || '',
      }).select().single();
      if (error) return json({ error: error.message }, 400);

      if (body.listItemId) {
        await pdb.from('prospect_list_items').update({
          status: body.outcome === 'callback' ? 'callback' : 'completed',
          last_outcome: body.outcome, last_attempted_at: new Date().toISOString(),
          attempts: (body.currentAttempts || 0) + 1, notes: body.notes || '',
          callback_at: body.callbackAt || null,
        }).eq('id', body.listItemId);
      }
      return json({ ok: true, call: data });
    }

    if (action === 'import_csv') {
      const rows: any[] = body.rows || [];
      const type = body.type || 'vapi';

      const existing = new Set(
        ((await pdb.from('prospects').select('phone').eq('type', type)).data || [])
          .map((p: any) => digits(p.phone))
      );

      const results = rows.map((r: any) => {
        const phone = digits(r.phone || r.Phone || r.PHONE || '');
        const name = r.name || r.Name || r.NAME || r.contact_name || '';
        const business = r.business || r.Business || r.BUSINESS || r.company || '';
        if (!phone || phone.length < 10) return { ...r, status: 'invalid', reason: 'Invalid phone number' };
        if (existing.has(phone)) return { ...r, phone, name, business, status: 'existing', reason: 'Already in prospects' };
        return { ...r, phone, name, business, status: 'new', reason: '' };
      });

      return json({
        total: results.length,
        valid: results.filter((r: any) => r.status === 'new').length,
        existing: results.filter((r: any) => r.status === 'existing').length,
        invalid: results.filter((r: any) => r.status === 'invalid').length,
        rows: results,
      });
    }

    if (action === 'save_csv_prospects') {
      const rows: any[] = body.rows || [];
      const type = body.type || 'vapi';
      const inserts = rows.filter((r: any) => r.status === 'new').map((r: any) => ({
        name: r.name || '', phone: digits(r.phone), business_name: r.business || '',
        email: r.email || '', type, source: 'csv',
      }));
      if (!inserts.length) return json({ ok: true, inserted: 0 });
      const { data, error } = await pdb.from('prospects').insert(inserts).select();
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, inserted: data.length, prospects: data });
    }

    if (action === 'create_list_from_crm') {
      const { sb, ws } = await memberContext();
      const type = body.type || 'vapi';
      const filters = body.filters || {};

      let query = sb.from('deals').select('id, business, contact_name, contact_phone, contact_email, stage, state, industry, source').eq('workspace_id', ws);
      if (filters.stage) query = query.eq('stage', filters.stage);
      if (filters.state) query = query.eq('state', filters.state);
      if (filters.industry) query = query.eq('industry', filters.industry);
      if (filters.source) query = query.eq('source', filters.source);
      const { data: deals } = await query.not('contact_phone', 'is', null).limit(5000);

      if (!deals?.length) return json({ error: 'No matching deals found' }, 400);

      const prospectInserts = deals.map((d: any) => ({
        name: d.contact_name || '', phone: digits(d.contact_phone),
        business_name: d.business || '', email: d.contact_email || '',
        type, source: `crm_deal`,
      }));
      const { data: prospects, error: pErr } = await pdb.from('prospects').upsert(prospectInserts, { onConflict: 'phone,type', ignoreDuplicates: true }).select();
      if (pErr) return json({ error: pErr.message }, 400);

      const { data: list, error: lErr } = await pdb.from('prospect_lists').insert({
        name: body.name || `CRM List - ${new Date().toLocaleDateString()}`,
        type, description: `Created from CRM filters`, filter_criteria: filters,
      }).select().single();
      if (lErr) return json({ error: lErr.message }, 400);

      if (prospects?.length) {
        const items = prospects.map((p: any, i: number) => ({
          list_id: list.id, prospect_id: p.id, position: i,
        }));
        await pdb.from('prospect_list_items').insert(items);
      }

      return json({ ok: true, list, prospectCount: prospects?.length || 0 });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (e: any) { return json({ error: e.message }, 500); }
}

function digits(s: string) { return String(s || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); }
