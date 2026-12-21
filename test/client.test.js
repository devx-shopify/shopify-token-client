'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createClient,
  ReconnectRequiredError,
  TokenApiError,
  ShopifyAuthError,
  graphql: defaultGraphql,
  request: defaultRequest,
  getToken: defaultGetToken,
  _resetDefaultClient,
} = require('../src/index.js');

const KEY = 'lk_SECRETKEY123';
const TOKEN_API = 'https://api.example.com/Prod/v1/token';
const T0 = 1_800_000_000; // seconds

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// Fake world: token API + Shopify. `tokens` is a queue of token API responses.
function setup(opts = {}) {
  const calls = [];
  let nowMs = T0 * 1000;
  const tokenResponses = opts.tokenResponses || [];
  let tokenCount = 0;
  const shopifyResponses = opts.shopifyResponses || [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith(TOKEN_API)) {
      if (opts.tokenDelay) await opts.tokenDelay();
      const next = tokenResponses.length ? tokenResponses.shift() : null;
      if (next) return typeof next === 'function' ? next() : next;
      tokenCount += 1;
      return json(200, { access_token: `shpat_tok${tokenCount}`, expires_at: T0 + 3600, token_type: 'expiring' });
    }
    const r = shopifyResponses.length ? shopifyResponses.shift() : null;
    return r || json(200, { data: { ok: true } });
  };
  const agents = [];
  const client = createClient({
    shop: 'acme.myshopify.com',
    app: 'client123',
    projectKey: KEY,
    tokenApiUrl: TOKEN_API,
    proxyUrl: opts.noProxy ? undefined : 'https://proxy.example.com',
    apiVersion: '2026-10',
    fetchImpl,
    now: () => nowMs,
    proxyAgentFactory: (u, k) => {
      const a = { proxy: u, key: k };
      agents.push(a);
      return a;
    },
  });
  return {
    client,
    calls,
    agents,
    advance: (s) => {
      nowMs += s * 1000;
    },
    tokenCalls: () => calls.filter((c) => c.url.startsWith(TOKEN_API)),
    shopifyCalls: () => calls.filter((c) => !c.url.startsWith(TOKEN_API)),
  };
}

test('initial fetch sends shop, app and key header, direct (no dispatcher)', async () => {
  const w = setup();
  const t = await w.client.getToken();
  assert.equal(t.access_token, 'shpat_tok1');
  assert.equal(t.expires_at, T0 + 3600);
  const [c] = w.tokenCalls();
  const u = new URL(c.url);
  assert.equal(u.searchParams.get('shop'), 'acme.myshopify.com');
  assert.equal(u.searchParams.get('app'), 'client123');
  assert.equal(c.init.headers['X-Project-Key'], KEY);
  assert.equal(c.init.dispatcher, undefined);
  assert.equal(w.agents.length, 0);
});

test('cache is reused while plenty of time remains', async () => {
  const w = setup();
  await w.client.getToken();
  w.advance(2900); // 700s left, > 600
  await w.client.getToken();
  assert.equal(w.tokenCalls().length, 1);
});

test('refetch when inside the 10-minute window', async () => {
  const w = setup();
  await w.client.getToken();
  w.advance(3100); // 500s left
  const t = await w.client.getToken();
  assert.equal(w.tokenCalls().length, 2);
  assert.equal(t.access_token, 'shpat_tok2');
});

test('null expires_at never refetches for time', async () => {
  const w = setup({
    tokenResponses: [json(200, { access_token: 'shpat_forever', expires_at: null, token_type: 'non_expiring' })],
  });
  await w.client.getToken();
  w.advance(10_000_000);
  const t = await w.client.getToken();
  assert.equal(t.access_token, 'shpat_forever');
  assert.equal(t.expires_at, null);
  assert.equal(w.tokenCalls().length, 1);
});

test('anti-hammer: token already in window is not refetched for 30s unless forced', async () => {
  const w = setup({
    tokenResponses: [json(200, { access_token: 'shpat_short', expires_at: T0 + 300, token_type: 'expiring' })],
  });
  await w.client.getToken();
  w.advance(10);
  await w.client.getToken();
  assert.equal(w.tokenCalls().length, 1, 'within 30s: no refetch');
  await w.client.getToken({ force: true });
  assert.equal(w.tokenCalls().length, 2, 'force bypasses the guard');
  // After the forced fetch returned a fresh (3600s) token, no more fetches.
  await w.client.getToken();
  assert.equal(w.tokenCalls().length, 2);
});

test('anti-hammer: refetches again after 30s', async () => {
  const w = setup({
    tokenResponses: [json(200, { access_token: 'shpat_short', expires_at: T0 + 300, token_type: 'expiring' })],
  });
  await w.client.getToken();
  w.advance(31);
  await w.client.getToken();
  assert.equal(w.tokenCalls().length, 2);
});

test('single-flight: concurrent callers share one fetch', async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const w = setup({ tokenDelay: () => gate });
  const ps = [w.client.getToken(), w.client.getToken(), w.client.getToken()];
  release();
  const results = await Promise.all(ps);
  assert.equal(w.tokenCalls().length, 1);
  assert.ok(results.every((r) => r.access_token === 'shpat_tok1'));
});

test('401 then retry succeeds with a fresh token', async () => {
  const w = setup({ shopifyResponses: [json(401, { errors: 'nope' }), json(200, { data: { shop: 1 } })] });
  const res = await w.client.request('/admin/api/2026-10/shop.json');
  assert.equal(res.status, 200);
  assert.equal(w.tokenCalls().length, 2);
  const s = w.shopifyCalls();
  assert.equal(s.length, 2);
  assert.equal(s[0].init.headers['x-shopify-access-token'], 'shpat_tok1');
  assert.equal(s[1].init.headers['x-shopify-access-token'], 'shpat_tok2');
});

test('401 twice throws ShopifyAuthError', async () => {
  const w = setup({ shopifyResponses: [json(401, {}), json(401, {})] });
  await assert.rejects(() => w.client.request('/x'), ShopifyAuthError);
  assert.equal(w.shopifyCalls().length, 2);
});

test('other statuses are not retried', async () => {
  const w = setup({ shopifyResponses: [json(500, {})] });
  const res = await w.client.request('/x');
  assert.equal(res.status, 500);
  assert.equal(w.shopifyCalls().length, 1);
  assert.equal(w.tokenCalls().length, 1);
});

test('non-replayable body is not retried on 401', async () => {
  const w = setup({ shopifyResponses: [json(401, {})] });
  const body = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array([1]));
      c.close();
    },
  });
  const res = await w.client.request('/x', { method: 'POST', body, duplex: 'half' });
  assert.equal(res.status, 401);
  assert.equal(w.shopifyCalls().length, 1);
  assert.equal(w.tokenCalls().length, 1);
});

test('replayable bodies (string, Buffer, URLSearchParams) are retried', async () => {
  for (const body of ['abc', Buffer.from('abc'), new URLSearchParams({ a: '1' })]) {
    const w = setup({ shopifyResponses: [json(401, {}), json(200, {})] });
    const res = await w.client.request('/x', { method: 'POST', body });
    assert.equal(res.status, 200);
    assert.equal(w.shopifyCalls().length, 2);
  }
});

test('409 maps to ReconnectRequiredError with the Token API message', async () => {
  const msg = 'Shopify rejected the client ID or secret. Check both values. Use Update secret if the client changed it, or Remove if the app was deleted.';
  const w = setup({ tokenResponses: [json(409, { error: 'reauth_required', message: msg })] });
  await assert.rejects(
    () => w.client.getToken(),
    (e) => e instanceof ReconnectRequiredError && e.message === msg && e.status === 409
  );
});

test('409 without a message falls back to the Reconnect text', async () => {
  const w = setup({ tokenResponses: [json(409, { error: 'reauth_required' })] });
  await assert.rejects(
    () => w.client.getToken(),
    (e) => e instanceof ReconnectRequiredError && /Reconnect/.test(e.message)
  );
});

test('the retry after a 401 asks the Token API to renew (force=1); normal fetches do not', async () => {
  const w = setup({ shopifyResponses: [json(401, {}), json(200, {})] });
  await w.client.request('/x');
  const [first, second] = w.tokenCalls().map((c) => new URL(c.url));
  assert.equal(first.searchParams.get('force'), null);
  assert.equal(second.searchParams.get('force'), '1');
});

test('403 after new scopes: refetches once and retries when the token changed', async () => {
  const w = setup({ shopifyResponses: [json(403, { errors: 'access denied' }), json(200, { data: { orders: [] } })] });
  const res = await w.client.request('/admin/api/2026-10/orders.json');
  assert.equal(res.status, 200);
  const s = w.shopifyCalls();
  assert.equal(s.length, 2);
  assert.equal(s[0].init.headers['x-shopify-access-token'], 'shpat_tok1');
  assert.equal(s[1].init.headers['x-shopify-access-token'], 'shpat_tok2');
  assert.equal(new URL(w.tokenCalls()[1].url).searchParams.get('force'), null, 'a 403 does not force a renewal');
});

test('403 with the same token comes back unchanged, and is not refetched again for 30s', async () => {
  const same = () => json(200, { access_token: 'shpat_same', expires_at: T0 + 3600, token_type: 'expiring' });
  const w = setup({
    tokenResponses: [same, same, same],
    shopifyResponses: [json(403, { errors: 'a' }), json(403, { errors: 'b' }), json(403, { errors: 'c' })],
  });
  const r1 = await w.client.request('/x');
  assert.equal(r1.status, 403);
  assert.deepEqual(await r1.json(), { errors: 'a' });
  assert.equal(w.tokenCalls().length, 2);
  await w.client.request('/x');
  assert.equal(w.tokenCalls().length, 2, 'guarded for 30s');
  w.advance(31);
  await w.client.request('/x');
  assert.equal(w.tokenCalls().length, 3);
  assert.equal(w.shopifyCalls().length, 3, 'never retried with the same token');
});

test('403 with a non-replayable body is not retried', async () => {
  const w = setup({ shopifyResponses: [json(403, {})] });
  const body = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array([1]));
      c.close();
    },
  });
  const res = await w.client.request('/x', { method: 'POST', body, duplex: 'half' });
  assert.equal(res.status, 403);
  assert.equal(w.tokenCalls().length, 1);
});

test('other Token API errors map to TokenApiError with status and code', async () => {
  for (const [status, code] of [
    [401, 'invalid_app_key'],
    [403, 'forbidden'],
    [404, 'Token not found'],
    [429, undefined],
    [502, 'refresh_failed'],
  ]) {
    const w = setup({ tokenResponses: [json(status, code ? { error: code } : {})] });
    await assert.rejects(
      () => w.client.getToken(),
      (e) => e instanceof TokenApiError && e.status === status && e.code === code
    );
  }
});

test('a failed fetch does not poison later calls', async () => {
  const w = setup({ tokenResponses: [json(502, { error: 'refresh_failed' })] });
  await assert.rejects(() => w.client.getToken(), TokenApiError);
  const t = await w.client.getToken();
  assert.equal(t.access_token, 'shpat_tok1');
});

test('*.myshopify.com goes through the proxy agent and carries the token header', async () => {
  const w = setup();
  await w.client.request('/admin/api/2026-10/shop.json');
  await w.client.request('https://other-shop.myshopify.com/admin/api/2026-10/shop.json');
  assert.equal(w.agents.length, 1, 'agent created once and reused');
  assert.deepEqual(w.agents[0], { proxy: 'https://proxy.example.com', key: KEY });
  for (const c of w.shopifyCalls()) {
    assert.equal(c.init.dispatcher, w.agents[0]);
    assert.equal(c.init.headers['x-shopify-access-token'], 'shpat_tok1');
  }
  assert.equal(w.shopifyCalls()[0].url, 'https://acme.myshopify.com/admin/api/2026-10/shop.json');
});

test('other hosts go direct without the token header or dispatcher', async () => {
  const w = setup();
  await w.client.request('https://storage.googleapis.com/bulk/result.jsonl?sig=abc', {
    method: 'PUT',
    headers: { 'x-shopify-access-token': 'user-supplied' },
    dispatcher: { rogue: true },
  });
  const [c] = w.shopifyCalls();
  assert.equal(c.init.dispatcher, undefined);
  assert.ok(!JSON.stringify(c.init.headers).includes('shpat_'), 'our token not attached');
  assert.equal(w.tokenCalls().length, 0, 'no token fetched for non-Shopify hosts');
  assert.equal(w.agents.length, 0);
});

test('other hosts: our token is never attached', async () => {
  const w = setup();
  await w.client.request('https://cdn.example.com/file');
  const [c] = w.shopifyCalls();
  assert.equal(c.init.headers['x-shopify-access-token'], undefined);
});

test('no proxyUrl means no agent', async () => {
  const w = setup({ noProxy: true });
  await w.client.request('/x');
  const [c] = w.shopifyCalls();
  assert.equal(c.init.dispatcher, undefined);
  assert.equal(w.agents.length, 0);
  assert.equal(c.init.headers['x-shopify-access-token'], 'shpat_tok1');
});

test('graphql posts JSON to the versioned endpoint and returns parsed body', async () => {
  const w = setup({ shopifyResponses: [json(200, { data: { shop: { name: 'Acme' } } })] });
  const out = await w.client.graphql('query($a:Int){x}', { a: 1 });
  assert.deepEqual(out, { data: { shop: { name: 'Acme' } } });
  const [c] = w.shopifyCalls();
  assert.equal(c.url, 'https://acme.myshopify.com/admin/api/2026-10/graphql.json');
  assert.equal(c.init.method, 'POST');
  assert.equal(c.init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(c.init.body), { query: 'query($a:Int){x}', variables: { a: 1 } });
});

test('graphql throws with status on non-2xx', async () => {
  const w = setup({ shopifyResponses: [json(500, {})] });
  await assert.rejects(
    () => w.client.graphql('{x}'),
    (e) => e.status === 500
  );
});

test('errors never contain the key or a token', async () => {
  const errors = [];
  const grab = async (fn) => {
    try {
      await fn();
    } catch (e) {
      errors.push(e);
    }
  };
  let w = setup({ tokenResponses: [json(409, { error: 'reauth_required' })] });
  await grab(() => w.client.getToken());
  w = setup({ tokenResponses: [json(403, { error: 'forbidden' })] });
  await grab(() => w.client.getToken());
  w = setup({ tokenResponses: [() => Promise.reject(new Error(`boom ${KEY}`))] });
  await grab(() => w.client.getToken());
  w = setup({ shopifyResponses: [json(401, {}), json(401, {})] });
  await grab(() => w.client.request('/x'));
  w = setup({ shopifyResponses: [json(500, {})] });
  await grab(() => w.client.graphql('{x}'));
  assert.equal(errors.length, 5);
  for (const e of errors) {
    const text = `${e.message}\n${e.stack}\n${JSON.stringify(e)}`;
    assert.ok(!text.includes(KEY), 'no key in error');
    assert.ok(!/shpat_tok/.test(text), 'no token in error');
  }
});

test('constructor validation', () => {
  const ok = { shop: 'a.myshopify.com', app: 'id', projectKey: KEY, tokenApiUrl: TOKEN_API };
  assert.doesNotThrow(() => createClient(ok));
  const bad = [
    undefined,
    {},
    { ...ok, shop: undefined },
    { ...ok, shop: 'example.com' },
    { ...ok, shop: 'a.myshopify.com.evil.com' },
    { ...ok, app: '' },
    { ...ok, app: undefined },
    { ...ok, projectKey: '' },
    { ...ok, projectKey: undefined },
    { ...ok, tokenApiUrl: undefined },
    { ...ok, tokenApiUrl: 'not a url' },
    { ...ok, proxyUrl: 'nope' },
    { ...ok, fetchImpl: 'x' },
  ];
  for (const o of bad) assert.throws(() => createClient(o), TypeError, JSON.stringify(o));
});

// ---- zero-config: values fall back to the SHOPIFY_* environment variables ----

const ENV = {
  SHOPIFY_STORE: 'acme.myshopify.com',
  SHOPIFY_APP_ID: 'client123',
  SHOPIFY_PROJECT_KEY: KEY,
  SHOPIFY_TOKEN_API_URL: TOKEN_API,
  SHOPIFY_PROXY_URL: 'https://proxy.example.com',
  SHOPIFY_API_VERSION: '2026-10',
};

function envClient(env, extra = {}) {
  const calls = [];
  const client = createClient({
    env,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith(TOKEN_API)) {
        return json(200, { access_token: 'shpat_env', expires_at: T0 + 3600, token_type: 'expiring' });
      }
      return json(200, { data: { ok: true } });
    },
    now: () => T0 * 1000,
    proxyAgentFactory: (u, k) => ({ proxy: u, key: k }),
    ...extra,
  });
  return { client, calls };
}

test('createClient() with no options reads everything from the environment', async () => {
  const { client, calls } = envClient(ENV);
  await client.graphql('{ shop { name } }');
  const tokenCall = calls[0];
  assert.ok(tokenCall.url.includes('shop=acme.myshopify.com'));
  assert.ok(tokenCall.url.includes('app=client123'));
  assert.equal(tokenCall.init.headers['X-Project-Key'], KEY);
  const shopifyCall = calls[1];
  assert.equal(shopifyCall.url, 'https://acme.myshopify.com/admin/api/2026-10/graphql.json');
  assert.deepEqual(shopifyCall.init.dispatcher, { proxy: 'https://proxy.example.com', key: KEY });
});

test('explicit options win over the environment', async () => {
  const { client, calls } = envClient(ENV, { shop: 'other.myshopify.com', apiVersion: '2026-01' });
  await client.graphql('{ shop { name } }');
  assert.ok(calls[0].url.includes('shop=other.myshopify.com'));
  assert.equal(calls[1].url, 'https://other.myshopify.com/admin/api/2026-01/graphql.json');
});

test('proxyUrl: null turns the proxy off even when SHOPIFY_PROXY_URL is set', async () => {
  const { client, calls } = envClient(ENV, { proxyUrl: null });
  await client.graphql('{ shop { name } }');
  assert.equal(calls[1].init.dispatcher, undefined);
});

test('missing environment values name the variable to set', () => {
  const { SHOPIFY_PROJECT_KEY, ...rest } = ENV;
  assert.throws(() => createClient({ env: rest }), /SHOPIFY_PROJECT_KEY/);
  const { SHOPIFY_STORE, ...noStore } = ENV;
  assert.throws(() => createClient({ env: noStore }), /SHOPIFY_STORE/);
  assert.throws(() => createClient({ env: {} }), TypeError);
});

test('blank environment values count as missing', () => {
  assert.throws(() => createClient({ env: { ...ENV, SHOPIFY_PROJECT_KEY: '   ' } }), /SHOPIFY_PROJECT_KEY/);
});

// ---- ready-made client: graphql / request / getToken exported straight from the package ----

function withEnv(vars, fn) {
  const names = Object.keys(ENV);
  const saved = {};
  for (const n of names) {
    saved[n] = process.env[n];
    delete process.env[n];
  }
  Object.assign(process.env, vars);
  _resetDefaultClient();
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const n of names) {
        if (saved[n] === undefined) delete process.env[n];
        else process.env[n] = saved[n];
      }
      _resetDefaultClient();
    });
}

test('ready-made functions are exported, and loading the package needs no environment', () => {
  assert.equal(typeof defaultGraphql, 'function');
  assert.equal(typeof defaultRequest, 'function');
  assert.equal(typeof defaultGetToken, 'function');
});

test('ready-made graphql rejects with the missing variable named when .env is not set', async () => {
  await withEnv({}, async () => {
    await assert.rejects(() => defaultGraphql('{ shop { name } }'), (e) => e instanceof TypeError && /SHOPIFY_STORE/.test(e.message));
    await assert.rejects(() => defaultGetToken(), /SHOPIFY_STORE/);
    await assert.rejects(() => defaultRequest('/admin/api/2026-10/shop.json'), /SHOPIFY_STORE/);
  });
});

test('ready-made client is built from the environment on first use', async () => {
  // Port 9 refuses connections: the failure proves the client was built from SHOPIFY_TOKEN_API_URL.
  await withEnv({ ...ENV, SHOPIFY_TOKEN_API_URL: 'http://127.0.0.1:9/v1/token' }, async () => {
    await assert.rejects(() => defaultGetToken(), (e) => e instanceof TokenApiError && e.code === 'network_error');
    await assert.rejects(() => defaultGraphql('{ shop { name } }'), (e) => e instanceof TokenApiError);
  });
});
