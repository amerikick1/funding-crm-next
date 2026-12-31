import { redirect } from 'next/navigation';

// The Dialer was removed. Keep this redirect: without it the old engine's dialer screen would show here.
export default function Page() {
  redirect('/');
}
