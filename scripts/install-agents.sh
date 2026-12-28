#!/usr/bin/env bash
# install-agents.sh
# Install, authenticate, verify, and inspect quota/usage for:
#   Codex CLI, Claude Code, Google Antigravity (agy), Kimi Code CLI,
#   OpenCode, Command Code, Cline CLI, Grok Build CLI, Cursor Agent,
#   Kilo Code CLI, Perplexity (pplx + CLI), GitHub Copilot CLI,
#   Muse Code, and Genie Code CLI (Databricks).
#
# Security model:
#   - This script never asks for, reads, prints, writes, or copies API keys/tokens.
#   - Authentication is delegated to each vendor's official CLI/browser/device flow.
#   - If you choose API-key authentication, set the vendor-documented environment
#     variable in your shell or enter it only in the vendor CLI's own prompt.
#   - The script sets umask 077 for any temporary files it creates.
#
# Target: Bash on macOS, Linux, or Windows Subsystem for Linux (WSL).
# Native Windows users should run the vendors' PowerShell installers instead.

set -uo pipefail
IFS=$'\n\t'
umask 077

SCRIPT_NAME=${0##*/}
ACTION="all"
ASSUME_YES=0
FORCE_INSTALL=0
INTERACTIVE_QUOTA=0
OPEN_DASHBOARDS=0
DEVICE_AUTH=0
SELECTED_CSV="all"
FAILURES=0

ALL_AGENTS=(codex claude antigravity kimi opencode command-code cline grok cursor kilo perplexity perplexity-agent copilot muse genie devin)
SELECTED_AGENTS=()

# Official references, also printed by `sources`.
URL_CODEX_DOCS="https://developers.openai.com/codex/"
URL_CODEX_USAGE="https://chatgpt.com/codex"
URL_OPENAI_API_USAGE="https://platform.openai.com/usage"
URL_CLAUDE_DOCS="https://code.claude.com/docs/en/"
URL_CLAUDE_USAGE="https://claude.ai/settings/usage"
URL_ANTIGRAVITY_DOCS="https://antigravity.google/docs/cli/"
URL_KIMI_DOCS="https://www.kimi.com/code/docs/en/"
URL_KIMI_USAGE="https://www.kimi.com/code/console"
URL_OPENCODE_DOCS="https://opencode.ai/docs/"
URL_OPENCODE_AUTH="https://opencode.ai/auth"
URL_COMMAND_CODE_DOCS="https://commandcode.ai/docs/"
URL_COMMAND_CODE_STUDIO="https://commandcode.ai/studio"
URL_CLINE_DOCS="https://docs.cline.bot/"
URL_CLINE_ACCOUNT="https://app.cline.bot/"
URL_GROK_DOCS="https://docs.x.ai/build/overview"
URL_XAI_CONSOLE="https://console.x.ai/"
URL_CURSOR_DOCS="https://cursor.com/docs/cli/overview"
URL_CURSOR_DASHBOARD="https://cursor.com/dashboard"
URL_KILO_DOCS="https://kilo.ai/docs"
URL_KILO_USAGE="https://app.kilo.ai/credits"
URL_PPLX_DOCS="https://docs.perplexity.ai/docs/cli/overview"
URL_PPLX_INSTALL="https://github.com/perplexityai/perplexity-cli/releases/latest/download/install.sh"
URL_PPLX_API_ACCOUNT="https://www.perplexity.ai/account/api"
URL_PERPLEXITY_AGENT_DOCS="https://github.com/NoQuli/perplexity-cli"
URL_PERPLEXITY_AGENT_USAGE="https://www.perplexity.ai/settings/api"
URL_COPILOT_DOCS="https://docs.github.com/en/copilot/how-tos/use-copilot-agents/use-copilot-in-the-cli"
URL_COPILOT_USAGE="https://github.com/settings/copilot"
# The Muse launcher is a self-updating script: installing means placing
# it at ~/.local/bin/muse; the real binary (muse-bin-<version>) lives beside it.
URL_MUSE_LAUNCHER="https://api.meta.ai/muse-launcher.sh"
# Genie Code CLI authenticates through the Databricks CLI (OAuth U2M only).
URL_GENIE_DOCS="https://docs.databricks.com/aws/en/genie-code/genie-code-cli"
URL_GENIE_BUDGETS="https://docs.databricks.com/aws/en/genie/budgets"
URL_GENIE_INSTALL="https://github.com/databricks/genie-code-cli/releases/latest/download/install.sh"

# Add common user-level installer locations to this process only.
export PATH="$HOME/.local/bin:$HOME/.claude/bin:$HOME/.cursor/bin:$PATH"

if [[ -t 1 ]] && [[ ${TERM:-dumb} != dumb ]]; then
  BOLD=$'\033[1m'; DIM=$'\033[2m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; RED=$'\033[31m'; RESET=$'\033[0m'
else
  BOLD=""; DIM=""; GREEN=""; YELLOW=""; RED=""; RESET=""
fi

say()  { printf '%s\n' "$*"; }
info() { printf '%s[i]%s %s\n' "$DIM" "$RESET" "$*"; }
ok()   { printf '%s[OK]%s %s\n' "$GREEN" "$RESET" "$*"; }
warn() { printf '%s[!]%s %s\n' "$YELLOW" "$RESET" "$*" >&2; }
err()  { printf '%s[X]%s %s\n' "$RED" "$RESET" "$*" >&2; }
section() { printf '\n%s== %s ==%s\n' "$BOLD" "$*" "$RESET"; }

usage() {
  cat <<'EOF'
Usage:
  ./install-agents.sh [action] [options]

Actions:
  all       Install, guide authentication, verify, then report quota/usage (default)
  install   Install or update selected agents
  auth      Guide authentication using each agent's native secure flow
  verify    Show versions and verify authentication where the CLI exposes a safe check
  quota     Check/report quota and usage for every selected agent
  doctor    Run non-destructive installation and authentication diagnostics
  list      List supported agent IDs
  sources   Print official documentation and account/usage URLs
  help      Show this help

Options:
  --agents LIST        Comma-separated IDs, or "all"
                       IDs: codex,claude,antigravity,kimi,opencode,
                            command-code,cline,grok,cursor,kilo,
                            perplexity,perplexity-agent,copilot,muse,genie
  -y, --yes            Skip install/update confirmation prompts
  --force              Run installers even when an agent is already installed
  --interactive-quota  Open native TUIs for slash-command quota panels, one at a time
  --open-dashboards    Open account/provider dashboards when no universal CLI quota exists
  --no-open            Do not open dashboards (the URLs are still printed)
  --device-auth        Browserless auth for SSH/headless hosts: use vendor device-code
                       flags where available, otherwise the vendor's documented
                       no-browser/manual flow. Alias: --headless-auth
  --browser-auth       Use the legacy browser-first auth commands even on a headless host
  -h, --help           Show this help

Recommended test sequence:
  chmod +x install-agents.sh
  ./install-agents.sh install
  ./install-agents.sh auth
  ./install-agents.sh verify
  ./install-agents.sh quota --interactive-quota --open-dashboards

Examples:
  ./install-agents.sh all
  ./install-agents.sh install --agents codex,claude,cursor
  ./install-agents.sh auth --agents antigravity,kimi,opencode
  ./install-agents.sh auth --device-auth --agents codex,claude,copilot
  ./install-agents.sh quota --interactive-quota

Notes:
  * Interactive slash commands cannot be safely scraped without depending on unstable
    private credential files. With --interactive-quota, this script launches the official
    TUI and tells you which read-only command to enter.
  * OpenCode and Cline can use many providers. Their quotas belong to the selected provider,
    so there is no single universal remaining-quota number. The script lists configured
    providers and directs you to the applicable provider dashboard.
  * Browser/API-key authentication remains owned by each vendor CLI. This script never
    receives or stores your credentials.
  * --device-auth means "no browser required on this host", not a promise that every
    vendor implements RFC 8628. Codex/Kimi/Grok/Kilo/Copilot/Muse have device-code paths;
    Genie uses Databricks CLI "auth login --use-device-code"; Claude/Antigravity/Cursor
    use manual URL/code or no-browser flows; Command Code, Cline, OpenCode, and
    Perplexity are provider- or API-key-dependent.
EOF
}

agent_label() {
  case "$1" in
    codex) echo "Codex CLI" ;;
    claude) echo "Claude Code" ;;
    antigravity) echo "Google Antigravity (agy)" ;;
    kimi) echo "Kimi Code CLI" ;;
    opencode) echo "OpenCode" ;;
    command-code) echo "Command Code" ;;
    cline) echo "Cline CLI" ;;
    grok) echo "Grok Build CLI" ;;
    cursor) echo "Cursor Agent" ;;
    kilo) echo "Kilo Code CLI" ;;
    perplexity) echo "Perplexity pplx CLI" ;;
    perplexity-agent) echo "Perplexity CLI" ;;
    copilot) echo "GitHub Copilot CLI" ;;
    muse) echo "Muse Code" ;;
    genie) echo "Genie Code CLI" ;;
    devin) echo "Devin CLI" ;;
    *) echo "$1" ;;
  esac
}

is_known_agent() {
  local candidate=$1 item
  for item in "${ALL_AGENTS[@]}"; do
    [[ $candidate == "$item" ]] && return 0
  done
  return 1
}

parse_selected_agents() {
  local raw item
  if [[ $SELECTED_CSV == all ]]; then
    SELECTED_AGENTS=("${ALL_AGENTS[@]}")
    return
  fi
  IFS=',' read -r -a raw <<< "$SELECTED_CSV"
  SELECTED_AGENTS=()
  for item in "${raw[@]}"; do
    item=${item//[[:space:]]/}
    if ! is_known_agent "$item"; then
      err "Unknown agent ID: $item"
      usage
      exit 2
    fi
    SELECTED_AGENTS+=("$item")
  done
  [[ ${#SELECTED_AGENTS[@]} -gt 0 ]] || { err "--agents cannot be empty"; exit 2; }
}

confirm() {
  local prompt=$1 answer
  (( ASSUME_YES )) && return 0
  if [[ ! -t 0 ]]; then
    warn "Non-interactive input: refusing '$prompt'. Re-run with --yes if intentional."
    return 1
  fi
  read -r -p "$prompt [y/N] " answer
  [[ $answer == y || $answer == Y || $answer == yes || $answer == YES ]]
}

have() { command -v "$1" >/dev/null 2>&1; }

# WSL interop appends the Windows PATH, so `command -v` can resolve Windows
# shims under /mnt/c/... that cannot run correctly inside WSL.
native_bin() {
  local p
  p=$(command -v "$1" 2>/dev/null) || return 1
  case "$p" in /mnt/*) return 1 ;; esac
  printf '%s\n' "$p"
}

resolve_bin() {
  case "$1" in
    codex) native_bin codex 2>/dev/null || true ;;
    claude) native_bin claude 2>/dev/null || true ;;
    antigravity) native_bin agy 2>/dev/null || true ;;
    kimi) native_bin kimi 2>/dev/null || true ;;
    opencode) native_bin opencode 2>/dev/null || true ;;
    command-code)
      native_bin command-code 2>/dev/null || native_bin cmd 2>/dev/null || native_bin cmdc 2>/dev/null || true
      ;;
    cline) native_bin cline 2>/dev/null || true ;;
    grok) native_bin grok 2>/dev/null || true ;;
    cursor) native_bin agent 2>/dev/null || true ;;
    kilo) native_bin kilo 2>/dev/null || native_bin kilocode 2>/dev/null || true ;;
    perplexity) native_bin pplx 2>/dev/null || true ;;
    perplexity-agent) native_bin perplexity 2>/dev/null || true ;;
    copilot) native_bin copilot 2>/dev/null || true ;;
    muse) native_bin muse 2>/dev/null || true ;;
    genie) native_bin genie 2>/dev/null || true ;;
    devin) native_bin devin 2>/dev/null || true ;;
  esac
}

# True when a Windows shim exists for the binary even though no usable
# WSL-native binary does — used to explain "not installed" more clearly.
windows_shim_exists() { command -v "$1" 2>/dev/null | grep -q '^/mnt/'; }

safe_version() {
  local agent=$1 bin output
  bin=$(resolve_bin "$agent")
  [[ -n $bin ]] || { warn "$(agent_label "$agent") is not installed or not on PATH."; return 1; }
  case "$agent" in
    grok) output=$("$bin" version 2>&1 | head -n 2) || output=$("$bin" --version 2>&1 | head -n 2) ;;
    # The muse launcher auto-installs/updates its binary on any run; a
    # version probe must never trigger a download or sign-in.
    muse) output=$(MUSE_NO_AUTO_UPDATE=1 "$bin" --version 2>&1 | head -n 2) ;;
    *) output=$("$bin" --version 2>&1 | head -n 2) ;;
  esac
  ok "$(agent_label "$agent"): ${output:-installed} [$bin]"
}

require_curl() {
  if ! have curl; then
    err "curl is required for official install scripts. Install curl and retry."
    return 1
  fi
}

require_npm_and_node() {
  local min_major=$1 label=$2 major
  if ! have node || ! have npm; then
    err "$label requires Node.js $min_major+ and npm. Install a current Node.js LTS, then retry."
    return 1
  fi
  major=$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)
  if (( major < min_major )); then
    err "$label requires Node.js $min_major+; found $(node --version 2>/dev/null || echo unknown)."
    return 1
  fi
}

run_official_installer() {
  local label=$1 url=$2 tmpdir installer rc
  require_curl || return 1
  tmpdir=$(mktemp -d 2>/dev/null || mktemp -d -t ai-agent-install)
  installer="$tmpdir/installer.sh"
  info "Downloading official installer: $url"
  if ! curl --proto '=https' --tlsv1.2 --location --fail --silent --show-error "$url" -o "$installer"; then
    err "$label installer download failed."
    rm -rf "$tmpdir"
    return 1
  fi
  chmod 700 "$installer"
  info "Running downloaded installer in a temporary directory (credentials are not involved)."
  # Feed blank lines so vendor post-install prompts (e.g. "Start now? [y/N]")
  # take their defaults instead of hijacking this script's terminal. pipefail
  # is suspended so a non-reading installer (pplx) doesn't surface `yes`'s
  # SIGPIPE as a false failure — the installer's own status is what matters.
  set +o pipefail
  yes '' | bash "$installer"
  rc=$?
  set -o pipefail
  rm -rf "$tmpdir"
  return "$rc"
}

# npm --global fails with EACCES when the prefix is a root-owned system dir
# (/usr/lib, /usr/local). Detect before attempting and give a fix path.
require_writable_npm_prefix() {
  local label=$1 prefix
  prefix=$(npm config get prefix 2>/dev/null || true)
  if [[ -n $prefix && $prefix != "$HOME"* && ! -w $prefix ]]; then
    err "$label needs 'npm install -g' but your npm global prefix ($prefix) is not writable by $USER.
      Fix once, then rerun:
        npm config set prefix ~/.local        # per-user global installs
      or remove the existing root-owned install and keep the system prefix:
        sudo npm rm -g <package>"
    return 1
  fi
}

# Muse does not ship a runnable installer script: the downloaded file IS
# the launcher, and its install dir is its own directory, so it must land at
# ~/.local/bin/muse itself (running it from a temp dir would install there).
# MUSE_LAUNCHER_INSTALL=1 then fetches the platform binary next to it; on an
# unauthenticated host the launcher falls back to its native device-code
# sign-in during that download. Credentials stay inside the launcher's flow.
install_muse_launcher() {
  local label=$1 dest="$HOME/.local/bin/muse" tmp
  require_curl || return 1
  mkdir -p "$HOME/.local/bin" || return 1
  tmp=$(mktemp "$HOME/.local/bin/.muse-launcher.XXXXXXXX" 2>/dev/null) || return 1
  info "Downloading Muse Code launcher: $URL_MUSE_LAUNCHER"
  if ! curl --proto '=https' --tlsv1.2 --location --fail --silent --show-error "$URL_MUSE_LAUNCHER" -o "$tmp"; then
    err "$label launcher download failed."
    rm -f "$tmp"
    return 1
  fi
  if ! grep -q 'MUSE_LAUNCHER_INSTALL' "$tmp"; then
    err "$label download does not look like the Muse launcher; refusing to install it."
    rm -f "$tmp"
    return 1
  fi
  chmod 700 "$tmp"
  if ! mv -f "$tmp" "$dest"; then
    rm -f "$tmp"
    return 1
  fi
  info "Installing the Muse Code binary (a first run without sign-in may ask you to approve a code on another device)."
  MUSE_LAUNCHER_INSTALL=1 "$dest"
}

install_agent() {
  local agent=$1 label bin shim_note=1
  label=$(agent_label "$agent")
  section "Install: $label"
  bin=$(resolve_bin "$agent")
  if [[ -n $bin ]] && (( ! FORCE_INSTALL )); then
    safe_version "$agent" || true
    confirm "Run the official installer to update/reinstall $label?" || { info "Skipped $label."; return 0; }
  elif [[ -z $bin ]]; then
    case "$agent" in
      command-code) windows_shim_exists command-code || windows_shim_exists cmdc || windows_shim_exists cmd || shim_note=0 ;;
      cursor) windows_shim_exists agent || shim_note=0 ;;
      *) windows_shim_exists "$agent" || shim_note=0 ;;
    esac
    if (( shim_note )); then
      warn "Only a Windows shim for $label was found under /mnt/ — it cannot run inside WSL; a native install is needed."
    fi
    confirm "Install $label?" || { info "Skipped $label."; return 0; }
  fi

  case "$agent" in
    codex) run_official_installer "$label" "https://chatgpt.com/codex/install.sh" ;;
    claude) run_official_installer "$label" "https://claude.ai/install.sh" ;;
    antigravity) run_official_installer "$label" "https://antigravity.google/cli/install.sh" ;;
    kimi) run_official_installer "$label" "https://code.kimi.com/kimi-code/install.sh" ;;
    opencode) run_official_installer "$label" "https://opencode.ai/install" ;;
    command-code)
      require_npm_and_node 22 "$label" || return 1
      require_writable_npm_prefix "$label" || return 1
      npm install --global command-code@latest
      ;;
    cline)
      require_npm_and_node 20 "$label" || return 1
      require_writable_npm_prefix "$label" || return 1
      npm install --global cline
      ;;
    grok) run_official_installer "$label" "https://x.ai/cli/install.sh" ;;
    cursor) run_official_installer "$label" "https://cursor.com/install" ;;
    kilo)
      require_npm_and_node 18 "$label" || return 1
      require_writable_npm_prefix "$label" || return 1
      npm install --global @kilocode/cli
      ;;
    perplexity) run_official_installer "$label" "$URL_PPLX_INSTALL" ;;
    perplexity-agent)
      require_npm_and_node 20 "$label" || return 1
      require_writable_npm_prefix "$label" || return 1
      npm install --global @perplexity-cli/perplexity-cli
      ;;
    copilot)
      require_npm_and_node 22 "$label" || return 1
      require_writable_npm_prefix "$label" || return 1
      npm install --global @github/copilot
      ;;
    muse) install_muse_launcher "$label" ;;
    genie) run_official_installer "$label" "$URL_GENIE_INSTALL" ;;
    devin) run_official_installer "$label" "https://cli.devin.ai/install.sh" ;;
  esac
  local rc=$?
  hash -r 2>/dev/null || true
  if (( rc == 0 )); then
    ok "$label installer completed."
    safe_version "$agent" || warn "$label installed, but its binary is not visible yet. Open a new shell or add ~/.local/bin to PATH."
  else
    err "$label installation failed (exit $rc)."
    return "$rc"
  fi
}

installed_or_skip() {
  local agent=$1 bin
  bin=$(resolve_bin "$agent")
  if [[ -z $bin ]]; then
    warn "$(agent_label "$agent") is not installed; skipping this step."
    return 1
  fi
  printf '%s' "$bin"
}

launch_tui_instruction() {
  local label=$1 bin=$2 instruction=$3
  say "The official CLI will now take over the terminal."
  say "  Enter: $instruction"
  say "  Then exit the CLI to return to this script."
  if [[ ! -t 0 ]]; then
    warn "A TTY is required. Run manually: $bin  (then enter $instruction)"
    return 1
  fi
  read -r -p "Press Enter to launch, or Ctrl-C to stop... " _
  "$bin"
}

env_auth_present() {
  local var=$1
  [[ -n ${!var:-} ]]
}

require_auth_tty() {
  local label=$1 command_line=$2
  if [[ ! -t 0 ]]; then
    warn "$label needs an interactive terminal for its native browserless auth flow. Run manually: $command_line"
    return 1
  fi
  return 0
}

auth_agent() {
  local agent=$1 label bin rc=0
  label=$(agent_label "$agent")
  section "Authenticate: $label"
  bin=$(resolve_bin "$agent")
  if [[ -z $bin ]]; then
    warn "$label is not installed; skipping this step."
    return 0
  fi
  say "Credentials remain inside $label's native secure login flow; this script does not capture them."

  case "$agent" in
    codex)
      if (( DEVICE_AUTH )); then
        say "Using ChatGPT device-code sign-in. Enable device-code sign-in in ChatGPT security settings if the CLI reports that it is disabled."
        "$bin" login --device-auth || rc=$?
      else
        say "Recommended: browser/device sign-in with your ChatGPT account."
        "$bin" login || rc=$?
      fi
      ;;
    claude)
      if (( DEVICE_AUTH )); then
        say "Claude Code does not currently expose a true device-code flow. Its browserless paste-code flow will print a URL; open it on any trusted device, then paste the displayed code back into the Claude prompt here."
        BROWSER=true "$bin" auth login || rc=$?
      else
        say "Recommended: browser login with your Claude account."
        "$bin" auth login || rc=$?
      fi
      ;;
    antigravity)
      if (( DEVICE_AUTH )); then
        say "Using agy's documented no-browser login. Open the printed Google authorization URL on any trusted device and paste the authorization code back here."
        say "Headless service note: current agy builds use file-based token storage when SSH_CONNECTION is present. A systemd service normally lacks that variable; scope a loopback SSH_CONNECTION marker to agy with a wrapper and point the node harness at it, or daemon jobs can fall back to the desktop keyring and report authentication required. See docs/node-daemon.md."
        "$bin" login --no-browser || rc=$?
      else
        say "agy uses the OS secure keyring and opens Google OAuth on first launch."
        say "For SSH it prints a device URL/code. For Gemini API-key mode, configure the official CLI yourself; do not paste a key into this script."
        launch_tui_instruction "$label" "$bin" "complete the displayed sign-in; after the TUI opens, use /usage to verify, then /exit" || rc=$?
      fi
      ;;
    kimi)
      if (( DEVICE_AUTH )); then
        say "Using Kimi's native RFC 8628 device-code login. Open the printed verification URL on any trusted device and enter the displayed code."
        "$bin" login || rc=$?
      else
        say "Kimi supports OAuth device-code login or API-key entry inside its own /login panel."
        launch_tui_instruction "$label" "$bin" "/login (complete the flow), then /usage, then /exit" || rc=$?
      fi
      ;;
    opencode)
      if (( DEVICE_AUTH )); then
        say "OpenCode authentication is provider-specific. In its native picker choose a device-code/headless method when one is offered, or an API-key method. Example for an OpenAI/ChatGPT subscription: opencode auth login openai --method chatgpt-headless"
        require_auth_tty "$label" "opencode auth login" && "$bin" auth login || rc=$?
      else
        say "Choose a provider in OpenCode's native prompt. Provider credentials are stored by OpenCode, not this script."
        "$bin" auth login || rc=$?
      fi
      ;;
    command-code)
      if (( DEVICE_AUTH )); then
        if env_auth_present COMMAND_CODE_API_KEY; then
          ok "COMMAND_CODE_API_KEY is set (value intentionally hidden). Ensure long-running services receive it through their own environment; this script does not persist it."
        else
          err "Command Code does not provide a device-code OAuth flow. Browserless headless authentication uses COMMAND_CODE_API_KEY."
          say "Create an API key in Command Code Studio ($URL_COMMAND_CODE_STUDIO), then export COMMAND_CODE_API_KEY in the shell or service environment yourself. This script did not launch 'cmd login' because that flow may open a browser."
          rc=1
        fi
      else
        say "Command Code opens a browser for OAuth; its own prompt also supports an account API key."
        "$bin" login || rc=$?
      fi
      ;;
    cline)
      if (( DEVICE_AUTH )); then
        say "Cline has no universal device-code login. For browserless setup choose a BYOK/provider-key option in Cline's native wizard; Cline account OAuth may still require a browser."
        require_auth_tty "$label" "cline auth" && "$bin" auth || rc=$?
      else
        say "Cline's native auth wizard lets you choose Cline, ClinePass, BYOK cloud providers, or local models."
        "$bin" auth || rc=$?
      fi
      ;;
    grok)
      if (( DEVICE_AUTH )); then
        say "Using Grok's device-code authentication."
        "$bin" login --device-auth || rc=$?
      else
        say "Grok opens browser OAuth. In a headless session, run 'grok login --device-auth'."
        "$bin" login || rc=$?
      fi
      ;;
    cursor)
      if (( DEVICE_AUTH )); then
        say "Using Cursor's no-browser login. Open the printed URL on any trusted device and complete the Cursor sign-in there."
        NO_OPEN_BROWSER=1 "$bin" login || rc=$?
      else
        say "Cursor opens its browser login. Set NO_OPEN_BROWSER=1 yourself for a printed URL in headless environments."
        "$bin" login || rc=$?
      fi
      ;;
    kilo)
      if (( DEVICE_AUTH )); then
        say "Using Kilo account device-code sign-in. If you use your own provider keys instead of a Kilo account, run 'kilo auth' afterward and configure the provider natively."
        "$bin" account login --device || rc=$?
      else
        say "Kilo manages providers and credentials with 'kilo auth' (Kilo account sign-in or your own provider keys via /connect in the TUI)."
        "$bin" auth || rc=$?
      fi
      ;;
    perplexity)
      if (( DEVICE_AUTH )); then
        if env_auth_present PERPLEXITY_API_KEY; then
          ok "PERPLEXITY_API_KEY is set (value intentionally hidden). Ensure long-running services receive it through their own environment; this script does not persist it."
        else
          say "pplx is API-key-only; it does not use a browser or device-code flow. Its native prompt stores the key without this script reading it."
          require_auth_tty "$label" "pplx auth login" && "$bin" auth login || rc=$?
        fi
      else
        say "pplx 'auth login' stores a Perplexity API key interactively (rejects piped input)."
        say "Keys: $URL_PPLX_API_ACCOUNT — non-interactive alternative: export PERPLEXITY_API_KEY."
        "$bin" auth login || rc=$?
      fi
      ;;
    perplexity-agent)
      if (( DEVICE_AUTH )); then
        if env_auth_present PERPLEXITY_API_KEY; then
          ok "PERPLEXITY_API_KEY is set (value intentionally hidden). Ensure long-running services receive it through their own environment; this script does not persist it."
        else
          say "The packaged perplexity-agent harness currently uses API-key entry in its native TUI rather than device-code OAuth. Enter the key only in the vendor CLI prompt."
          launch_tui_instruction "$label" "$bin" "/auth (enter your Perplexity API key), then /stats to verify, then exit" || rc=$?
        fi
      else
        say "Perplexity authenticates with a PERPLEXITY_API_KEY (perplexity.ai/settings/api); inside the TUI, /auth prompts for it."
        launch_tui_instruction "$label" "$bin" "/auth (enter your Perplexity API key), then /stats to verify, then exit" || rc=$?
      fi
      ;;
    copilot)
      if (( DEVICE_AUTH )); then
        say "Using GitHub OAuth device-code authentication. Open the printed verification URL on any trusted device and enter the one-time code."
        "$bin" login --device-code || rc=$?
      else
        say "Copilot uses GitHub OAuth — browser flow on a desktop, device-code flow automatically on SSH/CI."
        say "Headless alternative: export COPILOT_GITHUB_TOKEN, GH_TOKEN, or GITHUB_TOKEN (checked in that order)."
        "$bin" login || rc=$?
      fi
      ;;
    devin)
      if (( DEVICE_AUTH )); then
        say "Using Devin's manual-token flow for headless sessions. Open the printed URL on any trusted device to mint a token, then paste it here."
        "$bin" auth login --force-manual-token-flow || rc=$?
      else
        say "Devin opens browser-based auth with a localhost redirect. In a headless session, run 'devin auth login --force-manual-token-flow'."
        "$bin" auth login || rc=$?
      fi
      ;;
    muse)
      if env_auth_present META_API_KEY; then
        ok "META_API_KEY is set (value intentionally hidden). It takes priority over the Meta account login; ensure long-running services receive it through their own environment."
      elif (( DEVICE_AUTH )); then
        say "Using Muse's Meta account sign-in: approve the printed code in a browser on any trusted device. No browser is needed on this host."
        "$bin" login || rc=$?
      else
        say "Muse signs in with your Meta account by code approval — open the printed page on any trusted device. Headless alternative: export META_API_KEY."
        "$bin" login || rc=$?
      fi
      ;;
    genie)
      # Genie Code CLI uses a Databricks CLI OAuth profile. It does not accept a
      # personal access token or a client secret, and this script never prints one.
      if env_auth_present DATABRICKS_TOKEN || env_auth_present DATABRICKS_CLIENT_SECRET; then
        ok "A Databricks token or client secret is set (value intentionally hidden). Genie Code CLI does not use it; authentication stays on the Databricks CLI OAuth user-to-machine flow."
      fi
      local dbx
      local -a host_args=()
      dbx=$(native_bin databricks 2>/dev/null || true)
      if [[ -n ${DATABRICKS_HOST:-} ]]; then
        host_args=(--host "$DATABRICKS_HOST" --profile "${DATABRICKS_CONFIG_PROFILE:-DEFAULT}")
      else
        say "Set DATABRICKS_HOST to the workspace URL so the profile is bound. Device-code login requires that host, and a workspace admin must enable device-code authorization."
      fi
      if [[ -z $dbx ]]; then
        err "Databricks CLI (databricks) is not installed. Genie signs in through it: databricks auth login --host <workspace-url> --profile <name> --use-device-code"
        rc=1
      elif (( DEVICE_AUTH )); then
        say "Using Databricks OAuth device-code sign-in. Approve the code in a browser on any trusted device, then paste the confirmation code here."
        if ((${#host_args[@]})); then
          "$dbx" auth login "${host_args[@]}" --use-device-code || rc=$?
        else
          "$dbx" auth login --use-device-code || rc=$?
        fi
      else
        say "Databricks CLI opens a browser for OAuth user-to-machine login. On a headless host, re-run with --device-auth."
        if ((${#host_args[@]})); then
          "$dbx" auth login "${host_args[@]}" || rc=$?
        else
          "$dbx" auth login || rc=$?
        fi
      fi
      ;;
  esac

  if (( rc == 0 )); then ok "$label authentication flow completed or returned successfully."; else warn "$label authentication flow exited with status $rc."; fi
  return "$rc"
}

print_env_presence() {
  local name=$1
  if [[ -n ${!name:-} ]]; then
    ok "$name is set in the current environment (value intentionally hidden)."
  else
    info "$name is not set in the current environment."
  fi
}

verify_auth_agent() {
  local agent=$1 label bin rc=0
  label=$(agent_label "$agent")
  section "Verify authentication: $label"
  bin=$(resolve_bin "$agent")
  if [[ -z $bin ]]; then
    warn "$label is not installed; skipping this step."
    return 0
  fi
  safe_version "$agent" || true

  case "$agent" in
    codex)
      "$bin" login status || rc=$?
      print_env_presence OPENAI_API_KEY
      ;;
    claude)
      "$bin" auth status || rc=$?
      print_env_presence ANTHROPIC_API_KEY
      ;;
    antigravity)
      print_env_presence GEMINI_API_KEY
      say "Account OAuth has no documented non-interactive status command. A successful /usage panel is the safe end-to-end verification."
      ;;
    kimi)
      if "$bin" provider list >/dev/null 2>&1; then
        "$bin" provider list || true
        ok "Kimi provider configuration is readable. Use /usage for an authenticated quota refresh."
      else
        say "Kimi has no documented non-interactive account-status command. Use /usage for verification."
      fi
      ;;
    opencode)
      "$bin" auth list || rc=$?
      ;;
    command-code)
      "$bin" status --json || "$bin" status || rc=$?
      ;;
    cline)
      say "Cline does not document a universal read-only auth-status command across all providers."
      say "Configured provider health is checked by its native wizard and by the provider's first request."
      if "$bin" doctor --help >/dev/null 2>&1; then
        info "Cline doctor is available: run 'cline doctor' for local diagnostics."
      fi
      ;;
    grok)
      if "$bin" models >/dev/null 2>&1; then
        "$bin" models | head -n 30
        ok "Grok returned the available model list."
      else
        rc=$?
        warn "Grok could not list models; run 'grok login' (or 'grok login --device-auth') and retry."
      fi
      print_env_presence XAI_API_KEY
      ;;
    cursor)
      "$bin" status || rc=$?
      print_env_presence CURSOR_API_KEY
      ;;
    kilo)
      "$bin" auth list || rc=$?
      say "A successful run of 'kilo models' is the safe end-to-end check for a working provider."
      ;;
    perplexity)
      # pplx reports failures as JSON on stdout at exit 0, so check the
      # credential surface instead of probing `search` (it bills API calls).
      if [[ -f ${XDG_CONFIG_HOME:-$HOME/.config}/perplexity/credentials.json ]]; then
        ok "Stored API key found in the Perplexity config dir (\$XDG_CONFIG_HOME or ~/.config)."
      else
        say "No stored key under the Perplexity config dir (\$XDG_CONFIG_HOME or ~/.config)."
      fi
      ;;
    perplexity-agent)
      say "Perplexity has no documented non-interactive auth-status command; its TUI /auth panel is the check."
      print_env_presence PERPLEXITY_API_KEY
      ;;
    copilot)
      # No non-interactive auth-status command; check the credential surface.
      if [[ -f $HOME/.copilot/config.json ]]; then
        ok "Copilot config found at ~/.copilot/config.json (stored login or credential-store fallback)."
      else
        say "No ~/.copilot/config.json — a credential-store login may still exist; 'copilot -p' is the live check."
      fi
      print_env_presence COPILOT_GITHUB_TOKEN
      print_env_presence GH_TOKEN
      print_env_presence GITHUB_TOKEN
      ;;
    devin)
      "$bin" auth status || { rc=$?; warn "Devin is not authenticated; run 'devin auth login' (or --force-manual-token-flow headless), then retry."; }
      ;;
    muse)
      # MUSE_NO_AUTO_UPDATE keeps the probe from downloading or signing in.
      if MUSE_NO_AUTO_UPDATE=1 "$bin" usage --json >/dev/null 2>&1; then
        ok "Muse answered an authenticated usage query (no model turn spent)."
      else
        rc=$?
        warn "Muse could not answer a usage query; run 'muse login' (approve the code on any device) or export META_API_KEY, then retry."
      fi
      print_env_presence META_API_KEY
      ;;
    genie)
      # `databricks auth env` prints access tokens. `auth profiles` does not.
      local dbx
      dbx=$(native_bin databricks 2>/dev/null || true)
      if [[ -n $dbx ]] && "$dbx" auth profiles >/dev/null 2>&1; then
        ok "Databricks CLI answered auth profiles. Genie uses the profile you select at startup."
      else
        rc=1
        warn "No Databricks CLI profile visible. Run 'databricks auth login --host <workspace-url> --profile <name> --use-device-code', then retry."
      fi
      ;;
  esac

  if (( rc != 0 )); then warn "$label authentication verification did not succeed (exit $rc)."; fi
  return "$rc"
}

open_url() {
  local url=$1
  (( OPEN_DASHBOARDS )) || return 0
  if have open; then open "$url" >/dev/null 2>&1 &
  elif have xdg-open; then xdg-open "$url" >/dev/null 2>&1 &
  elif have wslview; then wslview "$url" >/dev/null 2>&1 &
  else warn "No supported browser opener found. Open manually: $url"; return 1
  fi
  ok "Opened: $url"
}

quota_tui() {
  local agent=$1 command=$2 label bin
  label=$(agent_label "$agent")
  bin=$(installed_or_skip "$agent") || return 0
  if (( INTERACTIVE_QUOTA )); then
    launch_tui_instruction "$label" "$bin" "$command"
  else
    say "Run: $bin"
    say "Then enter: $command"
    say "Tip: add --interactive-quota to let this script launch the TUI."
  fi
}

quota_agent() {
  local agent=$1 label bin
  label=$(agent_label "$agent")
  section "Quota/usage: $label"
  bin=$(resolve_bin "$agent")
  if [[ -z $bin ]]; then
    warn "$label is not installed; quota cannot be checked yet."
    return 0
  fi

  case "$agent" in
    codex)
      say "ChatGPT-plan usage: Codex exposes account/session status in the interactive /status panel."
      quota_tui "$agent" "/status"
      say "ChatGPT Codex: $URL_CODEX_USAGE"
      say "API-key billing/usage (only if you use OPENAI_API_KEY): $URL_OPENAI_API_USAGE"
      open_url "$URL_CODEX_USAGE" || true
      ;;
    claude)
      say "Claude Code exposes plan/session limits in its read-only /usage panel."
      quota_tui "$agent" "/usage"
      say "Claude usage page: $URL_CLAUDE_USAGE"
      open_url "$URL_CLAUDE_USAGE" || true
      ;;
    antigravity)
      say "Antigravity /usage (alias /quota) refreshes backend quotas and shows remaining requests/tokens per model."
      quota_tui "$agent" "/usage"
      ;;
    kimi)
      say "Kimi /usage shows token usage, context consumption, and quota information."
      quota_tui "$agent" "/usage"
      say "Kimi Code console: $URL_KIMI_USAGE"
      open_url "$URL_KIMI_USAGE" || true
      ;;
    opencode)
      say "OpenCode is provider-agnostic, so it has no single universal remaining-quota value."
      say "Authenticated providers:"
      "$bin" auth list || true
      say "For OpenCode Models/account billing: $URL_OPENCODE_AUTH"
      say "For any other provider, use that provider's own usage dashboard."
      open_url "$URL_OPENCODE_AUTH" || true
      ;;
    command-code)
      say "Command Code /usage displays credits, plan, and usage metrics."
      quota_tui "$agent" "/usage"
      say "Command Code Studio: $URL_COMMAND_CODE_STUDIO"
      open_url "$URL_COMMAND_CODE_STUDIO" || true
      ;;
    cline)
      say "Cline can use Cline credits, ClinePass, BYOK cloud providers, or local models."
      say "There is no universal CLI quota across those providers; check the provider selected by 'cline auth'."
      say "Cline account: $URL_CLINE_ACCOUNT"
      say "Cline provider documentation: ${URL_CLINE_DOCS}getting-started/cline-provider"
      open_url "$URL_CLINE_ACCOUNT" || true
      ;;
    grok)
      say "Grok Build does not document a standalone remaining-quota CLI command."
      say "Opening its documented agent dashboard command (when requested) and printing the xAI console URL."
      if (( OPEN_DASHBOARDS )); then "$bin" dashboard >/dev/null 2>&1 || open_url "$URL_XAI_CONSOLE" || true; fi
      say "xAI API usage/billing: $URL_XAI_CONSOLE"
      ;;
    cursor)
      say "Cursor CLI documents auth status but not a standalone remaining-quota command."
      "$bin" status || true
      say "Cursor account/usage dashboard: $URL_CURSOR_DASHBOARD"
      open_url "$URL_CURSOR_DASHBOARD" || true
      ;;
    kilo)
      say "Kilo usage depends on the configured provider: Kilo Gateway credits, or your own provider keys (billed by that provider)."
      say "Kilo credits balance, purchases, and usage: $URL_KILO_USAGE"
      say "Kilo Gateway billing model: ${URL_KILO_DOCS}/gateway/usage-and-billing"
      open_url "$URL_KILO_USAGE" || true
      ;;
    perplexity)
      say "pplx calls the Perplexity Search API on a per-request API key — there is no plan quota panel."
      say "API key usage/billing: $URL_PPLX_API_ACCOUNT"
      open_url "$URL_PPLX_API_ACCOUNT" || true
      ;;
    perplexity-agent)
      say "Perplexity /stats shows token and request usage for the session; plan billing lives on the web."
      quota_tui "$agent" "/stats"
      say "Perplexity API keys/usage: $URL_PERPLEXITY_AGENT_USAGE"
      open_url "$URL_PERPLEXITY_AGENT_USAGE" || true
      ;;
    copilot)
      say "Copilot is plan-based — premium-request usage lives on GitHub, not in the CLI."
      say "GitHub Copilot usage/features: $URL_COPILOT_USAGE"
      say "metewright 'copilot-internal-user-probe' reads plan/quota from api.github.com/copilot_internal/user."
      open_url "$URL_COPILOT_USAGE" || true
      ;;
    muse)
      say "Muse reports its subscription allowance directly (no model turn spent):"
      MUSE_NO_AUTO_UPDATE=1 "$bin" usage || true
      ;;
    genie)
      say "Genie Code CLI shares Genie pay-as-you-go billing and the free monthly Genie allowance."
      say "Usage lands in system.billing.usage with usage_metadata.genie.surface = GENIE_CODE_CLI."
      say "Budgets and cost controls: $URL_GENIE_BUDGETS"
      say "CLI reference: $URL_GENIE_DOCS"
      open_url "$URL_GENIE_BUDGETS" || true
      ;;
  esac
}

print_sources() {
  cat <<EOF
Official references used by this script:
  Codex CLI:          $URL_CODEX_DOCS
  Claude Code:        $URL_CLAUDE_DOCS
  Antigravity CLI:    $URL_ANTIGRAVITY_DOCS
  Kimi Code CLI:      $URL_KIMI_DOCS
  OpenCode:           $URL_OPENCODE_DOCS
  Command Code:       $URL_COMMAND_CODE_DOCS
  Cline CLI:          $URL_CLINE_DOCS
  Grok Build CLI:     $URL_GROK_DOCS
  Cursor CLI:         $URL_CURSOR_DOCS
  Kilo Code CLI:      $URL_KILO_DOCS
  Perplexity pplx:    $URL_PPLX_DOCS
  Perplexity CLI:     $URL_PERPLEXITY_AGENT_DOCS
  GitHub Copilot CLI: $URL_COPILOT_DOCS
  Muse Code:         $URL_MUSE_LAUNCHER (self-updating launcher; run `muse --help`)
  Genie Code CLI:    $URL_GENIE_DOCS (install: $URL_GENIE_INSTALL; budgets: $URL_GENIE_BUDGETS)
EOF
}

run_for_agents() {
  local function_name=$1 agent
  for agent in "${SELECTED_AGENTS[@]}"; do
    if ! "$function_name" "$agent"; then
      FAILURES=$((FAILURES + 1))
    fi
  done
}

doctor() {
  section "Environment"
  say "OS: $(uname -s 2>/dev/null || echo unknown)"
  say "Architecture: $(uname -m 2>/dev/null || echo unknown)"
  say "Shell: ${SHELL:-unknown}"
  say "PATH includes ~/.local/bin: $(case ":$PATH:" in *":$HOME/.local/bin:"*) echo yes;; *) echo no;; esac)"
  have curl && ok "curl: $(curl --version | head -n 1)" || warn "curl not found"
  have node && ok "Node.js: $(node --version)" || warn "Node.js not found (needed by Command Code, Cline, and Kilo)"
  have npm && ok "npm: $(npm --version)" || warn "npm not found (needed by Command Code, Cline, and Kilo)"
  run_for_agents safe_version
  run_for_agents verify_auth_agent
}

# Parse action and options.
if [[ $# -gt 0 && ${1:-} != -* ]]; then
  ACTION=$1
  shift
fi
while [[ $# -gt 0 ]]; do
  case "$1" in
    --agents)
      [[ $# -ge 2 ]] || { err "--agents requires a value"; exit 2; }
      SELECTED_CSV=$2; shift 2 ;;
    --agents=*) SELECTED_CSV=${1#*=}; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    --force) FORCE_INSTALL=1; shift ;;
    --interactive-quota) INTERACTIVE_QUOTA=1; shift ;;
    --open-dashboards) OPEN_DASHBOARDS=1; shift ;;
    --no-open) OPEN_DASHBOARDS=0; shift ;;
    --device-auth|--headless-auth) DEVICE_AUTH=1; shift ;;
    --browser-auth) DEVICE_AUTH=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) err "Unknown option: $1"; usage; exit 2 ;;
  esac
done

case "$ACTION" in
  all|install|auth|verify|quota|doctor|list|sources|help) ;;
  *) err "Unknown action: $ACTION"; usage; exit 2 ;;
esac

parse_selected_agents

if [[ ($ACTION == auth || $ACTION == all) && $DEVICE_AUTH == 0 && (-n ${SSH_CONNECTION:-} || -n ${SSH_TTY:-}) ]]; then
  info "SSH session detected: use --device-auth for browserless device/manual authentication flows."
fi

case "$ACTION" in
  help) usage ;;
  list)
    for agent in "${ALL_AGENTS[@]}"; do printf '%-15s %s\n' "$agent" "$(agent_label "$agent")"; done
    ;;
  sources) print_sources ;;
  install) run_for_agents install_agent ;;
  auth) run_for_agents auth_agent ;;
  verify) run_for_agents verify_auth_agent ;;
  quota) run_for_agents quota_agent ;;
  doctor) doctor ;;
  all)
    section "Security notice"
    say "Authentication stays inside each vendor's official CLI/browser flow."
    say "This script never accepts or stores credentials."
    run_for_agents install_agent
    run_for_agents auth_agent
    run_for_agents verify_auth_agent
    run_for_agents quota_agent
    ;;
esac

section "Finished"
if (( FAILURES > 0 )); then
  warn "$FAILURES selected step(s) reported a failure. Review the messages above."
  exit 1
fi
ok "Completed action '$ACTION' for ${#SELECTED_AGENTS[@]} agent(s)."
