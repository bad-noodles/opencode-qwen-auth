import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join }    from "node:path";

// ─── Sidecar ─────────────────────────────────────────────────────────────────

const SIDECAR_PATH = join(homedir(), ".local", "share", "opencode", "qwen-refresh.json");

export const fileSidecar = {
  read() {
    try {
      const { refresh_token } = JSON.parse(readFileSync(SIDECAR_PATH, "utf8"));
      return typeof refresh_token === "string" ? refresh_token : null;
    } catch { return null; }
  },
  write(refreshToken) {
    try {
      mkdirSync(join(homedir(), ".local", "share", "opencode"), { recursive: true });
      writeFileSync(
        SIDECAR_PATH,
        JSON.stringify({ refresh_token: refreshToken, updated_at: new Date().toISOString() }),
        "utf8",
      );
    } catch { /* non-fatal */ }
  },
};

// ─── Error classification ─────────────────────────────────────────────────────

/**
 * Classify an HTTP error from the token endpoint.
 *
 * "PERMANENT" — the refresh token itself is invalid/expired; retrying with
 *               the same token will never succeed.
 * "TRANSIENT" — a server-side or network hiccup; worth retrying.
 */
export function classifyRefreshError(status, body) {
  if (status === 400 || status === 401) return "PERMANENT";
  return "TRANSIENT";
}

// ─── Default sleep (injectable for testing) ──────────────────────────────────

const defaultSleep = (ms) => new Promise(r => setTimeout(r, ms));

// ─── createTokenManager ───────────────────────────────────────────────────────

/**
 * Create a token manager instance.
 *
 * Options (all optional — defaults are production values):
 *   doRefresh  — async (refreshToken: string) => Response-like
 *                Defaults to the real fetch against Qwen's token endpoint.
 *   sidecar    — { read(): string|null, write(token): void }
 *                Defaults to the real file-based sidecar.
 *   sleep      — async (ms: number) => void   (injectable for tests)
 *   baseDelay  — base backoff delay in ms      (default 1 000)
 *   maxRetries — max transient retry attempts  (default 3)
 */
export function createTokenManager({
  doRefresh  = defaultDoRefresh,
  sidecar    = fileSidecar,
  sleep      = defaultSleep,
  baseDelay  = 1_000,
  maxRetries = 3,
} = {}) {
  let memoryCache    = null;    // { access, refresh, expires, accountId }
  let latestRefresh  = null;    // newest refresh token seen in this process
  let inflightPromise = null;   // dedup concurrent refresh calls

  // ── helpers ────────────────────────────────────────────────────────────────

  function isValid(creds) {
    return creds && Date.now() < creds.expires - 60_000;
  }

  /** Jittered exponential backoff: base * 2^attempt ± 25%, min = baseDelay. */
  function backoffMs(attempt) {
    const base   = baseDelay * Math.pow(2, attempt);
    const jitter = base * 0.25 * (2 * Math.random() - 1); // ±25%
    return Math.round(base + jitter);
  }

  async function tryRefresh(refreshToken) {
    const res = await doRefresh(refreshToken, {
      method:  "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body:    new URLSearchParams({
        grant_type:    "refresh_token",
        client_id:     CLIENT_ID,
        refresh_token: refreshToken,
      }).toString(),
    });
    if (res.ok) return res.json();

    const bodyText = await res.text();
    let bodyJson = {};
    try { bodyJson = JSON.parse(bodyText); } catch {}

    const kind = classifyRefreshError(res.status, bodyJson);

    if (kind === "PERMANENT") {
      const err = new Error(
        "Refresh token expired or invalid. Please re-authenticate with Qwen " +
        "(run the auth flow again via your editor's auth command)."
      );
      err.code = "REFRESH_TOKEN_INVALID";
      throw err;
    }

    // TRANSIENT
    const err = new Error(`Token refresh failed: ${res.status} ${bodyText}`);
    err.code = "REFRESH_TRANSIENT";
    throw err;
  }

  // ── core refresh with retry + backoff ─────────────────────────────────────

  async function refresh(auth) {
    // Always re-read the sidecar so we pick up tokens written by sibling processes.
    const sidecarToken = sidecar.read();
    const refreshToken = sidecarToken ?? latestRefresh ?? auth.refresh;

    if (!refreshToken) throw new Error("No refresh token available.");

    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) await sleep(backoffMs(attempt - 1));

      try {
        const data = await tryRefresh(refreshToken);

        if (data.refresh_token) {
          latestRefresh = data.refresh_token;
          sidecar.write(data.refresh_token);
        }

        const creds = {
          access:    data.access_token,
          refresh:   data.refresh_token ?? refreshToken,
          expires:   Date.now() + data.expires_in * 1_000,
          accountId: auth.accountId,
        };
        memoryCache = creds;
        return creds;

      } catch (err) {
        lastErr = err;

        if (err.code === "REFRESH_TOKEN_INVALID") {
          // Before giving up, check whether a sibling process wrote a fresher
          // token to the sidecar while we were waiting.
          const freshSidecar = sidecar.read();
          if (freshSidecar && freshSidecar !== refreshToken) {
            // One retry with the fresher token — no backoff needed.
            const data = await tryRefresh(freshSidecar);
            if (data.refresh_token) {
              latestRefresh = data.refresh_token;
              sidecar.write(data.refresh_token);
            }
            const creds = {
              access:    data.access_token,
              refresh:   data.refresh_token ?? freshSidecar,
              expires:   Date.now() + data.expires_in * 1_000,
              accountId: auth.accountId,
            };
            memoryCache = creds;
            return creds;
          }
          throw err; // genuinely expired — surface the re-auth message
        }

        // TRANSIENT — loop continues unless we've exhausted retries
      }
    }

    throw lastErr;
  }

  // ── public API ─────────────────────────────────────────────────────────────

  return {
    /** Refresh the token, deduplicating concurrent calls. */
    refresh(auth) {
      if (inflightPromise) return inflightPromise;
      inflightPromise = refresh(auth).finally(() => { inflightPromise = null; });
      // Suppress "unhandled rejection" warnings — callers attach their own .catch().
      inflightPromise.catch(() => {});
      return inflightPromise;
    },

    /** Return cached credentials if valid, otherwise refresh. */
    async getValidCredentials(auth, forceRefresh = false) {
      if (!forceRefresh && isValid(memoryCache)) return memoryCache;
      return this.refresh(auth);
    },

    /** Test helper — seed the memory cache directly. */
    _seedCache(creds) { memoryCache = creds; },
  };
}

// ─── Real doRefresh (used in production) ─────────────────────────────────────

const TOKEN_URL = "https://chat.qwen.ai/api/v1/oauth2/token";
const CLIENT_ID = "f0304373b74a44d2b584a3fb70ca9e56";

function defaultDoRefresh(refreshToken, init) {
  return fetch(TOKEN_URL, init);
}
