/**
 * @sarfarajey/gcp-edge-auth
 *
 * Google Cloud service account authentication for edge runtimes.
 * Zero dependencies — uses Web Crypto only, so it runs in:
 *   - Cloudflare Workers
 *   - Vercel Edge Functions
 *   - Deno / Bun
 *   - Node.js 18+
 *
 * Exports:
 *   - getServiceAccountToken()  RS256-signed JWT → OAuth2 access token (cached)
 *   - getCloudRunIdToken()      Service-to-service ID token for a Cloud Run audience
 *   - clearTokenCache()         Drop cached access tokens
 *
 * Companion module:
 *   - import from '@sarfarajey/gcp-edge-auth/firestore' for Firestore REST helpers
 */

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const DEFAULT_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const DEFAULT_TTL_SEC = 3600;
const SKEW_MS = 5 * 60 * 1000;

const _defaultCache = new Map();

// ── Internal helpers ──────────────────────────────────────────────────────────

function b64url(input) {
    const json = typeof input === 'string' ? input : JSON.stringify(input);
    return btoa(json).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function b64urlBytes(bytes) {
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function pemToPkcs8Bytes(pem) {
    const cleaned = pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
    return Uint8Array.from(atob(cleaned), (c) => c.charCodeAt(0));
}

function parseServiceAccount(input) {
    if (input && typeof input === 'object') return input;
    if (typeof input === 'string') return JSON.parse(input);
    throw new Error('serviceAccount must be a JSON string or parsed object');
}

async function signRs256Jwt(serviceAccount, claims) {
    const header = { alg: 'RS256', typ: 'JWT' };
    const signingInput = `${b64url(header)}.${b64url(claims)}`;
    const cryptoKey = await crypto.subtle.importKey(
        'pkcs8',
        pemToPkcs8Bytes(serviceAccount.private_key),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    const sigBuffer = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        cryptoKey,
        new TextEncoder().encode(signingInput),
    );
    return `${signingInput}.${b64urlBytes(new Uint8Array(sigBuffer))}`;
}

async function exchangeJwt(jwt) {
    const res = await fetch(TOKEN_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: jwt,
        }),
    });
    if (!res.ok) return null;
    return await res.json();
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} TokenCache
 * @property {(key: string) => { token: string, expiresAt: number } | undefined} get
 * @property {(key: string, value: { token: string, expiresAt: number }) => void} set
 * @property {(key: string) => void} [delete]
 * @property {() => void} [clear]
 */

/**
 * Exchange a service account for an OAuth2 access token.
 *
 * Tokens are cached by `${client_email}:${scope}` and reused when they have
 * more than 5 minutes of life remaining. Pass `cache: false` to opt out, or
 * supply your own Map-like store (KV, Redis adapter, etc.) for cross-request
 * caching in cold-start environments.
 *
 * Returns `null` on parse / signing / network failure (no throws) so the
 * caller can decide how to handle the auth failure.
 *
 * @param {string | object} serviceAccount  Service account JSON string or parsed object
 *   (must have `client_email` and `private_key`).
 * @param {Object} [options]
 * @param {string} [options.scope]   OAuth scope. Default: 'cloud-platform'.
 * @param {TokenCache | false} [options.cache]  Token cache. `false` to disable.
 * @returns {Promise<string | null>} Access token, or null on failure.
 */
export async function getServiceAccountToken(serviceAccount, options = {}) {
    try {
        const { scope = DEFAULT_SCOPE, cache = _defaultCache } = options;
        const sa = parseServiceAccount(serviceAccount);
        const cacheKey = `${sa.client_email}:${scope}`;
        const nowMs = Date.now();

        if (cache) {
            const cached = cache.get(cacheKey);
            if (cached && cached.expiresAt - nowMs > SKEW_MS) return cached.token;
        }

        const now = Math.floor(nowMs / 1000);
        const jwt = await signRs256Jwt(sa, {
            iss: sa.client_email,
            sub: sa.client_email,
            aud: TOKEN_ENDPOINT,
            iat: now,
            exp: now + DEFAULT_TTL_SEC,
            scope,
        });

        const data = await exchangeJwt(jwt);
        const accessToken = data?.access_token ?? null;
        if (accessToken && cache) {
            const ttlMs = (data.expires_in ?? DEFAULT_TTL_SEC) * 1000;
            cache.set(cacheKey, { token: accessToken, expiresAt: nowMs + ttlMs });
        }
        return accessToken;
    } catch {
        return null;
    }
}

/**
 * Mint a Google-signed ID token for a Cloud Run service-to-service call.
 *
 * Use this when the target Cloud Run service requires `Authorization: Bearer
 * <id-token>` (the default for private services). The audience must be the
 * full Cloud Run service URL.
 *
 * Not cached — different audiences yield different tokens, and the use case
 * is usually a single outbound call per request.
 *
 * @param {string | object} serviceAccount
 * @param {string} targetAudience  Cloud Run service URL.
 * @returns {Promise<string | null>} ID token, or null on failure.
 */
export async function getCloudRunIdToken(serviceAccount, targetAudience) {
    try {
        const sa = parseServiceAccount(serviceAccount);
        const now = Math.floor(Date.now() / 1000);
        const jwt = await signRs256Jwt(sa, {
            iss: sa.client_email,
            sub: sa.client_email,
            aud: TOKEN_ENDPOINT,
            iat: now,
            exp: now + DEFAULT_TTL_SEC,
            target_audience: targetAudience,
        });
        const data = await exchangeJwt(jwt);
        return data?.id_token ?? null;
    } catch {
        return null;
    }
}

/**
 * Clear the default token cache, or a custom cache passed in.
 *
 * @param {TokenCache} [cache]  Defaults to the module-level cache.
 */
export function clearTokenCache(cache = _defaultCache) {
    if (cache && typeof cache.clear === 'function') cache.clear();
}
