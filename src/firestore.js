/**
 * @sarfarajey/gcp-edge-auth/firestore
 *
 * Firestore REST API helpers — works in edge runtimes where the official
 * `@google-cloud/firestore` SDK does not. Pair with `getServiceAccountToken`
 * from the main entrypoint to authenticate.
 *
 * Functions return `null` / `false` / `[]` on failure rather than throwing,
 * matching the resilience pattern used by the auth module.
 */

const FIRESTORE_HOST = 'https://firestore.googleapis.com/v1';

/**
 * Build the document collection root URL for a Firestore database.
 *
 * @param {string} projectId
 * @param {string} [databaseId='(default)']
 * @returns {string}
 */
export function firestoreBase(projectId, databaseId = '(default)') {
    return `${FIRESTORE_HOST}/projects/${projectId}/databases/${databaseId}/documents`;
}

/**
 * Read a single document.
 *
 * @param {string} docUrl   Full document URL (e.g. `${base}/users/abc`).
 * @param {string} accessToken
 * @returns {Promise<object | null>} Raw Firestore document JSON, or null if not found / error.
 */
export async function fsGet(docUrl, accessToken) {
    try {
        const res = await fetch(docUrl, {
            headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    }
}

/**
 * Upsert a document by writing all provided fields (no field mask).
 *
 * Firestore semantics: PATCH without a mask creates the document if it does
 * not exist, otherwise replaces it.
 *
 * @param {string} docUrl
 * @param {Record<string, unknown>} fields  Firestore typed fields, e.g. `{ name: { stringValue: 'x' } }`.
 * @param {string} accessToken
 * @returns {Promise<boolean>} true on 2xx.
 */
export async function fsCreate(docUrl, fields, accessToken) {
    const res = await fetch(docUrl, {
        method: 'PATCH',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ fields }),
    });
    return res.ok;
}

/**
 * Partial update — only the listed `maskFields` are written.
 *
 * @param {string} docUrl
 * @param {Record<string, unknown>} fields
 * @param {string[]} maskFields  Field paths to update.
 * @param {string} accessToken
 * @returns {Promise<boolean>}
 */
export async function fsPatch(docUrl, fields, maskFields, accessToken) {
    const mask = maskFields
        .map((f) => `updateMask.fieldPaths=${encodeURIComponent(f)}`)
        .join('&');
    const res = await fetch(`${docUrl}?${mask}`, {
        method: 'PATCH',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ fields }),
    });
    return res.ok;
}

/**
 * Convenience wrapper around `fsPatch` — derives the field mask from the
 * keys of `fields` so callers do not have to repeat themselves.
 *
 * @param {string} docUrl
 * @param {Record<string, unknown>} fields
 * @param {string} accessToken
 * @returns {Promise<boolean>}
 */
export async function fsUpdate(docUrl, fields, accessToken) {
    return fsPatch(docUrl, fields, Object.keys(fields), accessToken);
}

/**
 * Run a `runQuery` request against a collection.
 *
 * @param {string} baseUrl  Result of `firestoreBase(...)`. The function
 *   appends `:runQuery` so do not include a trailing path component.
 * @param {object} structuredQuery  Firestore StructuredQuery object.
 * @param {string} accessToken
 * @returns {Promise<Array<{ document: object }>>} Empty array on failure.
 */
export async function fsRunQuery(baseUrl, structuredQuery, accessToken) {
    try {
        const res = await fetch(`${baseUrl}:runQuery`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({ structuredQuery }),
        });
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data) ? data.filter((r) => r.document) : [];
    } catch {
        return [];
    }
}
