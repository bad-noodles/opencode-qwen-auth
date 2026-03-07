#!/bin/sh
# diagnose.sh — opencode-qwen-auth diagnostic script
# Run with: curl -fsSL https://raw.githubusercontent.com/bad-noodles/opencode-qwen-auth/main/diagnose.sh | sh

set -e

BOLD="\033[1m"
RESET="\033[0m"
DIM="\033[2m"

header() { printf "\n${BOLD}%s${RESET}\n" "$1"; }
row()    { printf "  %-28s %s\n" "$1" "$2"; }
dim()    { printf "${DIM}%s${RESET}\n" "$1"; }

header "opencode-qwen-auth diagnostics"
dim "Copy and paste the output below into your bug report."

# ── System ────────────────────────────────────────────────────────────────────
header "System"
row "OS:" "$(uname -srm)"
row "Shell:" "${SHELL:-unknown}"
row "Date:" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"

# ── Runtimes ─────────────────────────────────────────────────────────────────
header "Runtimes"

if command -v node >/dev/null 2>&1; then
  row "Node:" "$(node --version)"
else
  row "Node:" "not found"
fi

if command -v bun >/dev/null 2>&1; then
  row "Bun:" "$(bun --version)"
else
  row "Bun:" "not found"
fi

# ── OpenCode ──────────────────────────────────────────────────────────────────
header "OpenCode"

if command -v opencode >/dev/null 2>&1; then
  OPENCODE_BIN="$(command -v opencode)"
  OPENCODE_VERSION="$(opencode --version 2>/dev/null || echo 'unknown')"
  row "Version:" "$OPENCODE_VERSION"
  row "Binary:" "$OPENCODE_BIN"
else
  row "opencode:" "not found in PATH"
fi

# ── Plugin ────────────────────────────────────────────────────────────────────
header "Plugin (opencode-qwen-auth)"

PLUGIN_VERSION="not found"
PLUGIN_PATH="not found"

# Check NPM cache location (standard install via opencode)
NPM_CACHE="$HOME/.cache/opencode/node_modules/opencode-qwen-auth/package.json"
# Check global opencode config plugins dir
GLOBAL_PLUGIN="$HOME/.config/opencode/node_modules/opencode-qwen-auth/package.json"
# Check local opencode config plugins dir
LOCAL_PLUGIN=".opencode/node_modules/opencode-qwen-auth/package.json"

for PKG in "$NPM_CACHE" "$GLOBAL_PLUGIN" "$LOCAL_PLUGIN"; do
  if [ -f "$PKG" ] && command -v node >/dev/null 2>&1; then
    PLUGIN_VERSION="$(node -p "require('$PKG').version" 2>/dev/null || echo 'unknown')"
    PLUGIN_PATH="$(dirname "$PKG")"
    break
  fi
done

# If still not found, check if the config points to a local file:// plugin
CONFIG_FILE="$HOME/.config/opencode/opencode.json"
if [ "$PLUGIN_PATH" = "not found" ] && [ -f "$CONFIG_FILE" ] && command -v node >/dev/null 2>&1; then
  FILE_PLUGIN="$(node -e "
    try {
      const cfg = require('$CONFIG_FILE');
      const plugins = cfg.plugin || [];
      const local = plugins.find(p => p.startsWith('file://'));
      if (local) {
        const path = require('path');
        const dir = local.replace('file://', '');
        const pkg = require(path.join(dir, 'package.json'));
        console.log(dir + '|' + pkg.version);
      }
    } catch {}
  " 2>/dev/null)"
  if [ -n "$FILE_PLUGIN" ]; then
    PLUGIN_PATH="${FILE_PLUGIN%%|*}"
    PLUGIN_VERSION="${FILE_PLUGIN##*|} (local dev)"
  fi
fi

row "Version:" "$PLUGIN_VERSION"
row "Path:" "$PLUGIN_PATH"

# ── Sidecar refresh token ─────────────────────────────────────────────────────
SIDECAR="$HOME/.local/share/opencode/qwen-refresh.json"
if [ -f "$SIDECAR" ] && command -v node >/dev/null 2>&1; then
  SIDECAR_AGE="$(node -e "
    try {
      const fs = require('fs');
      const data = JSON.parse(fs.readFileSync('$SIDECAR', 'utf8'));
      if (data.updated_at) {
        const age = Math.round((Date.now() - new Date(data.updated_at)) / 1000);
        console.log('present, updated ' + age + 's ago (' + data.updated_at + ')');
      } else {
        console.log('present (no timestamp)');
      }
    } catch { console.log('present but unreadable'); }
  " 2>/dev/null)"
  row "Sidecar token:" "$SIDECAR_AGE"
else
  row "Sidecar token:" "not present"
fi

# ── Auth store ────────────────────────────────────────────────────────────────
header "Auth store"

AUTH_FILE="$HOME/.local/share/opencode/auth.json"
if [ -f "$AUTH_FILE" ] && command -v node >/dev/null 2>&1; then
  node -e "
    try {
      const data = JSON.parse(require('fs').readFileSync('$AUTH_FILE', 'utf8'));
      const qwen = data.qwen;
      if (!qwen) { console.log('  Qwen entry:              not present'); process.exit(0); }
      console.log('  Qwen entry:              present');
      console.log('  Auth type:               ' + qwen.type);
      if (qwen.expires) {
        const now = Date.now();
        const diff = qwen.expires - now;
        const mins = Math.round(diff / 60000);
        const state = diff > 0 ? 'valid for ' + mins + ' min' : 'EXPIRED ' + Math.abs(mins) + ' min ago';
        console.log('  Access token expires:    ' + state);
      }
      if (qwen.accountId) {
        console.log('  Resource URL (accountId): ' + qwen.accountId);
      }
      // Never print actual token values
    } catch(e) { console.log('  Could not parse auth.json: ' + e.message); }
  " 2>/dev/null
else
  row "auth.json:" "not found"
fi

# ── OpenCode config ───────────────────────────────────────────────────────────
header "OpenCode config"

if [ -f "$CONFIG_FILE" ] && command -v node >/dev/null 2>&1; then
  node -e "
    try {
      const cfg = JSON.parse(require('fs').readFileSync('$CONFIG_FILE', 'utf8'));
      const plugins = cfg.plugin || [];
      console.log('  Plugins configured:      ' + (plugins.length ? plugins.join(', ') : 'none'));
      const qwen = (cfg.provider || {}).qwen;
      if (qwen) {
        console.log('  Qwen provider:           present');
        const models = Object.keys(qwen.models || {});
        if (models.length) console.log('  Configured models:       ' + models.join(', '));
      } else {
        console.log('  Qwen provider:           not configured');
      }
    } catch(e) { console.log('  Could not parse opencode.json: ' + e.message); }
  " 2>/dev/null
else
  row "opencode.json:" "not found at $CONFIG_FILE"
fi

printf "\n${DIM}--- end of diagnostics ---${RESET}\n\n"
