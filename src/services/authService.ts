import { PharmacyUserSession } from '../types/pharmacy';
import { SmsSendResult } from './smsService';
import { resolveApiUrl } from './networkClient';

const AUTH_STORAGE_KEY = 'pharmascan_auth_session';
const AUTH_TOKEN_KEY = 'pharmascan_auth_token';

export const DEFAULT_SHOP_NAME = 'My Pharmacy Store';

export function getAuthToken(): string | null {
  try {
    return localStorage.getItem(AUTH_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setAuthToken(token?: string): void {
  try {
    if (token) {
      localStorage.setItem(AUTH_TOKEN_KEY, token);
    } else {
      localStorage.removeItem(AUTH_TOKEN_KEY);
    }
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Retrieves the current authenticated user session from persistent local storage.
 * OFFLINE-FIRST: Does NOT require internet connection to verify previous session.
 */
export function getCurrentUser(): PharmacyUserSession | null {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const session = JSON.parse(raw) as PharmacyUserSession;
    if (session && session.isAuthenticated && (session.email || session.phone)) {
      return session;
    }
    return null;
  } catch (err) {
    console.error('Failed to read auth session from storage:', err);
    return null;
  }
}

/**
 * Checks if current session has server-verified admin privileges
 */
export function isMasterAdmin(session?: PharmacyUserSession | null): boolean {
  const current = session || getCurrentUser();
  return Boolean(current?.isMasterAdmin);
}

/**
 * Dispatches OTP strictly through server-side Fast2SMS endpoint
 */
export async function sendOtpToPhone(
  recipient: string
): Promise<{ expiresAt: number; smsResult: SmsSendResult }> {
  const cleanPhone = recipient.replace(/\D/g, '').slice(-10);
  try {
    const resp = await fetch(resolveApiUrl('/api/auth/send-otp'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: cleanPhone }),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok && data?.success) {
      return {
        expiresAt: data.expiresAt || Date.now() + 5 * 60 * 1000,
        smsResult: {
          success: true,
          message: data.message || 'OTP sent via server SMS gateway.',
          provider: 'Fast2SMS Server Gateway',
          timestamp: new Date().toLocaleTimeString(),
        },
      };
    }
    return {
      expiresAt: 0,
      smsResult: {
        success: false,
        message: data?.error || 'Failed to dispatch OTP via server.',
        provider: 'Fast2SMS Server Gateway',
        timestamp: new Date().toLocaleTimeString(),
      },
    };
  } catch {
    return {
      expiresAt: 0,
      smsResult: {
        success: false,
        message: 'OTP server unreachable. Use Offline Local Mode if you are working without internet.',
        provider: 'Offline',
        timestamp: new Date().toLocaleTimeString(),
      },
    };
  }
}

/**
 * Authenticates using Mobile Number and server-verified OTP
 */
export async function loginWithPhoneOtp(
  phone: string,
  enteredOtp: string,
  shopDetails?: { shopName?: string; ownerName?: string; form20?: string; form21?: string }
): Promise<PharmacyUserSession> {
  const cleanPhone = phone.replace(/\D/g, '').slice(-10);
  const resp = await fetch(resolveApiUrl('/api/auth/verify-otp'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: cleanPhone, otp: enteredOtp.trim() }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data?.verified) {
    throw new Error(data?.error || 'Invalid or expired OTP.');
  }

  const isMaster = Boolean(data?.isMasterAdmin);
  const shopName = shopDetails?.shopName?.trim() || `Pharmacy Store (${cleanPhone.slice(-4)})`;
  const name = shopDetails?.ownerName?.trim() || `Owner (${cleanPhone})`;

  const session: PharmacyUserSession = {
    email: `shop_${cleanPhone}@pharmascan.local`,
    name,
    shopName,
    phone: cleanPhone,
    provider: 'phone',
    isAuthenticated: true,
    isMasterAdmin: isMaster,
    lastLoginAt: new Date().toISOString(),
    drugLicenses: {
      form20: shopDetails?.form20 || '',
      form21: shopDetails?.form21 || '',
    },
  };

  try {
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
    setAuthToken(data?.token);
    recordRegisteredShop(session);
  } catch (err) {
    console.error('Failed to save phone auth session:', err);
  }

  return session;
}

/**
 * Starts an explicit local-only offline pharmacy session (no fake OTP bypass)
 */
export function loginOfflineLocal(shopDetails?: { shopName?: string; ownerName?: string }): PharmacyUserSession {
  const shopName = shopDetails?.shopName?.trim() || DEFAULT_SHOP_NAME;
  const name = shopDetails?.ownerName?.trim() || 'Pharmacy Owner';
  const session: PharmacyUserSession = {
    email: 'offline@pharmascan.local',
    name,
    shopName,
    provider: 'phone',
    isAuthenticated: true,
    isMasterAdmin: false,
    lastLoginAt: new Date().toISOString(),
  };
  try {
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
    setAuthToken(undefined);
  } catch (err) {
    console.error('Failed to save offline session:', err);
  }
  return session;
}

/**
 * Records registered shop locally for admin analytics
 */
export function recordRegisteredShop(session: PharmacyUserSession): void {
  try {
    const raw = localStorage.getItem('pharmascan_all_registered_shops') || '[]';
    const shops = JSON.parse(raw) as any[];
    const existingIndex = shops.findIndex((s) => s.phone === session.phone || s.email === session.email);
    const shopEntry = {
      phone: session.phone || '',
      email: session.email || '',
      shopName: session.shopName || session.name,
      ownerName: session.name,
      lastLoginAt: session.lastLoginAt,
      isMasterAdmin: session.isMasterAdmin || false,
    };
    if (existingIndex >= 0) {
      shops[existingIndex] = shopEntry;
    } else {
      shops.push(shopEntry);
    }
    localStorage.setItem('pharmascan_all_registered_shops', JSON.stringify(shops));
  } catch (err) {
    console.warn('Could not record registered shop:', err);
  }
}

/**
 * Retrieves all registered shops (For Master Admin Panel only)
 */
export function getAllRegisteredShops(): any[] {
  try {
    const raw = localStorage.getItem('pharmascan_all_registered_shops');
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

/**
 * Checks if the user is authenticated.
 */
export function isUserAuthenticated(): boolean {
  return getCurrentUser() !== null;
}

/**
 * Authenticates using Google Sign-In.
 * Stores user profile locally for offline re-use.
 * Never stores passwords or secrets.
 */
export async function loginWithGoogle(
  customUser?: { email?: string; name?: string; avatar?: string }
): Promise<PharmacyUserSession> {
  if (!customUser?.email) {
    throw new Error('Email is required for sign-in.');
  }
  const email = customUser.email;
  const name = customUser.name || email.split('@')[0];

  const session: PharmacyUserSession = {
    email,
    name,
    avatar: customUser.avatar,
    provider: 'google',
    isAuthenticated: true,
    lastLoginAt: new Date().toISOString(),
  };

  try {
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
  } catch (err) {
    console.error('Failed to save auth session to localStorage:', err);
  }

  return session;
}

/**
 * Signs the user out.
 */
export function logoutUser(): void {
  try {
    localStorage.removeItem(AUTH_STORAGE_KEY);
    setAuthToken(undefined);
  } catch (err) {
    console.error('Failed to remove auth session:', err);
  }
}

/**
 * Resets authentication state for testing / development reset.
 */
export function resetDevelopmentAuth(): void {
  logoutUser();
}

/**
 * Dispatches a 6-digit login OTP to the user's email address via server SMTP
 */
export async function sendOtpToEmail(
  email: string
): Promise<{ success: boolean; message: string; expiresAt?: number }> {
  const cleanEmail = email.trim().toLowerCase();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const resp = await fetch(resolveApiUrl('/api/auth/send-email-otp'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: cleanEmail }),
      signal: controller.signal,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.success) {
      throw new Error(data?.error || `Failed to send Email OTP (HTTP ${resp.status}).`);
    }
    return {
      success: true,
      message: data.message || `OTP sent to ${cleanEmail}`,
      expiresAt: data.expiresAt,
    };
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error('OTP server timed out. Please check if the backend server is running.');
    }
    if (err instanceof TypeError) {
      throw new Error('OTP server unreachable. Configure VITE_API_BASE_URL or start the backend server.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verifies Email OTP and creates an authenticated session
 */
export async function loginWithEmailOtp(
  email: string,
  enteredOtp: string
): Promise<PharmacyUserSession> {
  const cleanEmail = email.trim().toLowerCase();
  const resp = await fetch(resolveApiUrl('/api/auth/verify-email-otp'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: cleanEmail, otp: enteredOtp.trim() }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data?.verified) {
    throw new Error(data?.error || 'Invalid or expired Email OTP.');
  }

  const isMaster = Boolean(data?.isMasterAdmin);
  const session: PharmacyUserSession = {
    email: cleanEmail,
    name: cleanEmail.split('@')[0],
    shopName: `Pharmacy (${cleanEmail.split('@')[0]})`,
    provider: 'google',
    isAuthenticated: true,
    isMasterAdmin: isMaster,
    lastLoginAt: new Date().toISOString(),
  };

  try {
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
    setAuthToken(data?.token);
    recordRegisteredShop(session);
  } catch (err) {
    console.error('Failed to save email auth session:', err);
  }

  return session;
}
