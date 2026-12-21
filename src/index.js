'use strict';

const { fetch: undiciFetch, ProxyAgent } = require('undici');

// Refetch when < 10 minutes remain. The backend renews 1-hour tokens with 30 minutes left and
// 24-hour client-app tokens in their last 15 minutes, so the new token is already there when we ask.
const REFRESH_WINDOW_SECONDS = 600;
const ANTI_HAMMER_MS = 30000;
const TOKEN_API_TIMEOUT_MS = 15000;

class ReconnectRequiredError extends Error {
  constructor(message) {
    // The Token API says why (e.g. a client app whose secret changed); this is the fallback.
    super(message || 'Reconnect required: ask the app owner to click Reconnect on the website, then try again.');
    this.name = 'ReconnectRequiredError';
    this.status = 409;
    this.code = 'reauth_required';
  }
}

class TokenApiError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = 'TokenApiError';
    this.status = status;
    this.code = code;
  }
}

class ShopifyAuthError extends Error {
  constructor(message) {
    super(message || 'Shopify rejected the access token (401) even after fetching a fresh one.');
    this.name = 'ShopifyAuthError';
    this.status = 401;
  }
}

function isValidUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function isReplayableBody(body) {
  return (
    body === undefined ||
    body === null ||
    typeof body === 'string' ||
    body instanceof Uint8Array || // includes Buffer
    body instanceof URLSearchParams
  );
}

function isShopifyHost(hostname) {
  return typeof hostname === 'string' && hostname.toLowerCase().endsWith('.myshopify.com');
}

// Each option falls back to a standard environment variable, so `createClient()` with no
// arguments works once the five values from the website are in the project's .env.
function createClient(options = {}) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createClient: options object is required');
  }
  const env = options.env || process.env;
  const fromEnv = (name) => (typeof env[name] === 'string' && env[name].trim() !== '' ? env[name].trim() : undefined);
  const shop = options.shop !== undefined ? options.shop : fromEnv('SHOPIFY_STORE');
  const app = options.app !== undefined ? options.app : fromEnv('SHOPIFY_APP_ID');
  const projectKey = options.projectKey !== undefined ? options.projectKey : fromEnv('SHOPIFY_PROJECT_KEY');
  const tokenApiUrl = options.tokenApiUrl !== undefined ? options.tokenApiUrl : fromEnv('SHOPIFY_TOKEN_API_URL');
  const proxyUrl = options.proxyUrl !== undefined ? options.proxyUrl : fromEnv('SHOPIFY_PROXY_URL');
  const apiVersion = options.apiVersion !== undefined ? options.apiVersion : fromEnv('SHOPIFY_API_VERSION');
  if (typeof shop !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/.test(shop)) {
    throw new TypeError('createClient: "shop" (or SHOPIFY_STORE) is required and must be a hostname ending in .myshopify.com');
  }
  if (typeof app !== 'string' || app.trim() === '') {
    throw new TypeError('createClient: "app" (or SHOPIFY_APP_ID), the Shopify app client id, is required');
  }
  if (typeof projectKey !== 'string' || projectKey.trim() === '') {
    throw new TypeError('createClient: "projectKey" (or SHOPIFY_PROJECT_KEY) is required');
  }
  if (!isValidUrl(tokenApiUrl)) {
    throw new TypeError('createClient: "tokenApiUrl" (or SHOPIFY_TOKEN_API_URL) is required and must be a valid URL');
  }
  if (proxyUrl !== undefined && proxyUrl !== null && !isValidUrl(proxyUrl)) {
    throw new TypeError('createClient: "proxyUrl" must be a valid URL when provided');
  }
  if (apiVersion !== undefined && (typeof apiVersion !== 'string' || apiVersion === '')) {
    throw new TypeError('createClient: "apiVersion" must be a non-empty string when provided');
  }
  for (const hook of ['fetchImpl', 'now', 'proxyAgentFactory']) {
    if (options[hook] !== undefined && typeof options[hook] !== 'function') {
      throw new TypeError(`createClient: "${hook}" must be a function when provided`);
    }
  }

  const fetchImpl = options.fetchImpl || undiciFetch;
  const now = options.now || Date.now; // milliseconds
  const proxyAgentFactory =
    options.proxyAgentFactory ||
    ((uri, key) =>
      new ProxyAgent({ uri, token: 'Basic ' + Buffer.from('key:' + key).toString('base64') }));

  // In-memory state only.
  let cached = null; // { access_token, expires_at }
  let guardUntil = 0; // ms; no non-forced refetch before this time
  let inflight = null;
  let agent = null;
  let forbiddenGuardUntil = 0; // ms; a 403 refetches the token at most once per ANTI_HAMMER_MS

  function getAgent() {
    if (!agent) agent = proxyAgentFactory(proxyUrl, projectKey);
    return agent;
  }

  function inWindow(entry) {
    if (!entry || entry.expires_at === null || entry.expires_at === undefined) return false;
    return entry.expires_at - now() / 1000 < REFRESH_WINDOW_SECONDS;
  }

  async function fetchFromTokenApi({ renew = false } = {}) {
    const url = new URL(tokenApiUrl);
    url.searchParams.set('shop', shop);
    url.searchParams.set('app', app);
    // After a 401 the backend renews right away (at most once a minute per app), so a token that
    // Shopify revoked is replaced, or the app is reported as needing attention, on this call.
    if (renew) url.searchParams.set('force', '1');
    let res;
    try {
      res = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: { 'X-Project-Key': projectKey, Accept: 'application/json' },
        signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(TOKEN_API_TIMEOUT_MS) : undefined,
      });
    } catch {
      throw new TokenApiError('Could not reach the Token API', { status: undefined, code: 'network_error' });
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.status === 409) {
      const message = body && typeof body.message === 'string' && body.message ? body.message.slice(0, 500) : undefined;
      throw new ReconnectRequiredError(message);
    }
    if (res.status !== 200) {
      const code = body && typeof body.error === 'string' ? body.error.slice(0, 100) : undefined;
      throw new TokenApiError(`Token API request failed with status ${res.status}${code ? ` (${code})` : ''}`, {
        status: res.status,
        code,
      });
    }
    if (!body || typeof body.access_token !== 'string' || body.access_token === '') {
      throw new TokenApiError('Token API returned an unexpected response', { status: 200, code: 'bad_response' });
    }
    const expires_at = typeof body.expires_at === 'number' ? body.expires_at : null;
    return { access_token: body.access_token, expires_at };
  }

  function startFetch(opts) {
    if (inflight) return inflight;
    inflight = fetchFromTokenApi(opts)
      .then((entry) => {
        cached = entry;
        guardUntil = inWindow(entry) ? now() + ANTI_HAMMER_MS : 0;
        return entry;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  async function getToken({ force = false, renew = false } = {}) {
    if (!force) {
      if (cached && !inWindow(cached)) return { ...cached };
      if (cached && now() < guardUntil) return { ...cached };
    }
    const entry = await startFetch({ renew });
    return { ...entry };
  }

  async function discard(res) {
    try {
      if (res.body && typeof res.body.cancel === 'function') await res.body.cancel();
    } catch {
      /* ignore */
    }
  }

  async function request(pathOrUrl, init = {}) {
    if (typeof pathOrUrl !== 'string' || pathOrUrl === '') {
      throw new TypeError('request: path or URL is required');
    }
    const url = pathOrUrl.startsWith('/') ? new URL(`https://${shop}${pathOrUrl}`) : new URL(pathOrUrl);
    const viaShopify = isShopifyHost(url.hostname);
    const baseInit = init || {};
    const replayable = isReplayableBody(baseInit.body);

    async function send(token) {
      const headers = {};
      new Headers(baseInit.headers || {}).forEach((v, k) => {
        headers[k] = v;
      });
      const callInit = { ...baseInit, headers };
      if (viaShopify) {
        headers['x-shopify-access-token'] = token;
        if (proxyUrl) callInit.dispatcher = getAgent();
      } else {
        delete callInit.dispatcher;
      }
      return fetchImpl(url.toString(), callInit);
    }

    if (!viaShopify) return send(null);

    const { access_token } = await getToken();
    const res = await send(access_token);

    // 403: often a missing scope. If the client has since added it (and the token was renewed),
    // the Token API now has a token with the new scope. Ask once per 30 s and retry only if it changed.
    if (res.status === 403 && replayable && now() >= forbiddenGuardUntil) {
      forbiddenGuardUntil = now() + ANTI_HAMMER_MS;
      let latest;
      try {
        latest = await getToken({ force: true });
      } catch (err) {
        if (err instanceof TokenApiError) return res;
        throw err;
      }
      if (latest.access_token === access_token) return res;
      await discard(res);
      return send(latest.access_token);
    }

    if (res.status !== 401) return res;
    if (!replayable) return res;

    await discard(res);
    cached = null;
    guardUntil = 0;
    const fresh = await getToken({ force: true, renew: true });
    const retry = await send(fresh.access_token);
    if (retry.status === 401) throw new ShopifyAuthError();
    return retry;
  }

  async function graphql(query, variables) {
    const version = apiVersion;
    if (!version) throw new TypeError('graphql: "apiVersion" (or SHOPIFY_API_VERSION) must be set');
    const res = await request(`/admin/api/${version}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
      const err = new Error(`Shopify GraphQL request failed with status ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  return { graphql, request, getToken };
}

// Ready-made client for the common case of one store and one app. It is built from the
// SHOPIFY_* environment variables the first time one of these is used (not when the package
// is loaded), so importing the package never fails when the variables are missing.
let defaultClient = null;
function getDefaultClient() {
  if (!defaultClient) defaultClient = createClient();
  return defaultClient;
}
async function graphql(...args) {
  return getDefaultClient().graphql(...args);
}
async function request(...args) {
  return getDefaultClient().request(...args);
}
async function getToken(...args) {
  return getDefaultClient().getToken(...args);
}
// For tests only.
function _resetDefaultClient() {
  defaultClient = null;
}

module.exports = {
  createClient,
  graphql,
  request,
  getToken,
  ReconnectRequiredError,
  TokenApiError,
  ShopifyAuthError,
  _resetDefaultClient,
};
