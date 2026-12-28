import 'server-only';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';

let _client: ReturnType<typeof createSupabaseClient> | null = null;

export function getProspectsDb() {
  if (_client) return _client;
  _client = createSupabaseClient(
    process.env.PROSPECTS_SUPABASE_URL!,
    process.env.PROSPECTS_SUPABASE_SERVICE_ROLE_KEY!,
  );
  return _client;
}
