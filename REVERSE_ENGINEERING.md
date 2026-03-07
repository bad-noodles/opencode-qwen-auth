# Reverse Engineering Notes

How the Qwen OAuth flow and `portal.qwen.ai` quota gate were discovered.

## Method

The official `qwen` CLI (`/opt/homebrew/bin/qwen`) is a Node.js script bundled with esbuild. Its source was recovered using `strings` on the binary, which exposed readable JavaScript source in the bundle. Network traffic was captured using [mitmproxy](https://mitmproxy.org) by running the CLI through an HTTPS proxy:

```sh
mitmdump -p 8080 -v &
HTTPS_PROXY=http://127.0.0.1:8080 \
NODE_EXTRA_CA_CERTS=~/.mitmproxy/mitmproxy-ca-cert.pem \
  qwen "say hi"
```

---

## OAuth Flow

The CLI implements the [OAuth 2.0 Device Authorization Grant](https://www.rfc-editor.org/rfc/rfc8628) with PKCE (S256).

| Field | Value |
|---|---|
| Client ID | `f0304373b74a44d2b584a3fb70ca9e56` |
| Scope | `openid profile email model.completion` |
| Grant type | `urn:ietf:params:oauth:grant-type:device_code` |
| Device code endpoint | `https://chat.qwen.ai/api/v1/oauth2/device/code` |
| Token endpoint | `https://chat.qwen.ai/api/v1/oauth2/token` |

### Token response fields

The token response includes a non-standard `resource_url` field (e.g. `"portal.qwen.ai"`) that determines which API endpoint to use. This is per-account — it must not be hardcoded.

### Token storage

The CLI stores tokens in `~/.qwen/oauth_creds.json`. This plugin stores them in OpenCode's own auth store (`~/.local/share/opencode/auth.json`), using the `accountId` field to carry `resource_url`.

---

## API Endpoint

The base URL is constructed from `resource_url`:

```
https://{resource_url}/v1
```

For most accounts: `https://portal.qwen.ai/v1`. The CLI's `getCurrentEndpoint()` function confirms this.

Endpoints that do **not** work with OAuth tokens:
- `dashscope.aliyuncs.com/compatible-mode/v1` — returns 401
- `coding-intl.dashscope.aliyuncs.com/v1` — returns 401

---

## Required Headers

The CLI's `DashScopeOpenAICompatibleProvider.buildHeaders()` sends these on every request:

```
X-DashScope-AuthType:     qwen-oauth
X-DashScope-CacheControl: enable
X-DashScope-UserAgent:    QwenCode/{version} ({platform}; {arch})
User-Agent:               QwenCode/{version} ({platform}; {arch})
```

The OpenAI SDK also adds `X-Stainless-*` headers automatically.

---

## The Quota Gate (Key Finding)

Direct API calls with a valid OAuth token returned:

```json
{"error": {"code": "insufficient_quota", "message": "Free allocated quota exceeded."}}
```

HTTP 429 — even though the same token worked fine in the `qwen` CLI.

**Discovery method:** mitmproxy captured the full request the CLI sent. The critical difference was the request body size: the CLI sends ~49 KB (including a full system prompt), while a bare test request was ~86 bytes.

**Root cause:** `portal.qwen.ai` gates quota based on the presence of a **system message** in the request. Requests without a system message are classified as free-tier and rejected. Requests with any system message are treated as Qwen Code client traffic and granted full quota.

Verified by bisection:
- No system message → 429
- `{"role":"system","content":"You are a helpful assistant."}` → 200 OK
- `{"role":"system","content":"You are Qwen Code..."}` → 200 OK
- `cache_control` on the system message → not required

This plugin injects the opening paragraph of the Qwen Code system prompt (extracted from the CLI binary) when the request has no system message.

---

## Model IDs

The CLI internally uses `"coder-model"` as the model name. The `portal.qwen.ai` backend maps this to `qwen3.5-plus` (visible in SSE response chunks as `"model":"qwen3.5-plus"`).

Other model IDs tested on `portal.qwen.ai` with OAuth:

| Model ID | Result |
|---|---|
| `coder-model` | 200 OK (resolves to `qwen3.5-plus`) |
| `qwen3-coder-plus` | 200 OK |
| `qwen3-coder-next` | 400 model not supported |
| `qwen3.5-plus` | 400 model not supported |
| `qwen3-max-2026-01-23` | 400 model not supported |

`qwen3-coder-plus` is the recommended model for use with this plugin.

---

## Error Handling and Token Refresh

The official qwen CLI implements sophisticated error handling and token refresh mechanisms:

### Shared Token Manager

The CLI uses a shared token manager that:
- Maintains memory cache of credentials with validation
- Prevents concurrent token refreshes with promise-based locking
- Handles credential reload if stored credentials are updated by another process
- Implements force-refresh on authentication errors

### Automatic Retry Logic

When authentication errors occur, the CLI:
- Identifies auth-specific failures (401, 403, specific error messages)
- Forces a token refresh even if the token appears valid by expiry time
- Retries the failed request with the new credentials
- Has proper error propagation if retries also fail

### Plugin Implementation

This plugin now implements similar error handling:
- Memory caching of credentials with validation
- Concurrent refresh prevention
- Automatic token refresh and retry on auth failures (HTTP 401/403, specific error messages)
- Robust error detection beyond just time-based expiry checks

The plugin detects authentication errors like "Incorrect API key provided" or "insufficient_quota" that may indicate token issues, forces a refresh of the OAuth token, and retries the request with the new token - replicating the resilience of the official CLI.
