# Contributing

## Reporting bugs

Before opening an issue, run the diagnostic script to gather the information that will be most useful for debugging:

```sh
curl -fsSL https://raw.githubusercontent.com/bad-noodles/opencode-qwen-auth/main/diagnose.sh | sh
```

Then [open a bug report](https://github.com/bad-noodles/opencode-qwen-auth/issues/new?template=bug_report.md) and paste the output.

The script is safe to run — it never prints token values, only metadata (expiry time, whether a token is present, etc.). You can [read the source](./diagnose.sh) before running it.

### Tips for useful bug reports

- Include the **exact error message** — copy it verbatim, not a paraphrase.
- Mention whether the issue is **intermittent or consistent**.
- If it started after an update, mention what changed (opencode version, plugin version, OS update, etc.).
- If multiple opencode sessions are involved (e.g. the error only appears in a second window), say so — that points to a specific class of cross-process token issues.

## Contributing code

```sh
git clone https://github.com/bad-noodles/opencode-qwen-auth.git
cd opencode-qwen-auth
npm install
```

Point your local opencode config at the cloned directory:

```json
{
  "plugin": ["file:///absolute/path/to/opencode-qwen-auth"]
}
```

Run tests:

```sh
npm test          # single run
npm run test:watch  # watch mode
```

When adding or changing behaviour, add or update tests in `token-manager.test.js`. The token manager is the core of the plugin and is fully unit-tested with injectable dependencies — no network calls or real files needed in tests.

## Project layout

| File | Purpose |
|---|---|
| `index.js` | OpenCode plugin entry point — auth flow, fetch interceptor |
| `token-manager.js` | Token refresh logic — retry, backoff, cross-process sidecar |
| `token-manager.test.js` | Unit tests for the token manager |
| `diagnose.sh` | Diagnostic script for bug reports |
| `REVERSE_ENGINEERING.md` | Notes on how the Qwen OAuth flow was discovered |
