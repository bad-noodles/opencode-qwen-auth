import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createTokenManager, classifyRefreshError } from "./token-manager.js";

// ─── helpers ────────────────────────────────────────────────────────────────

/** Build a minimal auth object as opencode would supply it. */
function makeAuth(refresh = "stored-refresh-token") {
  return { type: "oauth", refresh, access: "stored-access", expires: Date.now() + 3_600_000, accountId: "portal.qwen.ai" };
}

/** Build a successful token response from Qwen's token endpoint. */
function makeTokenResponse(overrides = {}) {
  return {
    access_token:  "new-access-token",
    refresh_token: "new-refresh-token",
    expires_in:    7200,
    ...overrides,
  };
}

/** Return a fetch mock that resolves with the given status + JSON body. */
function fetchOk(body)    { return vi.fn().mockResolvedValue({ ok: true,  status: 200, json: async () => body }); }
function fetchFail(status, body) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return vi.fn().mockResolvedValue({ ok: false, status, text: async () => text });
}

// ─── Error classification ────────────────────────────────────────────────────

describe("classifyRefreshError", () => {
  it("classifies 400 as PERMANENT", () => {
    expect(classifyRefreshError(400, { error: "invalid_request" })).toBe("PERMANENT");
  });

  it("classifies 400 invalid_grant as PERMANENT", () => {
    expect(classifyRefreshError(400, { error: "invalid_grant" })).toBe("PERMANENT");
  });

  it("classifies 401 as PERMANENT", () => {
    expect(classifyRefreshError(401, { error: "invalid_token" })).toBe("PERMANENT");
  });

  it("classifies 429 as TRANSIENT", () => {
    expect(classifyRefreshError(429, {})).toBe("TRANSIENT");
  });

  it("classifies 500 as TRANSIENT", () => {
    expect(classifyRefreshError(500, {})).toBe("TRANSIENT");
  });

  it("classifies 503 as TRANSIENT", () => {
    expect(classifyRefreshError(503, {})).toBe("TRANSIENT");
  });

  it("classifies network error (status 0) as TRANSIENT", () => {
    expect(classifyRefreshError(0, {})).toBe("TRANSIENT");
  });
});

// ─── Retry with exponential backoff ─────────────────────────────────────────

describe("retry with exponential backoff", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("succeeds on first attempt without any delay", async () => {
    const doRefresh = fetchOk(makeTokenResponse());
    const sidecar   = { read: vi.fn(() => null), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar });

    const result = await manager.refresh(makeAuth());

    expect(doRefresh).toHaveBeenCalledTimes(1);
    expect(result.access).toBe("new-access-token");
  });

  it("retries on transient 500 and succeeds on second attempt", async () => {
    const doRefresh = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 500, text: async () => "server error" })
      .mockResolvedValueOnce({ ok: true,  status: 200, json: async () => makeTokenResponse() });
    const sidecar = { read: vi.fn(() => null), write: vi.fn() };
    const manager = createTokenManager({ doRefresh, sidecar });

    const promise = manager.refresh(makeAuth());
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(doRefresh).toHaveBeenCalledTimes(2);
    expect(result.access).toBe("new-access-token");
  });

  it("retries on transient 429 and succeeds on third attempt", async () => {
    const doRefresh = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 429, text: async () => "rate limited" })
      .mockResolvedValueOnce({ ok: false, status: 429, text: async () => "rate limited" })
      .mockResolvedValueOnce({ ok: true,  status: 200, json: async () => makeTokenResponse() });
    const sidecar = { read: vi.fn(() => null), write: vi.fn() };
    const manager = createTokenManager({ doRefresh, sidecar });

    const promise = manager.refresh(makeAuth());
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(doRefresh).toHaveBeenCalledTimes(3);
    expect(result.access).toBe("new-access-token");
  });

  it("does NOT retry on permanent 400 error", async () => {
    const doRefresh = fetchFail(400, { error: "invalid_request", error_description: "Invalid refresh token or client_id" });
    const sidecar   = { read: vi.fn(() => null), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar });

    const promise = manager.refresh(makeAuth());
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toThrow(/re-authenticate/i);
    expect(doRefresh).toHaveBeenCalledTimes(1);
  });

  it("does NOT retry on permanent 401 error", async () => {
    const doRefresh = fetchFail(401, { error: "invalid_token" });
    const sidecar   = { read: vi.fn(() => null), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar });

    const promise = manager.refresh(makeAuth());
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toThrow(/re-authenticate/i);
    expect(doRefresh).toHaveBeenCalledTimes(1);
  });

  it("gives up after max retries and throws", async () => {
    const doRefresh = fetchFail(500, "server error");
    const sidecar   = { read: vi.fn(() => null), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar, maxRetries: 3 });

    const promise = manager.refresh(makeAuth());
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toThrow(/Token refresh failed/i);
    expect(doRefresh).toHaveBeenCalledTimes(4); // 1 initial + 3 retries
  });

  it("uses exponential backoff delays between retries", async () => {
    const delays = [];
    const doRefresh = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 500, text: async () => "err" })
      .mockResolvedValueOnce({ ok: false, status: 500, text: async () => "err" })
      .mockResolvedValueOnce({ ok: true,  status: 200, json: async () => makeTokenResponse() });
    const sidecar = { read: vi.fn(() => null), write: vi.fn() };
    const sleep   = vi.fn((ms) => { delays.push(ms); return Promise.resolve(); });
    const manager = createTokenManager({ doRefresh, sidecar, sleep, baseDelay: 1000 });

    const promise = manager.refresh(makeAuth());
    await vi.runAllTimersAsync();
    await promise;

    expect(delays).toHaveLength(2);
    expect(delays[0]).toBeGreaterThanOrEqual(1000 * 0.75); // ~1s base ± 25%
    expect(delays[1]).toBeGreaterThanOrEqual(2000 * 0.75); // ~2s base ± 25%
    expect(delays[1]).toBeGreaterThan(delays[0]);           // second delay is longer
  });

  it("jitter keeps delays within ±25% of base backoff", async () => {
    const delays = [];
    const doRefresh = vi.fn()
      .mockResolvedValue({ ok: false, status: 500, text: async () => "err" });
    const sidecar = { read: vi.fn(() => null), write: vi.fn() };
    const sleep   = vi.fn((ms) => { delays.push(ms); return Promise.resolve(); });
    const manager = createTokenManager({ doRefresh, sidecar, sleep, baseDelay: 1000, maxRetries: 5 });

    const promise = manager.refresh(makeAuth());
    await vi.runAllTimersAsync();
    await promise.catch(() => {});

    delays.forEach((delay, i) => {
      const base = 1000 * Math.pow(2, i);
      expect(delay).toBeGreaterThanOrEqual(base * 0.75);
      expect(delay).toBeLessThanOrEqual(base * 1.25);
    });
  });
});

// ─── Concurrent refresh prevention ──────────────────────────────────────────

describe("concurrent refresh prevention", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("only makes one HTTP call when refresh is called concurrently", async () => {
    let resolveRefresh;
    const doRefresh = vi.fn(() => new Promise(resolve => { resolveRefresh = resolve; }));
    const sidecar   = { read: vi.fn(() => null), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar });

    const auth = makeAuth();
    const p1 = manager.refresh(auth);
    const p2 = manager.refresh(auth);
    const p3 = manager.refresh(auth);

    resolveRefresh({ ok: true, status: 200, json: async () => makeTokenResponse() });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(doRefresh).toHaveBeenCalledTimes(1);
    expect(r1.access).toBe("new-access-token");
    expect(r2.access).toBe("new-access-token");
    expect(r3.access).toBe("new-access-token");
  });

  it("allows a new refresh after the previous one completes", async () => {
    const doRefresh = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeTokenResponse({ access_token: "token-1", refresh_token: "rt-1" }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeTokenResponse({ access_token: "token-2", refresh_token: "rt-2" }) });
    const sidecar = { read: vi.fn(() => null), write: vi.fn() };
    const manager = createTokenManager({ doRefresh, sidecar });

    const auth = makeAuth();
    const r1 = await manager.refresh(auth);
    const r2 = await manager.refresh(auth);

    expect(doRefresh).toHaveBeenCalledTimes(2);
    expect(r1.access).toBe("token-1");
    expect(r2.access).toBe("token-2");
  });
});

// ─── Cross-process sidecar coordination ─────────────────────────────────────

describe("cross-process sidecar coordination", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("prefers sidecar token over auth.refresh on each attempt", async () => {
    const doRefresh = fetchOk(makeTokenResponse());
    const sidecar   = { read: vi.fn(() => "sidecar-refresh-token"), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar });

    await manager.refresh(makeAuth("stored-refresh-token"));

    const body = new URLSearchParams(doRefresh.mock.calls[0][1].body);
    expect(body.get("refresh_token")).toBe("sidecar-refresh-token");
  });

  it("falls back to auth.refresh when sidecar is empty", async () => {
    const doRefresh = fetchOk(makeTokenResponse());
    const sidecar   = { read: vi.fn(() => null), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar });

    await manager.refresh(makeAuth("stored-refresh-token"));

    const body = new URLSearchParams(doRefresh.mock.calls[0][1].body);
    expect(body.get("refresh_token")).toBe("stored-refresh-token");
  });

  it("writes new refresh token to sidecar after successful refresh", async () => {
    const doRefresh = fetchOk(makeTokenResponse({ refresh_token: "rotated-token" }));
    const sidecar   = { read: vi.fn(() => null), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar });

    await manager.refresh(makeAuth());

    expect(sidecar.write).toHaveBeenCalledWith("rotated-token");
  });

  it("does not write to sidecar if server does not rotate the refresh token", async () => {
    const doRefresh = fetchOk(makeTokenResponse({ refresh_token: undefined }));
    const sidecar   = { read: vi.fn(() => null), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar });

    await manager.refresh(makeAuth());

    expect(sidecar.write).not.toHaveBeenCalled();
  });

  it("on permanent failure retries once if sidecar has a different token written by another process", async () => {
    // First read returns null (no sidecar), second read (after failure) returns a fresher token
    const sidecar = {
      read:  vi.fn().mockReturnValueOnce(null).mockReturnValueOnce("fresher-token-from-sibling"),
      write: vi.fn(),
    };
    const doRefresh = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => JSON.stringify({ error: "invalid_request" }) })
      .mockResolvedValueOnce({ ok: true,  status: 200, json: async () => makeTokenResponse() });
    const manager = createTokenManager({ doRefresh, sidecar });

    const promise = manager.refresh(makeAuth());
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(doRefresh).toHaveBeenCalledTimes(2);
    const secondCallBody = new URLSearchParams(doRefresh.mock.calls[1][1].body);
    expect(secondCallBody.get("refresh_token")).toBe("fresher-token-from-sibling");
    expect(result.access).toBe("new-access-token");
  });

  it("throws re-auth error if sidecar has no fresher token after permanent failure", async () => {
    const sidecar = { read: vi.fn(() => null), write: vi.fn() };
    const doRefresh = fetchFail(400, { error: "invalid_request" });
    const manager   = createTokenManager({ doRefresh, sidecar });

    const promise = manager.refresh(makeAuth());
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toThrow(/re-authenticate/i);
    expect(doRefresh).toHaveBeenCalledTimes(1);
  });

  it("re-reads sidecar on every refresh call to pick up tokens from other processes", async () => {
    const doRefresh = fetchOk(makeTokenResponse());
    const sidecar   = { read: vi.fn(() => null), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar });

    await manager.refresh(makeAuth());
    await manager.refresh(makeAuth());

    expect(sidecar.read).toHaveBeenCalledTimes(2);
  });
});

// ─── Memory cache ────────────────────────────────────────────────────────────

describe("memory cache", () => {
  it("returns cached credentials if token is still valid", async () => {
    const doRefresh = fetchOk(makeTokenResponse());
    const sidecar   = { read: vi.fn(() => null), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar });

    const auth = makeAuth();
    await manager.getValidCredentials(auth);
    await manager.getValidCredentials(auth);

    expect(doRefresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes when cached token is within 60s of expiry", async () => {
    const doRefresh = fetchOk(makeTokenResponse());
    const sidecar   = { read: vi.fn(() => null), write: vi.fn() };
    const manager   = createTokenManager({ doRefresh, sidecar });

    // First call populates cache with a nearly-expired token
    const doRefresh2 = fetchOk(makeTokenResponse({ access_token: "newer-token" }));
    const manager2 = createTokenManager({ doRefresh: doRefresh2, sidecar });
    // Seed cache with a token expiring in 30s (within 60s buffer)
    manager2._seedCache({ access: "old-token", refresh: "rt", expires: Date.now() + 30_000, accountId: "portal.qwen.ai" });

    const result = await manager2.getValidCredentials(makeAuth());
    expect(result.access).toBe("newer-token");
  });

  it("force-refresh bypasses cache even if token is valid", async () => {
    const doRefresh = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeTokenResponse({ access_token: "first" }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeTokenResponse({ access_token: "second" }) });
    const sidecar = { read: vi.fn(() => null), write: vi.fn() };
    const manager = createTokenManager({ doRefresh, sidecar });

    const auth = makeAuth();
    await manager.getValidCredentials(auth);
    const result = await manager.getValidCredentials(auth, true);

    expect(doRefresh).toHaveBeenCalledTimes(2);
    expect(result.access).toBe("second");
  });
});
