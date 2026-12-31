import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { AuthFrame } from '@/components/auth/AuthCard';
import { SignOutButton } from '@/components/auth/SignOutButton';

// Signed in, but not part of the workspace: not a company email, or removed from the team.
export default async function NoAccessPage() {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) redirect('/auth/signout');
  const { data: member } = await sb.from('members').select('id').eq('user_id', user.id).eq('active', true).maybeSingle();
  if (member) redirect('/');
  return (
    <AuthFrame title="No access to the CRM" sub={<>You are signed in as <b>{user.email}</b>, but this account cannot open the CRM.</>}>
      <p className="t2" style={{ marginTop: 0 }}>Only @allstatefundpros.com emails can join. If you used another email, log out and sign up with your company email. If this is your company email, ask a Global Admin for help.</p>
      <SignOutButton className="btn" style={{ width: '100%', justifyContent: 'center' }} />
    </AuthFrame>
  );
}
