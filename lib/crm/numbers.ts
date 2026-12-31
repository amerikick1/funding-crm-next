/* eslint-disable @typescript-eslint/no-explicit-any */
// Deals the server adds itself. (The browser does the same in sync.ts; Gmail and Jotform in the database, intake_deal.)

/** Adds a deal under the next free number after `last`. It only adds: if someone just took the number, the database refuses
 *  the row and the next free one is tried. Every other error is passed on. */
export async function addDeal(sb: any, ws: string, row: Record<string, unknown>, cols: string, last: number) {
  for (let tries = 0; tries < 20; tries++) {
    const { data, error } = await sb.from('deals').insert({ ...row, workspace_id: ws, code: `D-${last + 1}` }).select(cols).single();
    if (!error) return data;
    if (error.code !== '23505' || !/workspace_id_code/.test(error.message)) throw new Error(error.message);
    const { data: top, error: te } = await sb.rpc('crm_code_floor', { ws });   // the highest number in the workspace
    if (te) throw new Error('the next free deal number could not be checked: ' + te.message);
    last = Math.max(last + 1, +top?.['D-'] || 0);
  }
  throw new Error('no free deal number found after 20 tries');
}
