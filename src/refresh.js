import { loadRefreshSnapshot, saveTokens, isExpired, withRefreshLock, beginTokenOperation } from './tokens.js';

const { HIVE_CLIENT_ID, HIVE_CLIENT_SECRET, HIVE_TOKEN_URL } = process.env;

// Exchange the stored (single-use) refresh token for a fresh access token.
// Hive ROTATES refresh tokens: each refresh returns a NEW refresh token that
// we must persist, or the next refresh will fail and force re-authorization.
let inFlight = null;

// Coalesce refreshes within this Node process, including token persistence.
// An observed token allows stale 401/expiry callers to reuse a newer valid token.
// No argument retains explicit/manual forced refresh semantics.
export function refreshTokens(observedAccessToken) {
  if (inFlight) return inFlight;
  inFlight = withRefreshLock(owner => exchangeAndSave(observedAccessToken, owner)).finally(() => { inFlight = null; });
  return inFlight;
}

async function exchangeAndSave(observedAccessToken, lockOwner) {
  const {tokens: current, expectedRaw} = await loadRefreshSnapshot();
  if (typeof observedAccessToken === 'string' &&
      current.access_token !== observedAccessToken && !isExpired(current)) return current;
  if (typeof current.refresh_token !== 'string' || !current.refresh_token.trim()) {
    throw new Error('No refresh_token stored. Run "npm run authorize" again.');
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: current.refresh_token,
    client_id: HIVE_CLIENT_ID,
    client_secret: HIVE_CLIENT_SECRET,
  });

  await beginTokenOperation(expectedRaw, lockOwner);
  let res, text;
  try {
    res = await fetch(HIVE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(30000),
    });
    text = await res.text();
  } catch {
    throw new Error('Token refresh request failed; authorization state may be uncertain');
  }
  if (!res.ok) {
    throw new Error('Token refresh failed (' + res.status + '); authorization may need review');
  }
  let response;
  try { response = JSON.parse(text); }
  catch { throw new Error('Token refresh returned invalid JSON'); }
  return await saveTokens(response, { retryTransientPersistence: true, expectedRaw, lockOwner });
}

// Allow running directly: `npm run refresh`
if (import.meta.url === `file://${process.argv[1]}`) {
  refreshTokens()
    .then((t) => console.log('Refreshed. New access token valid until', new Date(t.expires_at).toISOString()))
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
}
