#!/usr/bin/env bash
((BASH_VERSINFO[0] >= 5)) || { echo "✗ $0 requires Bash >= 5, not $BASH_VERSION. Fix: brew install bash; open a fresh shell and rerun repository setup." >&2; exit 1; }
set -euo pipefail
# Builtins only until gate_refuse_mise_shims: nothing found on PATH, git included, runs before it, and
# loading gate-lib runs nothing.
here="${BASH_SOURCE[0]}"
[[ "$here" == */* ]] || here="./$here"
root="$(CDPATH='' cd -- "${here%/*}/.." && pwd -P)"
cd "$root"
# A fresh Linux cloud image may not have the public tool manager. Install only
# this pinned, checksum-verified upstream binary; never pipe a remote script to a shell.
install_public_mise() (
  existing="$(command -v mise 2>/dev/null || true)"
  if [[ -n "$existing" && -x "$existing" ]]; then
    "$existing" --version >/dev/null
    exit 0
  fi
  local_version=2026.9.12
  destination='/usr/local/bin/mise'
  case "$(uname -s) $(uname -m)" in
    'Linux x86_64') asset="mise-v${local_version}-linux-x64"; expected=e79ae57945034903aee8aa2ea66b4c7ca9cd4f4edd5a8a78a589cbae6d0f428a ;;
    'Linux aarch64' | 'Linux arm64') asset="mise-v${local_version}-linux-arm64"; expected=f344c6961190ed2f68e595ed7cb4f03c36c17812bd608886bec799a3082180ff ;;
    *) echo 'Install mise on this host, then rerun repository setup. See docs/development.md.' >&2; exit 1 ;;
  esac
  [[ ! -e "$destination" && ! -L "$destination" ]] || { echo 'A mise destination already exists outside PATH; inspect it before setup.' >&2; exit 1; }
  scratch="$(mktemp -d)"
  trap 'rm -rf "$scratch"' EXIT
  curl --fail --silent --show-error --location --retry 3 --connect-timeout 10 --max-time 120 --retry-max-time 360 \
    "https://github.com/jdx/mise/releases/download/v${local_version}/${asset}" -o "$scratch/mise"
  bash "$root/scripts/repo-python.sh" -c \
    'import hashlib, pathlib, sys; actual = hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest(); sys.exit(0 if actual == sys.argv[2] else "Downloaded mise checksum does not match the repository pin")' \
    "$scratch/mise" "$expected"
  chmod 0755 "$scratch/mise"
  "$scratch/mise" --version >/dev/null
  if [[ -w "$(dirname "$destination")" ]]; then
    install -m 0755 "$scratch/mise" "$destination"
  else
    sudo -n install -m 0755 "$scratch/mise" "$destination"
  fi
  command -v mise >/dev/null || { echo 'mise was installed in /usr/local/bin; put that directory on PATH before retrying setup.' >&2; exit 1; }
)

# mise runs only here, at install time. Every mise call that loads a config writes
# $MISE_STATE_DIR/tracked-configs, so hooks, gates and scripts never call it: they run each tool from
# the install directory recorded below (gate_use_pinned_tools in gate/gate-lib.sh).
# A tool's name and version come from .mise.toml and mise.lock, which a pull request can change, so
# every line setup prints names them escaped: TOML strings can hold C1 controls such as U+009B (CSI).
pin_label() { # <tool> <version>
  printf '%q@%q' "$1" "$2"
}

record_pinned_tools() (
  local platform tool version label paths dir found installs own fix dir_fix
  local -a tools listed recorded=() dirs=()
  local -A seen=()
  case "$(uname -s) $(uname -m)" in
    'Linux x86_64') platform=linux-x64 ;;
    'Linux aarch64' | 'Linux arm64') platform=linux-arm64 ;;
    'Darwin arm64') platform=macos-arm64 ;;
    *) echo "✗ setup has no mise.lock platform for $(uname -s) $(uname -m). Fix: run setup on linux-x64, linux-arm64 or macos-arm64; to support $(uname -s) $(uname -m), add it to this case in scripts/setup-agent-environment.sh, to lockfile_platforms in .mise.toml (then mise lock) and to gate__verify_gitleaks_bin's GATE_GITLEAKS_BIN_SHA256_* hashes" >&2; exit 1 ;;
  esac
  # Every tool .mise.toml names, bare or quoted, from its [tools] table.
  mapfile -t tools < <(awk '
    /^\[/ { inside = ($0 == "[tools]"); next }
    inside && match($0, /^("[^"]+"|[A-Za-z0-9_.:\/-]+)[ \t]*=/) {
      key = substr($0, 1, RLENGTH); sub(/[ \t]*=$/, "", key); gsub(/"/, "", key); print key
    }' .mise.toml)
  ((${#tools[@]} > 0)) || {
    printf '✗ .mise.toml names no tools. Fix: list each pinned tool as name = "version" under a [tools] header in .mise.toml (git -C %q diff -- .mise.toml shows local edits)\n' "$root" >&2
    exit 1
  }
  # mise's own data directory: MISE_DATA_DIR, else under XDG_DATA_HOME, else ~/.local/share. Each tool's
  # version root under it is what mise install --locked reinstalls once deleted.
  installs="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/installs"
  for tool in "${tools[@]}"; do
    # A tool with no lock entry fails here; one without this platform's build was not installed.
    version="$(gate__locked_version "$root" "$tool")"
    label="$(pin_label "$tool" "$version")"
    if ! grep -qxF -e "[tools.$tool.\"platforms.$platform\"]" -e "[tools.\"$tool\".\"platforms.$platform\"]" mise.lock; then
      printf '• %q %q: mise.lock has no %s build; not installed on this host\n' "$tool" "$version" "$platform"
      continue
    fi
    # A bare name resolves through .mise.toml and the lock (locked = true refuses an exact
    # version the lock records only under a shorter specifier). The version check below still
    # requires the exact mise.lock version.
    paths="$(mise bin-paths "$tool")"
    mapfile -t listed <<<"$paths"
    # The fix for a broken install: delete its version root so the next setup reinstalls it, but only
    # when every directory mise listed is inside that root; otherwise deleting it would not help. A root
    # that is a link (mise link) points at an install outside mise: remove the link, never its target.
    own="$installs/$tool/$version"
    if [[ -L "$own" ]]; then
      printf -v fix 'Fix: remove the link %q (not its target), then rerun bash scripts/setup-agent-environment.sh' "$own"
    else
      printf -v fix 'Fix: delete %q, then rerun bash scripts/setup-agent-environment.sh, which reinstalls it' "$own"
    fi
    for dir in "${listed[@]}"; do
      [[ "$dir" == "$own" || "$dir" == "$own"/* ]] && continue
      printf -v fix "Fix: mise listed a directory outside %q's install directory %q; make MISE_DATA_DIR (or XDG_DATA_HOME) name the data directory mise installs into, then rerun bash scripts/setup-agent-environment.sh" "$tool" "$own"
      break
    done
    # gitleaks is also checked against gate-lib's release and binary hashes: when the pin has drifted from
    # them, a reinstall brings back the same binary, so that drift is the first thing to fix.
    if [[ "$tool" == gitleaks ]]; then
      fix="Fix: first make the gitleaks pin in .mise.toml and mise.lock agree with GATE_GITLEAKS_VERSION and its GATE_GITLEAKS_BIN_SHA256_* hashes in gate/gate-lib.sh; if they already agree, ${fix#Fix: }"
    fi
    found=""
    for dir in "${listed[@]}"; do
      # A missing absolute bin directory is a broken install, which a reinstall repairs. A relative
      # one, existing or not, comes from a relative MISE_DATA_DIR, which a reinstall would recreate
      # just as relative (so a delete Fix would loop); it, a name PATH cannot carry and a shims
      # directory are all fixed in the data directory.
      if [[ "$dir" == /* && ! -d "$dir" ]]; then
        dir_fix="$fix"
      else
        dir_fix="Fix: point MISE_DATA_DIR at a plain absolute directory that is not a shims directory, then rerun bash scripts/setup-agent-environment.sh"
      fi
      gate__check_pinned_dir "$dir" "($label, as mise bin-paths printed it). $dir_fix" || exit 1
      [[ ! -x "$dir/$tool" ]] || found="$dir/$tool"
      [[ -n "${seen[$dir]:-}" ]] || { seen[$dir]=1; dirs+=("$dir"); }
    done
    [[ -n "$found" ]] || {
      printf '✗ no executable %q in the %s install directories:' "$tool" "$label" >&2
      printf ' %q' "${listed[@]}" >&2
      printf '. %s\n' "$fix" >&2
      exit 1
    }
    gate__require_locked_version "$root" "$tool" "$found" "(the $label install). $fix" || exit 1
    recorded+=("$tool")
  done
  # An empty record would put nothing first on PATH while setup reported success.
  ((${#dirs[@]} > 0)) || { echo "✗ no pinned tool in mise.lock has a $platform build, so there is nothing to record. Fix: add $platform to lockfile_platforms in .mise.toml, run 'mise lock', then rerun setup" >&2; exit 1; }
  # Each tool checked above in its own directory must also be the one the gate finds with the whole
  # record first on PATH; setup refuses, and removes, a record the gate would refuse. Rerunning setup
  # over the same install directories would refuse again, and deleting one would reinstall the same
  # release with the same stray command, so the fix names the command, not setup alone.
  gate_record_pinned_tools "$root" "(recorded by repository setup). Fix: the command the reason above names sits in another pinned tool's install directory, ahead of its own; remove that command from it, or drop the tool that ships it from .mise.toml, then rerun bash scripts/setup-agent-environment.sh" "${recorded[@]}" -- "${dirs[@]}" || exit 1
)

# shellcheck source=/dev/null
source gate/gate-lib.sh
# The gate refuses a shims directory on PATH, by name or as the same directory as mise's own; stop
# before running anything else, hooks included.
gate_refuse_mise_shims
# Git runs the tracked hooks from each checkout. A worktree-scoped value (Claude desktop writes the
# primary's, made absolute) is set to the same relative path.
git config --local core.hooksPath .git-hooks
while IFS= read -r line; do
  [[ "$line" == worktree\ * ]] || continue
  worktree="${line#worktree }"
  scoped="$(git -C "$worktree" config --show-scope --get core.hooksPath 2>/dev/null)" || continue
  [[ "$scoped" != worktree$'\t'* ]] || git -C "$worktree" config --worktree core.hooksPath .git-hooks
done < <(git worktree list --porcelain)
install_public_mise
mise trust "$root/.mise.toml"
mise install --locked
record_pinned_tools
# From here on, setup runs the tools as everything else does: from the record, never through mise.
ROOT="$root" gate_use_pinned_tools || exit 1
pinned_path="$GATE_PINNED_PATH"
if [[ -f package-lock.json ]]; then
  npm ci
fi
if [[ -x node_modules/.bin/playwright ]]; then
  node_modules/.bin/playwright install chromium
fi
hooks_path="$(git config --local --get core.hooksPath || true)"
[[ "$hooks_path" == .git-hooks ]] || { printf '✗ core.hooksPath is %q after the installs, not .git-hooks: a lifecycle script changed it. Fix: remove that script, then rerun bash scripts/setup-agent-environment.sh\n' "$hooks_path" >&2; exit 1; }
# Each new shell needs the pinned tools first on PATH: no shims directory, no mise call.
# shellcheck disable=SC2016  # $PATH expands when the line runs, not here
env_line="$(printf 'case ":$PATH:" in *":%s:"*) ;; *) export PATH="%s:$PATH" ;; esac' "$pinned_path" "$pinned_path")"
if [[ -n "${CLAUDE_ENV_FILE:-}" ]] && ! grep -qxF -e "$env_line" "$CLAUDE_ENV_FILE" 2>/dev/null; then
  printf '%s\n' "$env_line" >>"$CLAUDE_ENV_FILE"
  echo "Appended the pinned-tools PATH line to $CLAUDE_ENV_FILE."
fi
echo 'Repository environment ready; no private configuration repository is required.'
echo 'Put the pinned tools first on PATH in each new shell:'
# shellcheck disable=SC2016  # the printed line keeps $PATH for the shell that runs it
printf 'export PATH="%s:$PATH"\n' "$pinned_path"
