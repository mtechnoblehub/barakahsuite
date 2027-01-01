'use client';
import type { Locale } from '@barakah/contracts';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  api,
  ApiError,
  consumeBootstrapSession,
  endSupportSession,
  inSupportMode,
  lastRefreshWasOffline,
  refreshSession,
  setAccessToken,
  setActiveBranchId,
  setSessionLostHandler,
  startSupportSession,
  SUPPORT_KEY,
} from './api';
import { forgetOfflineData } from './offline-device';
import { lastSnapshot } from './offline-snapshot';
import { clearProfileReminderDismissal } from '@/components/profile-completion-reminder';

export interface Me {
  id: string;
  email: string;
  name: string;
  phone: string | null;
  /** the language chosen for the account, or null to follow the browser */
  locale?: Locale | null;
  twoFactorEnabled: boolean;
  localLogin: boolean;
  /** onboarded by staff with a password they chose: must set their own before using the app */
  credentialsChangeRequired?: boolean;

  hasAvatar: boolean;
  avatarVersion: number | null;
  /** locationNeeded: the business has no State and LGA yet, so someone who can edit it is asked for them */
  tenant: { id: string; name: string; role: string; locationNeeded?: boolean } | null;
  tenants: Array<{ id: string; name: string; role: string }>;
  /** set when Barakah staff view this account through a read-only support session the business approved */
  support?: { grantId: string; staffName: string; endsAt: string } | null;
  /** set while a request to delete the account is waiting (SEC-10) */
  deletionDueAt?: string | null;
}
export interface Access {
  company: { id: string; name: string };
  /** true for standalone Barakah Vendor Network accounts not using Barakah Suite ERP */
  vendorOnly?: boolean;
  role: { key: string; name: string } | null;
  permissions: string[];
  branchScope: 'all' | string[];
  plan: {
    key: string | null;
    modules: string[];
    features: { multi_currency: boolean; api_access: boolean; multi_branch?: boolean };
    userLimit: number | null;
  };
  subscription: {
    status: string | null;
    readOnly: boolean;
    /** a lapsed paid plan: only billing works until it is renewed or changed */
    paused?: boolean;
    daysLeft: number | null;
    graceEndsAt: string | null;
  };
  /** the company requires two-step sign-in and this person has not set it up yet (SEC-09) */
  twoFactorRequired?: boolean;
  /** why: the company asks it of everyone, or this person is an owner or admin */
  twoFactorReason?: 'company' | 'role' | null;
  /** an owner or admin without two-step sign-in still has until this day to set it up */
  twoFactorDueAt?: string | null;
  /** the company allows only another way to sign in; this sign-in must start again (FEAT-08) */
  signInMethodRequired?: 'password' | 'google' | null;
  /** sign out after this many minutes without activity (FEAT-08) */
  sessionIdleMinutes?: number | null;
  /** the owner has turned offline mode on for this person's role */
  offlineMode?: boolean;
}
export interface GoogleSignupBody {
  ticket: string;
  businessName: string;
  ownerName: string;
  phone: string;
  referralCode?: string;
  virtualAccountBank?: string;
  state: string;
  lga: string;
}
type State =
  | { status: 'loading' }
  | { status: 'anonymous' }
  | {
      status: 'ready';
      me: Me;
      access: Access | null;
      /** opened without internet, from what offline mode saved on this device */
      fromDevice?: boolean;
    };

interface SessionValue {
  state: State;

  login(email: string, password: string): Promise<{ mfaToken?: string }>;
  completeMfa(mfaToken: string, code: string): Promise<void>;

  completeGoogleSignup(body: GoogleSignupBody): Promise<{ mfaToken?: string }>;
  logout(): Promise<void>;
  reload(): Promise<void>;
  can(permission: string): boolean;
  hasModule(module: string): boolean;
}
const Ctx = createContext<SessionValue | null>(null);

async function load(): Promise<{ me: Me; access: Access | null }> {
  // Fetch /me and /me/access in parallel instead of sequentially; /me/access returns 403 when no company is selected yet.
  const [me, access] = await Promise.all([
    api<Me>('/me'),
    api<Access>('/me/access').catch((e) => {
      if (!(e instanceof ApiError) || e.status >= 500) throw e;
      return null;
    }),
  ]);
  return { me, access: me.tenant ? access : null };
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const started = useRef(false);

  const reload = useCallback(async () => {
    const r = await load();
    setState({ status: 'ready', ...r });
  }, []);

  useEffect(() => {
    setSessionLostHandler(() => setState({ status: 'anonymous' }));
    if (started.current) return; // React runs effects twice in development; refreshing twice would look like token theft
    started.current = true;
    (async () => {
      let supportToken: string | null = null;
      try {
        supportToken = window.sessionStorage.getItem(SUPPORT_KEY);
      } catch {
        // storage blocked: this tab simply is not a support view
      }
      if (supportToken) {
        startSupportSession(supportToken);
        try {
          await reload();
        } catch {
          endSupportSession();
          setState({ status: 'anonymous' });
        }
        return;
      }
      const token = await refreshSession({ bootstrap: true });
      if (!token) {
        // no connection: someone in offline mode opens the app on what this device saved
        if (lastRefreshWasOffline()) {
          const saved = await lastSnapshot().catch(() => null);
          const access = saved?.access as Access | null | undefined;
          if (saved && access?.offlineMode) {
            setState({ status: 'ready', me: saved.me as Me, access, fromDevice: true });
            return;
          }
        }
        return setState({ status: 'anonymous' });
      }
      const hydrated = consumeBootstrapSession();
      if (hydrated?.me) {
        setState({
          status: 'ready',
          me: hydrated.me as Me,
          access: (hydrated.access as Access | null) ?? null,
        });
        return;
      }
      try {
        await reload();
      } catch {
        setState({ status: 'anonymous' });
      }
    })();
    return () => setSessionLostHandler(null);
  }, [reload]);

  const login = useCallback(
    async (email: string, password: string) => {
      const r = await api<{ accessToken?: string; mfaRequired?: boolean; mfaToken?: string }>(
        '/auth/login',
        { method: 'POST', body: { email, password }, anonymous: true },
      );
      if (r.mfaRequired) return { mfaToken: r.mfaToken };
      clearProfileReminderDismissal();
      setActiveBranchId(null);
      setAccessToken(r.accessToken!);
      await reload();
      return {};
    },
    [reload],
  );
  const completeMfa = useCallback(
    async (mfaToken: string, code: string) => {
      const body = /^\d{6}$/.test(code) ? { mfaToken, code } : { mfaToken, recoveryCode: code };
      const r = await api<{ accessToken: string }>('/auth/2fa/verify', {
        method: 'POST',
        body,
        anonymous: true,
      });
      clearProfileReminderDismissal();
      setActiveBranchId(null);
      setAccessToken(r.accessToken);
      await reload();
    },
    [reload],
  );
  const completeGoogleSignup = useCallback(
    async (body: GoogleSignupBody) => {
      const r = await api<{ accessToken?: string; mfaRequired?: boolean; mfaToken?: string }>(
        '/auth/google/complete',
        { method: 'POST', body, anonymous: true },
      );
      if (r.mfaRequired) return { mfaToken: r.mfaToken };
      clearProfileReminderDismissal();
      setActiveBranchId(null);
      setAccessToken(r.accessToken!);
      await reload();
      return {};
    },
    [reload],
  );
  const logout = useCallback(async () => {
    clearProfileReminderDismissal();
    if (inSupportMode()) {
      // leaving a support view drops its token only; it never touches anyone's normal sign-in
      endSupportSession();
      setState({ status: 'anonymous' });
      return;
    }
    // nothing of the company stays on this device after signing out
    await forgetOfflineData();
    try {
      await api('/auth/logout', { method: 'POST', body: {}, anonymous: true });
    } catch {
      // offline: the device is cleared and the person is signed out here all the same
    } finally {
      setAccessToken(null);
      setState({ status: 'anonymous' });
    }
  }, []);

  const value = useMemo<SessionValue>(() => {
    const perms =
      state.status === 'ready' && state.access
        ? new Set(state.access.permissions)
        : new Set<string>();
    const mods =
      state.status === 'ready' && state.access
        ? new Set(state.access.plan.modules)
        : new Set<string>();
    return {
      state,
      login,
      completeMfa,
      completeGoogleSignup,
      logout,
      reload,
      can: (p) => perms.has(p),
      hasModule: (m) => mods.has(m),
    };
  }, [state, login, completeMfa, completeGoogleSignup, logout, reload]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useSession needs a SessionProvider');
  return c;
}
