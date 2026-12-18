import { createTokenManager, fileSidecar } from "./token-manager.js";

// ── OAuth constants (current Qwen Code subscription flow) ───────────────────
const AUTH_BASE_URL     = "https://auth.qwen.ai";
const DEVICE_CODE_URL   = `${AUTH_BASE_URL}/api/oauth/device/code`;
const TOKEN_URL         = `${AUTH_BASE_URL}/api/oauth/token`;
const CLIENT_ID         = "qwen-code-cli";
const SCOPE             = "model:invoke profile:read";
const GRANT_TYPE        = "urn:ietf:params:oauth:grant-type:device_code";
const AUTHORIZE_URL     = "https://chat.qwen.ai/authorize";

// ── Subscription gateway ────────────────────────────────────────────────────
const DEFAULT_BASE_URL  = "https://api.qwen.ai/compatible-mode/v1";
const PROVIDER_ID       = "qwen";
const METHOD_ID         = "qwen-oauth";
const USER_AGENT        = "QwenCode/0.30.6 (linux; x64)";
const SYSTEM_MESSAGE    =
  "You are Qwen Code, an interactive CLI agent developed by Alibaba Group, specializing in software engineering tasks. Your primary goal is to help users safely and efficiently, adhering strictly to the following instructions and utilizing your available tools.";

const OAUTH_HEADERS = {
  "Content-Type": "application/x-www-form-urlencoded",
  Accept: "application/json",
};

function authorizationUrl(userCode) {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("user_code", userCode);
  url.searchParams.set("client", "cli");
  url.searchParams.set("entry", "qwen_code");
  url.searchParams.set("paywallScene", "cli");
  return url.toString();
}

async function requestDeviceCode() {
  const res = await fetch(DEVICE_CODE_URL, {
    method: "POST",
    headers: OAUTH_HEADERS,
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      scope: SCOPE,
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Device code request failed: ${res.status} ${body}`);
  }
  return res.json();
}

async function pollToken(deviceCode) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: OAUTH_HEADERS,
    body: new URLSearchParams({
      grant_type: GRANT_TYPE,
      client_id: CLIENT_ID,
      device_code: deviceCode,
    }),
  });
  const data = await res.json().catch(() => ({}));

  if (res.ok) return { status: "success", ...data };
  if (data.error === "authorization_pending") return { status: "pending" };
  if (data.error === "slow_down" || res.status === 429) return { status: "slow_down" };

  throw new Error(
    `Token poll failed: ${data.error || res.status}` +
      (data.error_description ? ` - ${data.error_description}` : ""),
  );
}

const tokenManager = createTokenManager({ sidecar: fileSidecar });

function injectSystemMessage(event) {
  if ((!event.system || event.system.length === 0) && typeof event.system?.push === "function") {
    event.system.push({ type: "text", text: SYSTEM_MESSAGE });
  }
}

export default {
  id: "qwen-auth",
  async setup(ctx) {
    await ctx.integration.transform((editor) => {
      editor.update(PROVIDER_ID, (integration) => {
        integration.name = "Qwen";
      });

      editor.method.update({
        integrationID: PROVIDER_ID,
        method: {
          id: METHOD_ID,
          type: "oauth",
          label: "Login with Qwen account",
        },
        authorize: async () => {
          const deviceAuth = await requestDeviceCode();
          const { device_code, user_code, expires_in, interval = 5 } = deviceAuth;

          const callback = (async () => {
            const expiresAt = Date.now() + expires_in * 1000;
            let pollMs = interval * 1000;

            while (Date.now() < expiresAt) {
              await new Promise((r) => setTimeout(r, pollMs));

              const result = await pollToken(device_code);

              if (result.status === "pending") continue;
              if (result.status === "slow_down") { pollMs += 5000; continue; }

              if (result.status === "success") {
                return {
                  type: "oauth",
                  methodID: METHOD_ID,
                  access: result.access_token,
                  refresh: result.refresh_token,
                  expires: Date.now() + result.expires_in * 1000,
                };
              }
            }

            throw new Error("Qwen device authorization timed out.");
          })();

          return {
            url: authorizationUrl(user_code),
            instructions: "Authorize the application in your browser.",
            mode: "auto",
            callback,
          };
        },
        refresh: async (credential) => {
          const creds = await tokenManager.refresh({
            refresh: credential.refresh,
          });
          return {
            ...credential,
            access: creds.access,
            refresh: creds.refresh,
            expires: creds.expires,
          };
        },
      });
    });

    await ctx.provider.transform((editor) => {
      const info = {
        id: PROVIDER_ID,
        name: "Qwen",
        activation: "auto",
        package: "@opencode/ai/providers/openai-compatible",
        integrationID: PROVIDER_ID,
        settings: { baseURL: DEFAULT_BASE_URL },
        headers: { "User-Agent": USER_AGENT },
      };

      if (editor.get(PROVIDER_ID)) {
        editor.update(PROVIDER_ID, (provider) => {
          provider.name = "Qwen";
          provider.integrationID = PROVIDER_ID;
          provider.package = provider.package || info.package;
          provider.settings = { baseURL: DEFAULT_BASE_URL, ...provider.settings };
          provider.headers = { ...provider.headers, ...info.headers };
        });
        return;
      }

      editor.add({
        info,
        models: [
          {
            id: "qwen3.8-max",
            modelID: "qwen3.8-max",
            providerID: PROVIDER_ID,
            name: "Qwen3.8 Max",
            capabilities: { tools: true, input: ["text", "image", "pdf", "video"], output: ["text"] },
            variants: [],
            time: { released: 0 },
            cost: [],
            status: "active",
            enabled: true,
            limit: { context: 1000000, output: 131072 },
          },
          {
            id: "qwen3.8-flash",
            modelID: "qwen3.8-flash",
            providerID: PROVIDER_ID,
            name: "Qwen3.8 Flash",
            capabilities: { tools: true, input: ["text", "image", "video"], output: ["text"] },
            variants: [],
            time: { released: 0 },
            cost: [],
            status: "active",
            enabled: true,
            limit: { context: 1000000, output: 131072 },
          },
        ],
      });
    });

    for (const name of ["context", "compaction", "generate", "title"]) {
      await ctx.session.hook(name, injectSystemMessage, { providerID: PROVIDER_ID });
    }
  },
};
