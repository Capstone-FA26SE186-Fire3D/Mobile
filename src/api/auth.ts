import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { File } from 'expo-file-system';
import { apiClient } from './client';
import { clearQrCache } from './qr-cache';
import { ApiError } from './types/common';
import type { ApiRequestOptions } from './types/common';
import { completeGoogleTrainee, exchangeFirebaseToken, linkGoogleAccount } from './google.contract';

export type Account = {
  id: string;
  email: string;
  fullName: string | null;
  username?: string | null;
  profileRevision?: number;
  role: 'PlatformAdmin' | 'OrganizationUser' | 'Trainee';
  organizationId: string | null;
  dob?: string | null;
  gender?: UserGender | null;
  phoneNumber?: string | null;
  avatarUrl?: string | null;
  emailVerifiedAt?: string | null;
};

export type UserGender = 'Male' | 'Female' | 'Other' | 'PreferNotToSay';

type LoginResponse = { accessToken: string; refreshToken: string; user: Account };
export type GoogleExchangeResponse = {
  status: 'Authenticated' | 'OnboardingRequired';
  authentication?: LoginResponse | null;
  onboardingToken?: string | null;
  expiresAt?: string | null;
  onboarding?: { email?: string | null; fullName?: string | null } | null;
};
type StoredSession = { accessToken: string; refreshToken: string; accountId?: string };

const SESSION_KEY = 'fire3d.auth.session.v1';
// Last profile the API confirmed: lets the app open signed-in when it starts without a network.
const ACCOUNT_KEY = 'fire3d.auth.account.v1';
let currentSession: StoredSession | null = null;
let refreshPromise: Promise<Account> | null = null;
let loginEpoch = 0;

// Rotating tokens keeps the login. A logout or a new login, even by the same
// person, must stop a pending playtest operation before it can use another family.
export function captureSession(accountId?: string) {
  const epoch = loginEpoch;
  return () => {
    if (epoch !== loginEpoch ||
        (accountId && currentSession?.accountId && currentSession.accountId !== accountId))
      throw new Error('Phiên đăng nhập đã thay đổi. Hãy mở lại lượt chạy thử.');
  };
}

function changeLogin() {
  loginEpoch++;
  refreshPromise = null;
}

// Native keeps secrets in the Keychain/Keystore; web (dev/e2e only) falls back to localStorage.
async function storeGet(key: string): Promise<string | null> {
  if (Platform.OS !== 'web') return SecureStore.getItemAsync(key);
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

async function storeSet(key: string, value: string): Promise<void> {
  if (Platform.OS !== 'web') return SecureStore.setItemAsync(key, value);
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // The session continues in memory when browser storage is unavailable.
  }
}

async function storeDelete(key: string): Promise<void> {
  if (Platform.OS !== 'web') return SecureStore.deleteItemAsync(key);
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // Nothing to clear.
  }
}

async function readSession(): Promise<StoredSession | null> {
  if (currentSession) return currentSession;
  const raw = await storeGet(SESSION_KEY);
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      value &&
      typeof value === 'object' &&
      'accessToken' in value &&
      typeof value.accessToken === 'string' &&
      'refreshToken' in value &&
      typeof value.refreshToken === 'string'
    ) {
      currentSession = {
        accessToken: value.accessToken,
        refreshToken: value.refreshToken,
        accountId: 'accountId' in value && typeof value.accountId === 'string'
          ? value.accountId : undefined,
      };
      return currentSession;
    }
  } catch {
    // Treat malformed device state as a missing session.
  }
  await storeDelete(SESSION_KEY);
  return null;
}

async function saveSession(session: StoredSession): Promise<void> {
  const check = captureSession();
  await storeSet(SESSION_KEY, JSON.stringify(session));
  check();
  currentSession = session;
}

async function cacheAccount(account: Account): Promise<void> {
  try {
    await storeSet(ACCOUNT_KEY, JSON.stringify(account));
  } catch {
    // The cache is an optimisation: a failed write never blocks sign-in.
  }
}

async function cachedAccount(): Promise<Account | null> {
  try {
    const raw = await storeGet(ACCOUNT_KEY);
    const value: unknown = raw ? JSON.parse(raw) : null;
    return value &&
      typeof value === 'object' &&
      'id' in value &&
      typeof value.id === 'string' &&
      'role' in value &&
      (value.role === 'Trainee' || value.role === 'OrganizationUser')
      ? (value as Account)
      : null;
  } catch {
    return null;
  }
}

/** Roles the app serves; others sign in on the web. */
const APP_ROLES = ['Trainee', 'OrganizationUser'];
const WEB_ONLY_ROLES: Record<string, string> = {
  FireSafetyExpert:
    'Tài khoản Chuyên viên PCCC dùng trên web tại fet3d.io.vn, không dùng trên ứng dụng điện thoại.',
  PlatformAdmin:
    'Tài khoản quản trị dùng trên web tại fet3d.io.vn, không dùng trên ứng dụng điện thoại.',
};

async function acceptAuthentication(response: LoginResponse, refreshing = false): Promise<Account> {
  const role = response?.user?.role;
  if (typeof role === 'string' && Object.hasOwn(WEB_ONLY_ROLES, role))
    throw new Error(WEB_ONLY_ROLES[role]);
  if (
    !response ||
    typeof response.accessToken !== 'string' ||
    typeof response.refreshToken !== 'string' ||
    !response.user ||
    !APP_ROLES.includes(response.user.role)
  ) {
    throw new Error(
      'Phiên đăng nhập không hợp lệ hoặc loại tài khoản này chưa dùng được trên ứng dụng.',
    );
  }
  if (!refreshing) changeLogin();
  await saveSession({ ...response, accountId: response.user.id });
  await cacheAccount(response.user);
  return response.user;
}

export async function clearSession(): Promise<void> {
  changeLogin();
  currentSession = null;
  clearQrCache();
  await Promise.all([storeDelete(SESSION_KEY), storeDelete(ACCOUNT_KEY)]);
}

export async function loginWithPassword(email: string, password: string): Promise<Account> {
  const response = await apiClient.request<LoginResponse>('/api/auth/login', {
    json: { email, password },
  });
  if (
    !response ||
    typeof response.accessToken !== 'string' ||
    typeof response.refreshToken !== 'string' ||
    !response.user ||
    typeof response.user.id !== 'string' ||
    typeof response.user.email !== 'string'
  ) {
    throw new Error('Máy chủ FET3D trả dữ liệu đăng nhập không hợp lệ. Hãy thử lại sau.');
  }
  return acceptAuthentication(response);
}

export async function loginWithFirebase(idToken: string): Promise<GoogleExchangeResponse> {
  const result = await exchangeFirebaseToken(
    (path, options) => apiClient.request(path, options),
    idToken,
  );
  if (result.status === 'Authenticated')
    await acceptAuthentication(result.authentication as LoginResponse);
  return result as GoogleExchangeResponse;
}

export async function completeGoogleOnboarding(
  onboardingToken: string,
  username: string,
): Promise<Account> {
  const parsed = await completeGoogleTrainee(
    (path, options) => apiClient.request(path, options),
    onboardingToken,
    username,
  );
  if (parsed.status !== 'Authenticated')
    throw new Error('Máy chủ FET3D chưa tạo phiên đăng nhập sau khi hoàn tất Google. Hãy thử lại.');
  return acceptAuthentication(parsed.authentication as LoginResponse);
}

export type GoogleLinkResponse = { user: Account; alreadyLinked: boolean; requiresLogin: boolean };
export function linkCurrentGoogle(
  idToken: string,
  currentPassword: string,
): Promise<GoogleLinkResponse> {
  return linkGoogleAccount(
    requestWithSession,
    idToken,
    currentPassword,
  ) as Promise<GoogleLinkResponse>;
}

export type RegisterTraineeInput = {
  email: string;
  username: string;
  password: string;
  confirmPassword: string;
  fullName: string;
  dob: string | null;
  gender: UserGender | null;
  phoneNumber: string | null;
  registrationToken: string;
};

export function requestRegistrationOtp(email: string): Promise<void> {
  return apiClient.request<void>('/api/auth/registration/request-otp', { json: { email } });
}

export function verifyRegistrationOtp(
  email: string,
  otp: string,
): Promise<{ registrationToken: string; expiresAt: string }> {
  return apiClient.request('/api/auth/registration/verify-otp', { json: { email, otp } });
}

export async function registerTrainee(input: RegisterTraineeInput): Promise<Account> {
  const account = await apiClient.request<Account>('/api/auth/register/trainee', {
    json: input,
  });
  if (!account || typeof account.id !== 'string' || account.role !== 'Trainee') {
    throw new Error('Máy chủ FET3D trả dữ liệu đăng ký không hợp lệ. Hãy thử lại sau.');
  }
  return account;
}

async function refreshSession(session: StoredSession): Promise<Account> {
  if (refreshPromise) return refreshPromise;
  const check = captureSession(session.accountId);
  const flight = (async () => {
    const response = await apiClient.request<LoginResponse>('/api/auth/refresh', {
      json: { refreshToken: session.refreshToken },
    });
    check();
    try {
      if (session.accountId && response.user?.id !== session.accountId)
        throw new Error('Tài khoản trả về không khớp phiên đăng nhập.');
      return await acceptAuthentication(response, true);
    } catch (issue) {
      check();
      await clearSession();
      throw issue;
    }
  })();
  refreshPromise = flight;
  try {
    return await flight;
  } finally {
    if (refreshPromise === flight) refreshPromise = null;
  }
}

export async function requestWithSession<T>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<T> {
  const response = await requestWithSessionMeta<T>(path, options);
  return response.data;
}

async function requestWithSessionMeta<T>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<{ data: T; etag: string | null }> {
  const check = captureSession();
  const session = await readSession();
  check();
  if (!session) throw new ApiError('Phiên đăng nhập đã hết. Vui lòng đăng nhập lại.', 401);
  try {
    return await apiClient.requestWithMeta<T>(path, {
      ...options,
      accessToken: session.accessToken,
    });
  } catch (error) {
    check();
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    try {
      if (currentSession?.accessToken === session.accessToken) await refreshSession(session);
    } catch (refreshError) {
      check();
      if (refreshError instanceof ApiError && [400, 401, 403].includes(refreshError.status)) {
        await clearSession();
      }
      throw refreshError;
    }
    const refreshed = await readSession();
    check();
    if (!refreshed) throw new ApiError('Phiên đăng nhập đã hết. Vui lòng đăng nhập lại.', 401);
    return apiClient.requestWithMeta<T>(path, { ...options, accessToken: refreshed.accessToken });
  }
}

async function currentProfileEtag(): Promise<string> {
  const response = await requestWithSessionMeta<Account>('/api/auth/me');
  if (!response.etag) throw new Error('Chưa tải được phiên bản hồ sơ. Vui lòng thử lại.');
  return response.etag;
}

export async function getCurrentAccount(): Promise<Account> {
  const account = await requestWithSession<Account>('/api/auth/me');
  await cacheAccount(account);
  return account;
}

export type ProfileUpdate = {
  fullName?: string;
  username?: string;
  dob?: string | null;
  gender?: UserGender | null;
  phoneNumber?: string | null;
};

export function updateCurrentProfile(input: ProfileUpdate): Promise<Account> {
  return currentProfileEtag()
    .then((etag) =>
      requestWithSession<Account>('/api/auth/me', {
        method: 'PATCH',
        headers: { 'If-Match': etag },
        json: input,
      }),
    )
    .then(async (account) => {
      await cacheAccount(account);
      return account;
    });
}

export function changeCurrentPassword(currentPassword: string, newPassword: string): Promise<void> {
  return requestWithSession<void>('/api/auth/change-password', {
    json: { currentPassword, newPassword },
  });
}

export function logoutAllSessions(): Promise<void> {
  return requestWithSession<void>('/api/auth/logout-all', { method: 'POST' });
}

export function requestPasswordReset(email: string): Promise<void> {
  return apiClient.request<void>('/api/auth/forgot-password', { json: { email } });
}

export function resetPassword(token: string, newPassword: string): Promise<void> {
  return apiClient.request<void>('/api/auth/reset-password', { json: { token, newPassword } });
}

export function resendVerification(email: string): Promise<void> {
  return apiClient.request<void>('/api/auth/resend-verification', { json: { email } });
}

export function verifyEmail(token: string): Promise<void> {
  return apiClient.request<void>('/api/auth/verify-email', { json: { token } });
}

export type AvatarResponse = { url: string; expiresAt: string };

export async function getCurrentAvatar(): Promise<AvatarResponse | null> {
  try {
    return await requestWithSession<AvatarResponse>('/api/me/avatar');
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export function deleteCurrentAvatar(): Promise<void> {
  return currentProfileEtag().then((etag) =>
    requestWithSession<void>('/api/me/avatar', {
      method: 'DELETE',
      headers: { 'If-Match': etag },
    }),
  );
}

const AVATAR_MAX_BYTES = 5 * 1024 * 1024;

/** The multipart part an avatar is sent as: the file's bytes with our own name and content type. */
export type AvatarFormPart = { name: string; type: string; bytes: () => Promise<Uint8Array> };

/**
 * Expo 57 replaces the global fetch with expo/fetch, whose FormData only takes strings, Blobs or objects with `bytes()`.
 * A React Native `{ uri, name, type }` part makes it throw "Unsupported FormDataPart implementation" before anything is
 * sent, which apiClient reports as a lost connection, so the part carries the picked file's bytes instead of its URI.
 */
export function avatarFormPart(uri: string, contentType: string): AvatarFormPart {
  const file = new File(uri);
  const extension =
    contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg';
  return {
    name: `avatar.${extension}`,
    type: contentType,
    bytes: async () => new Uint8Array(await file.bytes()),
  };
}

export async function uploadCurrentAvatar(
  uri: string,
  contentType: string,
): Promise<AvatarResponse> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
    throw new Error('Chỉ hỗ trợ ảnh JPEG, PNG hoặc WebP.');
  }
  const size = new File(uri).size ?? 0;
  if (size < 1 || size > AVATAR_MAX_BYTES) {
    throw new Error('Ảnh đại diện phải có dung lượng tối đa 5 MB.');
  }
  // Multipart through the API, not a PUT to the presigned S3 URL: on Android a React Native Blob body is sent with the
  // blob's own type instead of our Content-Type header, so S3 (which signs content-type) answered 403 SignatureDoesNotMatch.
  const form = new FormData();
  form.append('file', avatarFormPart(uri, contentType) as unknown as Blob);
  const etag = await currentProfileEtag();
  return requestWithSession<AvatarResponse>('/api/me/avatar/upload', {
    method: 'POST',
    headers: { 'If-Match': etag },
    body: form,
  });
}

/** True when the API could not answer (offline, timeout, 5xx, 429) so the stored session says nothing about validity. */
function isTransientFailure(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status >= 500 || error.status === 429 || error.status === 408;
}

export async function restoreSession(): Promise<Account | null> {
  const session = await readSession();
  if (!session) return null;
  try {
    const account = await apiClient.request<Account>('/api/auth/me', {
      accessToken: session.accessToken,
    });
    await cacheAccount(account);
    return account;
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) {
      await clearSession();
      return null;
    }
    if (!(error instanceof ApiError) || error.status !== 401) return offlineAccount(error);
    try {
      return await refreshSession(session);
    } catch (refreshError) {
      if (refreshError instanceof ApiError && [400, 401, 403].includes(refreshError.status)) {
        await clearSession();
        return null;
      }
      return offlineAccount(refreshError);
    }
  }
}

/** Starting without a network keeps the user signed in with the last confirmed profile; API calls then fail on their own. */
async function offlineAccount(error: unknown): Promise<Account> {
  if (isTransientFailure(error)) {
    const account = await cachedAccount();
    if (account) return account;
  }
  throw error;
}

export async function logoutSession(): Promise<void> {
  try {
    const session = await readSession();
    if (session) {
      try {
        await apiClient.request<void>('/api/auth/logout', {
          method: 'POST',
          accessToken: session.accessToken,
        });
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401) return;
        await refreshSession(session);
        const refreshed = await readSession();
        if (!refreshed) return;
        await apiClient.request<void>('/api/auth/logout', {
          method: 'POST',
          accessToken: refreshed.accessToken,
        });
      }
    }
  } catch {
    // Local logout must still complete when the API is unreachable.
  } finally {
    await clearSession();
  }
}
