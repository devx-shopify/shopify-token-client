// Type definitions for shopify-token-client. Runtime: Node 22.19+ (not edge or Workers).

export interface ClientOptions {
  /** Store hostname, e.g. "my-store.myshopify.com". Default: SHOPIFY_STORE. */
  shop?: string;
  /** Shopify app client id. Default: SHOPIFY_APP_ID. */
  app?: string;
  /** Project key from the website. Keep it server-side. Default: SHOPIFY_PROJECT_KEY. */
  projectKey?: string;
  /** Token API URL. Default: SHOPIFY_TOKEN_API_URL. */
  tokenApiUrl?: string;
  /** Fixed-IP forward proxy URL; Shopify calls go through it when set. Default: SHOPIFY_PROXY_URL. */
  proxyUrl?: string;
  /** Admin API version used by graphql(), e.g. "2026-10". Default: SHOPIFY_API_VERSION. */
  apiVersion?: string;
  /** Where unset options are read from. Default: process.env. */
  env?: Record<string, string | undefined>;
  /** For tests: replaces fetch. */
  fetchImpl?: (url: string, init?: any) => Promise<Response>;
  /** For tests: current time in milliseconds. */
  now?: () => number;
  /** For tests: builds the proxy dispatcher. */
  proxyAgentFactory?: (uri: string, projectKey: string) => unknown;
}

export interface TokenInfo {
  access_token: string;
  /** Unix time in seconds, or null when the Token API did not say. */
  expires_at: number | null;
}

export interface GetTokenOptions {
  /** Skip the in-memory cache. */
  force?: boolean;
  /** Ask the backend to renew the token now. */
  renew?: boolean;
}

export interface GraphQLError {
  message: string;
  locations?: { line: number; column: number }[];
  path?: (string | number)[];
  extensions?: Record<string, unknown>;
}

/** The parsed Admin API GraphQL response, as res.json() returns it. */
export interface GraphQLResponse<TData = any> {
  data?: TData;
  errors?: GraphQLError[];
  extensions?: Record<string, unknown>;
}

export interface ShopifyClient {
  /**
   * POST to the Admin GraphQL endpoint. Resolves with the parsed body; rejects with an
   * Error carrying `.status` on a non-2xx response.
   */
  graphql<TData = any>(
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<GraphQLResponse<TData>>;
  /** Any Admin API call: a path ("/admin/api/...") on the store or a full URL. Returns the fetch Response. */
  request(pathOrUrl: string, init?: RequestInit): Promise<Response>;
  /** The current access token, fetched from the Token API when needed. */
  getToken(options?: GetTokenOptions): Promise<TokenInfo>;
}

/** One client per app. Options not given are read from the SHOPIFY_* environment variables. */
export function createClient(options?: ClientOptions): ShopifyClient;

/** Default client built from the SHOPIFY_* environment variables (one store, one app). */
export function graphql<TData = any>(
  query: string,
  variables?: Record<string, unknown>,
): Promise<GraphQLResponse<TData>>;
export function request(pathOrUrl: string, init?: RequestInit): Promise<Response>;
export function getToken(options?: GetTokenOptions): Promise<TokenInfo>;

/** The app needs attention on the website (409); the message says what to do. */
export class ReconnectRequiredError extends Error {
  constructor(message?: string);
  readonly name: "ReconnectRequiredError";
  status: 409;
  code: "reauth_required";
}

/** Any other Token API failure. */
export class TokenApiError extends Error {
  constructor(message: string, details?: { status?: number; code?: string });
  readonly name: "TokenApiError";
  status: number | undefined;
  code: string | undefined;
}

/** Shopify rejected a freshly fetched token (401). */
export class ShopifyAuthError extends Error {
  constructor(message?: string);
  readonly name: "ShopifyAuthError";
  status: 401;
}

/** For the library's own tests. */
export function _resetDefaultClient(): void;
