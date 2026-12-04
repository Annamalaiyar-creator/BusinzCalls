'use client';

import {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
  useMemo,
  type ReactNode,
} from 'react';
import { DEFAULT_CURRENCY } from '@/lib/currency';
import {
  canEditSettings as canEditSettingsFor,
  canManageMembers as canManageMembersFor,
  canSendMessages as canSendMessagesFor,
  isAccountRole,
  type AccountRole,
} from '@/lib/auth/roles';

export interface NativeUser {
  id: string;
  email: string;
  fullName?: string | null;
  created_at?: string | null;
}

interface Profile {
  id: string;
  full_name: string | null;
  email: string;
  avatar_url: string | null;
  role: string | null;
  beta_features: string[];
  account_id: string | null;
  account_role: AccountRole | null;
}

interface AccountSummary {
  id: string;
  name: string;
  default_currency: string;
}

export type AccountStatus = 'loading' | 'ready' | 'unlinked' | 'error';

interface AuthContextValue {
  user: NativeUser | null;
  profile: Profile | null;
  loading: boolean;
  profileLoading: boolean;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
  accountStatus: AccountStatus;
  accountStatusDetail: string | null;
  accountId: string | null;
  accountRole: AccountRole | null;
  account: AccountSummary | null;
  defaultCurrency: string;
  isOwner: boolean;
  isAdmin: boolean;
  isAgent: boolean;
  isViewer: boolean;
  canManageMembers: boolean;
  canEditSettings: boolean;
  canSendMessages: boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<NativeUser | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [account, setAccount] = useState<AccountSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [profileLoading, setProfileLoading] = useState(true);
  const [statusDetail, setStatusDetail] = useState<string | null>(null);

  const loadSession = useCallback(async () => {
    setProfileLoading(true);
    setStatusDetail(null);
    try {
      const res = await fetch('/api/native-auth/me', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });

      if (res.status === 401) {
        setUser(null);
        setProfile(null);
        setAccount(null);
        setLoading(false);
        setProfileLoading(false);
        return;
      }

      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        throw new Error(errBody?.error || `HTTP ${res.status}`);
      }

      const data = await res.json();
      setUser(data.user ?? null);

      const rawProfile = data.profile;
      if (rawProfile) {
        setProfile({
          id: rawProfile.id,
          full_name: rawProfile.full_name ?? null,
          email: rawProfile.email ?? data.user?.email ?? '',
          avatar_url: rawProfile.avatar_url ?? null,
          role: rawProfile.role ?? null,
          beta_features: Array.isArray(rawProfile.beta_features)
            ? rawProfile.beta_features
            : [],
          account_id: rawProfile.account_id ?? null,
          account_role: isAccountRole(rawProfile.account_role)
            ? rawProfile.account_role
            : null,
        });
      } else {
        setProfile(null);
      }

      setAccount(data.account ?? null);
    } catch (err) {
      setStatusDetail(err instanceof Error ? err.message : 'Failed to load session');
      setProfile(null);
      setAccount(null);
    } finally {
      setLoading(false);
      setProfileLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  const signOut = useCallback(async () => {
    await fetch('/api/native-auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
    }).catch(() => {});
    setUser(null);
    setProfile(null);
    setAccount(null);
    window.location.href = '/login';
  }, []);

  const refreshProfile = useCallback(async () => {
    await loadSession();
  }, [loadSession]);

  const derived = useMemo(() => {
    const role = profile?.account_role ?? null;
    return {
      accountRole: role,
      accountId: profile?.account_id ?? null,
      isOwner: role === 'owner',
      isAdmin: role === 'admin',
      isAgent: role === 'agent',
      isViewer: role === 'viewer',
      canManageMembers: role ? canManageMembersFor(role) : false,
      canEditSettings: role ? canEditSettingsFor(role) : false,
      canSendMessages: role ? canSendMessagesFor(role) : false,
    };
  }, [profile?.account_role, profile?.account_id]);

  const accountStatus: AccountStatus = !user
    ? 'loading'
    : profileLoading
      ? 'loading'
      : !profile
        ? 'error'
        : derived.accountId && derived.accountRole
          ? 'ready'
          : 'unlinked';

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        loading,
        profileLoading,
        signOut,
        refreshProfile,
        account,
        defaultCurrency: account?.default_currency ?? DEFAULT_CURRENCY,
        accountStatus,
        accountStatusDetail: statusDetail,
        ...derived,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    return {
      user: null,
      profile: null,
      loading: false,
      profileLoading: false,
      signOut: async () => {
        window.location.href = '/login';
      },
      refreshProfile: async () => {},
      account: null,
      defaultCurrency: DEFAULT_CURRENCY,
      accountStatus: 'loading',
      accountStatusDetail: null,
      accountId: null,
      accountRole: null,
      isOwner: false,
      isAdmin: false,
      isAgent: false,
      isViewer: false,
      canManageMembers: false,
      canEditSettings: false,
      canSendMessages: false,
    };
  }
  return ctx;
}
