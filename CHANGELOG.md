# Changelog

## 2026-12-05

- Run mise only in `scripts/setup-agent-environment.sh` (`mise install --locked`). Setup refuses mise shims and `~` PATH entries, records each pinned tool's install directory under the Git common directory and prints one `export PATH=…` line. The pre-commit gate, the pre-push gitleaks scan, the security scanner and the uv npm scripts (through `gate/run-pinned.sh`) run tools from that record and refuse shims, a missing record or a wrong version. CI and Security install with mise-action without shims or cache, clear the `MISE_GITHUB_TOKEN` it exports in the next step, then check the installs with `scripts/check-mise-installs.sh`. The range secrets scan reads its gitleaks release from `mise.lock`. `.nvmrc`, `gate_require_node` and the scanner's own version checks are gone; `.mise.toml` and `mise.lock` are the only tool pins. A guard test fails on new runtime mise use.

## 2026-11-22

- Remove the `auto-merge.yml` workflow, its `AUTO_MERGE_TOKEN` use and its probe note. Each agent now arms native squash auto-merge on its own reviewed pull request, and GitHub merges it on green `ci` and `security`.

## 2026-11-17

- Run all six math compatibility scenarios through the existing Vitest suite and remove the separate Node test runner and gate step. Bound bootstrap downloads and test timeout refusal.
