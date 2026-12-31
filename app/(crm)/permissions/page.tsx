import { redirect } from 'next/navigation';

// Permissions is now a tab in Settings; old links still work.
export default function Page() {
  redirect('/settings?tab=permissions');
}
