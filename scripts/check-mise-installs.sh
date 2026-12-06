#!/usr/bin/env bash
((BASH_VERSINFO[0] >= 5)) || { echo "✗ $0 requires Bash >= 5, not $BASH_VERSION. Fix: brew install bash; open a fresh shell and rerun repository setup." >&2; exit 1; }
# CI runs this after each mise-action step and its token clear, with that step's install_args. The step
# adds each tool's install directory to PATH (export_path) and no shims (add_shims_to_path: false);
# this proves every named tool is installed in its own directory under the version manager's installs
# directory at exactly its mise.lock version, not a shim or a tool the runner image preinstalls. Any
# other result fails the job.
# It then records those install directories in the pinned-tools record and checks the record as the
# gate will, as repository setup does locally, so the job's npm scripts and scans run them through
# gate_use_pinned_tools like any clone.
#   check-mise-installs.sh <tool>…   mise.lock names: node, uv, gitleaks, osv-scanner
set -euo pipefail
here="${BASH_SOURCE[0]}"
[[ "$here" == */* ]] || here="./$here"
ROOT="$(CDPATH='' cd -- "${here%/*}/.." && pwd -P)"
cd "$ROOT"
(($# > 0)) || { echo "usage: check-mise-installs.sh <tool>…" >&2; exit 2; }
# shellcheck source=/dev/null
source "$ROOT/gate/gate-lib.sh"
# Repository setup does not run in CI, so no refusal below names it: each ends with a fix for the job.
gate_refuse_mise_shims "Fix: set add_shims_to_path: false on the job's mise-action step and drop any earlier step that puts a shims directory on PATH." || exit 1

# The version manager's own default data directory: MISE_DATA_DIR, else under XDG_DATA_HOME, else ~/.local/share.
installs="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/installs"
# Each refusal names the cause it can have in CI. The workflow guard test already holds every
# mise-action step to its install_args, add_shims_to_path: false and cache: false, so only a missing
# PATH entry is fixed there.
step="(installed by this job's mise-action step)"
locked_fix="Fix: give each checked tool exactly one entry in mise.lock: edit its pin in .mise.toml, regenerate mise.lock from it and commit both files"
dir_fix="$step. Fix: give the job a MISE_DATA_DIR that is a plain absolute directory with no control, colon or other PATH-breaking character, then rerun this job"
version_fix="$step. Fix: if .mise.toml or mise.lock moved this tool's pin, rerun this job; otherwise the installed release is not the locked one: find which earlier step replaced it"
# gitleaks' bytes are also checked against gate-lib's hashes for GATE_GITLEAKS_VERSION.
gitleaks_fix="$step. Fix: keep gitleaks' pin in .mise.toml and mise.lock in step with GATE_GITLEAKS_VERSION and its GATE_GITLEAKS_BIN_SHA256_* hashes in gate/gate-lib.sh; if they already agree, treat this binary as untrusted and find which earlier step replaced it"
# A record the gate would refuse: each tool passed in its own directory, so another directory recorded
# ahead of it holds a command of the same name.
record_fix="(recorded by this job's check). Fix: keep each tool only in its own install directory: no earlier step may add a command to another tool's install directory on mise-action's PATH"
IFS=: read -r -d '' -a entries < <(printf '%s\0' "$PATH") || true
failed=0
dirs=()
declare -A seen=()
for tool in "$@"; do
  want="$(gate__locked_version "$ROOT" "$tool" "$locked_fix")" || { failed=1; continue; }
  own="$installs/$tool/$want"
  # The first PATH entry inside this tool's own install directory that holds its command. `type -P`
  # could answer from another tool's directory first.
  dir=""
  for entry in "${entries[@]}"; do
    if [[ ("$entry" == "$own" || "$entry" == "$own"/*) && -f "$entry/$tool" && -x "$entry/$tool" ]]; then
      dir="$entry"
      break
    fi
  done
  [[ -n "$dir" ]] || {
    # The locked version comes from mise.lock, which a pull request can change, so it prints escaped.
    printf "✗ %s: no PATH entry inside the %s %q install directory %q holds it after mise-action installed it. Fix: add %s to the install_args of the job's mise-action step before this check, with add_shims_to_path: false\n" \
      "$tool" "$tool" "$want" "$own" "$tool" >&2
    failed=1
    continue
  }
  # The directory is checked before anything in it runs: Bash names a command it cannot execute raw.
  gate__check_pinned_dir "$dir" "$dir_fix" || { failed=1; continue; }
  fix="$version_fix"
  [[ "$tool" != gitleaks ]] || fix="$gitleaks_fix"
  gate__require_locked_version "$ROOT" "$tool" "$dir/$tool" "$fix" || { failed=1; continue; }
  [[ -n "${seen[$dir]:-}" ]] || { seen[$dir]=1; dirs+=("$dir"); }
  echo "✓ $tool $want: $dir/$tool"
done
((failed == 0)) || exit 1

gate_record_pinned_tools "$ROOT" "$record_fix" "$@" -- "${dirs[@]}" || exit 1
record="$(gate_pinned_tools_record "$ROOT")"
# With the record first on PATH, each command must now resolve in its own install directory: the
# gate's check above accepts any recorded directory at the locked version.
ROOT="$ROOT" gate__use_pinned_tools "$record_fix"
for tool in "$@"; do
  own="$installs/$tool/$(gate__locked_version "$ROOT" "$tool")"
  bin="$(type -P "$tool")" || bin=""
  if [[ "$bin" != "$own"/* ]]; then
    rm -f -- "$record"
    printf "✗ %s resolves to %q with the record first on PATH, not to the %s install in %q; removed the record. Fix: keep %s only in its own install directory: no earlier step may add a %s to another tool's install directory on mise-action's PATH\n" \
      "$tool" "${bin:-nothing}" "$tool" "$own" "$tool" "$tool" >&2
    exit 1
  fi
done
echo "✓ recorded the pinned tools in $record"
