# shopify-token-client

**For internal use only.** This library is part of the DevX Shopify token system. Shopify admin tokens now expire after about an hour. This client gets a fresh token from our Token API using your project key, and sends Shopify calls through our fixed-IP proxy, so apps with an IP allowlist keep working. Create your project key on the DevX token website, then follow "Use" below.

Shopify access tokens expire after about an hour. This library asks our Token API for the current token, keeps it in memory, and calls Shopify for you. You never refresh tokens or edit `.env` when a token changes.

Shopify calls go through our fixed-IP proxy, so apps with an IP allowlist keep working.

## Install

```
npm install git+ssh://git@github.com/devx-shopify/shopify-token-client.git#v0.1.0
```

This repository is private. You need access to it (an SSH key on your GitHub account is enough on a laptop; automated builds need a deploy key or token). To upgrade, change the tag at the end to a newer release.

Needs Node 18 or newer.

## Use

The quickest way: put the six values from the website in your `.env` (see "Environment variables" below), then call the ready-made functions. There is no setup code and no helper file:

```js
const { graphql } = require('shopify-token-client');

const data = await graphql('{ shop { name } }');
```

REST and other Admin API calls:

```js
const { request } = require('shopify-token-client');

const res = await request('/admin/api/2026-10/products.json');
```

`graphql`, `request` and `getToken` build one shared client from the `SHOPIFY_*` variables the first time you use them. That fits a project with one store and one app. For several stores or apps, create a client for each. Anything you pass explicitly wins over the environment:

```js
const { createClient } = require('shopify-token-client');

const shopify = createClient({
  shop: 'acme.myshopify.com',
  app: process.env.SHOPIFY_APP_CLIENT_ID,
  projectKey: process.env.SHOPIFY_PROJECT_KEY,
  tokenApiUrl: process.env.SHOPIFY_TOKEN_API_URL,
  proxyUrl: process.env.SHOPIFY_PROXY_URL,
  apiVersion: '2026-10',
});

const data = await shopify.graphql('{ shop { name } }');

// Any other Admin API call (REST etc.). Paths starting with "/" mean https://{shop}{path}.
const res = await shopify.request('/admin/api/2026-10/products.json');
```

## Environment variables

`createClient()` reads these when an option is not passed:

| Variable | Option | Notes |
| --- | --- | --- |
| `SHOPIFY_STORE` | `shop` | Store hostname |
| `SHOPIFY_APP_ID` | `app` | App client id |
| `SHOPIFY_PROJECT_KEY` | `projectKey` | Secret, server side only |
| `SHOPIFY_TOKEN_API_URL` | `tokenApiUrl` | Token API URL |
| `SHOPIFY_PROXY_URL` | `proxyUrl` | Optional. Pass `proxyUrl: null` to turn the proxy off even when this is set |
| `SHOPIFY_API_VERSION` | `apiVersion` | Optional. Needed for `graphql()` |

## Config values

| Option | Required | What it is |
| --- | --- | --- |
| `shop` | yes | Store hostname, ends in `.myshopify.com` |
| `app` | yes | Shopify app client id |
| `projectKey` | yes | Your project key (`lk_...`). Keep it secret; load it from the environment |
| `tokenApiUrl` | yes | Token API URL |
| `proxyUrl` | no | Fixed-IP proxy URL. When set, `*.myshopify.com` calls go through it |
| `apiVersion` | no | Default API version for `graphql()` |

## Methods

- `graphql(query, variables)`: returns the parsed JSON body; throws an error with `.status` on non-2xx.
- `request(pathOrUrl, init)`: returns a fetch `Response`.
- `getToken({ force })`: returns `{ access_token, expires_at }`.

## Behaviour

- The token is fetched on first use and refetched when under 25 minutes remain.
- If Shopify answers 401, the token is refetched and the call is retried once (only for bodies that can be replayed: string, Buffer, URLSearchParams, or none). A second 401 throws `ShopifyAuthError`.
- Calls to other hosts (for example signed bulk-operation or upload URLs) go direct and never get the token.
- Nothing is written to disk or logs. Errors never contain the key or a token.

## Errors

- `ReconnectRequiredError`: the app owner must click Reconnect on the website.
- `TokenApiError`: other Token API failures; has `.status` and `.code`.
- `ShopifyAuthError`: Shopify rejected a freshly fetched token.

## Tests

```
npm install
npm test
```
