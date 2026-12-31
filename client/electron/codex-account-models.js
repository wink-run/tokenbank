'use strict';
// Live model list for a ChatGPT-account Codex subscription.
// Auth headers come from the same applyAuth path the gateway uses.
// Tokens are never written to logs.

const oauth = require('./oauth');
const {
  CODEX_CLIENT_VERSION,
  codexFallbackModelNames,
  parseCodexModelsPayload,
} = require('../shared/codex-subscription-models');

const CACHE_TTL_MS = 15 * 60 * 1000;

let cache = null;
let attemptedKey = null; // account of the latest refresh, successful or not

function cacheAccountKey(credentials) {
  const id = credentials && (credentials.account_id || credentials.email);
  return id ? String(id) : 'default';
}

// The last live answer outlives the TTL: falling back to the fixed list would
// advertise models this account's plan cannot call. The TTL only says when to ask again.
function listedModelNames() {
  if (cache && Array.isArray(cache.names) && cache.names.length) {
    return cache.names.slice();
  }
  return codexFallbackModelNames();
}

function codexModelCacheStale() {
  return !cache || (Date.now() - cache.at) >= CACHE_TTL_MS;
}

/** The signed-in account differs from the one last asked about (re-login, workspace switch). */
function codexAccountChanged(credentials) {
  return attemptedKey !== null && !!credentials && cacheAccountKey(credentials) !== attemptedKey;
}

function resetCodexModelCache() {
  cache = null;
  attemptedKey = null;
}

async function fetchCodexAccountModels(credentials, { requestImpl } = {}) {
  const auth = oauth.applyAuth('codex', {
    headers: { Accept: 'application/json' },
    body: undefined,
    credentials: credentials || {},
  });
  const base = String(auth.baseUrl || 'https://chatgpt.com/backend-api/codex').replace(/\/$/, '');
  const url = `${base}/models?client_version=${encodeURIComponent(CODEX_CLIENT_VERSION)}`;
  const res = requestImpl
    ? await requestImpl(url, auth.headers)
    : await oauth.oauthHttp(url, { method: 'GET', headers: auth.headers }).then((resp) => {
      let json = null;
      try { json = resp.text ? JSON.parse(resp.text) : null; } catch { json = null; }
      return { status: resp.status, json };
    });
  const status = res && res.status;
  if (!(status >= 200 && status < 300)) {
    const err = new Error(`codex models HTTP ${status || 0}`);
    err.status = status || 0;
    throw err;
  }
  const names = parseCodexModelsPayload(res.json);
  if (!names.length) throw new Error('codex models response had no listed models');
  return names;
}

async function refreshCodexAccountModels(credentials, opts = {}) {
  const key = cacheAccountKey(credentials);
  attemptedKey = key;
  try {
    const names = await fetchCodexAccountModels(credentials, opts);
    cache = { key, names, at: Date.now(), source: 'live' };
    return { names: names.slice(), source: 'live' };
  } catch (err) {
    if (cache && cache.key === key && cache.source === 'live') {
      return { names: cache.names.slice(), source: 'live' };
    }
    cache = null; // another account's list says nothing about this one
    const names = codexFallbackModelNames();
    return { names, source: 'fallback', error: String((err && err.message) || 'codex models fetch failed') };
  }
}

module.exports = {
  CACHE_TTL_MS,
  listedModelNames,
  codexModelCacheStale,
  codexAccountChanged,
  resetCodexModelCache,
  fetchCodexAccountModels,
  refreshCodexAccountModels,
};
