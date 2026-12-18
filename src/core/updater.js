// Lightweight version update checker for ComicLens AI Open Source releases.
// Strictly blocks network calls when `localOnly` is active; zero telemetry or tracking.

export const DEFAULT_UPDATE_MANIFEST_URL =
  'https://api.github.com/repos/Nhwt666/Yomira/releases/latest';

function parseSemver(ver) {
  const clean = String(ver || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0];
  const parts = clean.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

/** Returns 1 if a > b, -1 if a < b, 0 if equal (or invalid). */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

/**
 * Checks either a GitHub Releases `/releases/latest` endpoint OR a `release-manifest.json` URL.
 */
export async function checkForUpdate({
  currentVersion,
  manifestUrl = DEFAULT_UPDATE_MANIFEST_URL,
  localOnly = false,
  fetchImpl = globalThis.fetch
} = {}) {
  if (localOnly) {
    return {
      ok: false,
      blocked: true,
      currentVersion: String(currentVersion || '0.0.0'),
      error: 'Chế độ Chỉ dùng Local đang bật — không kiểm tra bản cập nhật online.'
    };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(manifestUrl);
    if (parsedUrl.protocol !== 'https:') throw new Error('HTTPS_REQUIRED');
  } catch {
    return { ok: false, currentVersion: String(currentVersion || '0.0.0'), error: 'URL cập nhật không hợp lệ.' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetchImpl(parsedUrl.href, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'follow',
      signal: controller.signal
    });
    if (!res.ok) {
      return {
        ok: false,
        currentVersion: String(currentVersion || '0.0.0'),
        status: res.status,
        error: res.status === 404 ? 'Chưa có bản phát hành công khai trên GitHub Releases.' : `HTTP ${res.status}`
      };
    }
    const data = await res.json();
    const latestVersion = String(data.version || data.tag_name || '')
      .trim()
      .replace(/^v/i, '');
    if (!parseSemver(latestVersion)) {
      return { ok: false, currentVersion: String(currentVersion || '0.0.0'), error: 'Định dạng phiên bản không hợp lệ.' };
    }
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
    const zipAsset = Array.isArray(data.assets)
      ? data.assets.find((a) => typeof a?.browser_download_url === 'string' && a.browser_download_url.endsWith('.zip'))
      : null;

    return {
      ok: true,
      currentVersion: String(currentVersion || '0.0.0'),
      latestVersion,
      hasUpdate,
      releaseUrl: data.releaseUrl || data.html_url || '',
      downloadUrl: data.downloadUrl || zipAsset?.browser_download_url || '',
      notes: String(data.notes || data.body || '').slice(0, 400)
    };
  } catch (err) {
    return {
      ok: false,
      currentVersion: String(currentVersion || '0.0.0'),
      error: err?.name === 'AbortError' ? 'Hết thời gian kiểm tra cập nhật.' : String(err?.message || err)
    };
  } finally {
    clearTimeout(timer);
  }
}
