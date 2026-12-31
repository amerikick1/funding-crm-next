import { redirect } from 'next/navigation';

// Google Sheets & Gmail is now a tab in Settings. Google sign-in still returns here, so pass its message on.
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const p = await searchParams, q = new URLSearchParams({ tab: 'google' });
  for (const k of ['connected', 'error']) if (typeof p[k] === 'string') q.set(k, p[k]);
  redirect('/settings?' + q);
}
