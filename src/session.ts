import { useEffect, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { currentSession, isCloudConfigured, onAuthChange } from './cloud';

/** Invite token kept across the sign-in round trip (#/join/TOKEN). */
export const PENDING_INVITE_KEY = 'chamaflow.pendingInvite';

export function useSession(): Session | null {
  const [session, setSession] = useState<Session | null>(null);
  useEffect(() => {
    if (!isCloudConfigured()) return;
    let alive = true;
    void currentSession().then((s) => alive && setSession(s));
    const off = onAuthChange((s) => setSession(s));
    return () => {
      alive = false;
      off();
    };
  }, []);
  return session;
}
