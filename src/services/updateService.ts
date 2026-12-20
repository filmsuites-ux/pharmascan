/**
 * In-App Update Checker Service
 *
 * Checks the latest published PharmaScan release on GitHub Releases and compares
 * its embedded commit SHA against the build SHA baked into this app bundle.
 * Silently returns updateAvailable=false when offline so offline usage is never blocked.
 */

export const LATEST_APK_DOWNLOAD_URL =
  'https://github.com/filmsuites-ux/pharmascan/releases/latest/download/PharmaScan.apk';

const LATEST_RELEASE_API_URL =
  'https://api.github.com/repos/filmsuites-ux/pharmascan/releases/latest';

export interface AppUpdateInfo {
  checked: boolean;
  updateAvailable: boolean;
  currentBuild: string;
  latestBuild: string | null;
  downloadUrl: string;
  releaseName: string;
  publishedAt: string | null;
  error?: string;
}

declare const __APP_BUILD_SHA__: string;

export function getCurrentBuildSha(): string {
  try {
    if (typeof __APP_BUILD_SHA__ === 'string' && __APP_BUILD_SHA__.trim()) {
      return __APP_BUILD_SHA__.trim().slice(0, 7).toLowerCase();
    }
  } catch {
    // Fallback when executed outside Vite (e.g. unit tests)
  }
  return 'dev';
}

export function extractBuildShaFromRelease(body?: string | null, name?: string | null): string | null {
  const combined = `${body || ''} ${name || ''}`;
  const match = combined.match(/\b([0-9a-f]{7,40})\b/i);
  return match ? match[1].slice(0, 7).toLowerCase() : null;
}

export async function checkForAppUpdate(timeoutMs: number = 6000): Promise<AppUpdateInfo> {
  const currentBuild = getCurrentBuildSha();
  const baseResult: AppUpdateInfo = {
    checked: false,
    updateAvailable: false,
    currentBuild,
    latestBuild: null,
    downloadUrl: LATEST_APK_DOWNLOAD_URL,
    releaseName: 'PharmaScan Latest APK',
    publishedAt: null,
  };

  if (typeof fetch !== 'function') {
    return baseResult;
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const resp = await fetch(LATEST_RELEASE_API_URL, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller?.signal,
    });
    if (!resp.ok) {
      return { ...baseResult, error: `Update check failed (${resp.status}).` };
    }
    const data: any = await resp.json();
    const latestBuild = extractBuildShaFromRelease(data?.body, data?.name);
    const apkAsset = Array.isArray(data?.assets)
      ? data.assets.find((a: any) => typeof a?.name === 'string' && a.name.toLowerCase().endsWith('.apk'))
      : null;

    const updateAvailable = Boolean(
      latestBuild &&
        currentBuild !== 'dev' &&
        currentBuild !== 'local' &&
        latestBuild !== currentBuild
    );

    return {
      checked: true,
      updateAvailable,
      currentBuild,
      latestBuild,
      downloadUrl: apkAsset?.browser_download_url || LATEST_APK_DOWNLOAD_URL,
      releaseName: data?.name || 'PharmaScan Latest APK',
      publishedAt: data?.published_at || null,
    };
  } catch (err: any) {
    return {
      ...baseResult,
      error: err?.name === 'AbortError' ? 'Update check timed out.' : 'Offline — could not check for updates.',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
