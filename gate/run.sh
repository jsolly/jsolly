#!/usr/bin/env bash
((BASH_VERSINFO[0] >= 5)) || { echo "✗ $0 requires Bash >= 5, not $BASH_VERSION. Fix: brew install bash; open a fresh shell and rerun repository setup." >&2; exit 1; }
# The repository's checks, in two phases, with the mise.lock tools first on PATH.
#   bash gate/run.sh commit   the fast checks; .git-hooks/pre-commit runs them after its staged scans
#   bash gate/run.sh full     npm run gate (/ship before a push, and CI): the fast checks, then gitleaks
#                             over refs/remotes/origin/main..HEAD, Semgrep p/default, the OSV-Scanner
#                             lockfile scan, and the slow suites. Semgrep and OSV-Scanner stay off
#                             the commit path: both fail closed without their hosts. Every step runs
#                             in CI, and no step runs twice in one run.
set -euo pipefail
here="${BASH_SOURCE[0]}"
[[ "$here" == */* ]] || here="./$here"
root="$(CDPATH='' cd -- "${here%/*}/.." && pwd -P)"
# shellcheck source=/dev/null
source "$root/gate/gate-lib.sh"
phase="${1:-}"
[[ "$phase" == commit || "$phase" == full ]] || { echo "usage: bash gate/run.sh commit|full" >&2; exit 2; }
cd "$root"
gate_use_mise_tools node uv gitleaks

run_step "bash floor" gate_check_bash_floor   # every Bash entrypoint refuses Bash < 5
run_step "workflow security" python3 -I gate/security-scan.py commit
run_step "actionlint" npm run check:actions
run_step "TypeScript tooling" npm run check:ts
[[ "$phase" == full ]] || exit 0

# Semgrep and OSV-Scanner stay off the commit path above: both fail closed without their hosts.
# The range scan is CI's pull-request selection (origin/main..HEAD).
gate_use_mise_tools osv-scanner
run_step "gitleaks (range)" gate_secrets_scan_unpushed
run_step "semgrep" python3 -I gate/security-scan.py semgrep
run_step "osv-scanner" python3 -I gate/security-scan.py osv
# A commit lints Markdown only when it stages some (gate_begin_commit).
run_step "markdown lint" npm run check:md
run_step "repository regressions" npm test
run_step "repository setup" npm run test:python
echo "✓ full gate passed — no deploy (gate-only)."
