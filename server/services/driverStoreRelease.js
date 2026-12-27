import { newerVersion, safeStoreUrl } from '../../shared/driverAlerts.js';

// Only announce a version Apple actually lists for the US storefront.
// Cache successful results and coalesce simultaneous driver requests.
export function createAppleReleaseLookup(request = fetch, clock = Date.now) {
  let cached = null;
  let refreshAt = 0;
  let pending;
  return async function appleRelease() {
    if (pending) return pending;
    if (clock() < refreshAt) return cached;
    pending = (async () => {
      try {
        const response = await request('https://itunes.apple.com/lookup?bundleId=com.portflow.driverapp&country=us',
          { signal: AbortSignal.timeout(4000) });
        if (!response.ok) throw new Error('Store unavailable');
        const { results } = await response.json();
        const app = results.find(row => row.bundleId === 'com.portflow.driverapp' && row.trackId === 6794965988);
        const storeUrl = safeStoreUrl(app?.trackViewUrl, 'ios');
        cached = storeUrl && newerVersion('0', app?.version) ? { version: app.version, storeUrl } : null;
        refreshAt = clock() + 15 * 60_000;
      } catch {
        refreshAt = clock() + 60_000;
      }
      return cached;
    })();
    try { return await pending; } finally { pending = null; }
  };
}
