# opencode-qwen-auth

> **Alpha software.** This plugin is early-stage and may have rough edges. Bug reports and feedback are welcome — please [open an issue](https://github.com/bad-noodles/opencode-qwen-auth/issues).

OpenCode plugin that authenticates with Qwen via OAuth — use your free [Qwen Code](https://qwen.ai) account instead of API billing.

> **Caution:** This plugin relies on the same OAuth flow as the official Qwen Code CLI. Alibaba could restrict third-party access at any time. Use at your own discretion.

## Prerequisites

- A free account at [qwen.ai](https://qwen.ai) (the same one used by the `qwen` CLI)
- No API key required

## Free Quota

The Qwen Code account provides a generous free quota that allows for substantial usage. The exact limits may vary, but typically include thousands of tokens per day/month for the qwen3-coder-plus model.

## Setup

1. Add the plugin to your `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-qwen-auth"],
  "provider": {
    "qwen": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Qwen",
      "options": {
        "apiKey": "oauth"
      },
      "models": {
        "qwen3-coder-plus": {
          "name": "Qwen3 Coder Plus",
          "tool_call": true,
          "limit": { "context": 1000000, "output": 65536 }
        }
      }
    }
  }
}
```

2. Log in:

```sh
opencode auth login
```

Select **Qwen** as the provider, then **Login with Qwen account**. A browser URL will be shown — open it and approve the request.

3. Select the model in OpenCode: `qwen / qwen3-coder-plus`

## How it works

The plugin implements the same device code + PKCE OAuth flow used by the official `qwen` CLI. On each API request it:

- Injects the Bearer token (auto-refreshed before expiry)
- Sets the `X-DashScope-AuthType: qwen-oauth` header required by the backend
- Resolves the base URL dynamically from the `resource_url` field in the token response
- Injects a system message if the request lacks one (required to access Qwen Code quota — see [`REVERSE_ENGINEERING.md`](./REVERSE_ENGINEERING.md))
- Implements robust error handling with automatic token refresh on authentication failures

## Updating

OpenCode does not auto-update plugins. To get the latest version:

```sh
rm -rf ~/.cache/opencode/node_modules/opencode-qwen-auth
opencode
```

## Reporting issues

Run the diagnostic script and include the output in your bug report:

```sh
curl -fsSL https://raw.githubusercontent.com/bad-noodles/opencode-qwen-auth/main/diagnose.sh | sh
```

Then [open an issue](https://github.com/bad-noodles/opencode-qwen-auth/issues/new?template=bug_report.md). See [CONTRIBUTING.md](./CONTRIBUTING.md) for more details.

## Local development

```sh
git clone https://github.com/bad-noodles/opencode-qwen-auth.git
```

Then point your config at the local path:

```json
{
  "plugin": ["file:///absolute/path/to/opencode-qwen-auth"]
}
```
