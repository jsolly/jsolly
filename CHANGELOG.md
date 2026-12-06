# Changelog

## 2026-12-06

- `scripts/check-mise-installs.sh` checks each install directory before it runs the tool in it, so a directory name holding a control character is refused before Bash can print it raw for a tool it cannot execute. Pinned-tools refusals print the paths and PATH entries they name escaped (`printf %q`): install directories, refused tool paths and version reports, `~` and shims PATH entries, the record and its directory, and the checkout root. Every pinned-tools refusal now ends with a concrete `Fix:` for where it runs. CI's check never names setup: a directory refusal names `MISE_DATA_DIR`, a wrong or failed version names a moved pin or a replaced release, gitleaks names its pins and binary hashes, and only a missing PATH entry names the mise-action step's `install_args`. Setup names the exact version directory to delete, the link to remove (never its target) when that directory is a link, or deletes nothing when mise listed a directory outside it, and its platform refusal names the platform list in setup itself. A removed record names the stray command in each context. `gate_record_pinned_tools` refuses a call without a root, a hint of the form `(context). Fix: …`, a tool, `--` and a directory, and `gate_write_pinned_tools_record` one without a root and a directory, before recording anything, and the internal hint-taking `gate__use_pinned_tools` refuses a first argument that is neither empty nor such a hint, so a tool name or directory cannot pass as the hint. Setup's gitleaks refusal names drift between the pin and gate-lib's release hashes before any reinstall, and a missing or invalid gitleaks hash is to be taken from the checksum-verified official release archive, never from a binary on this machine. Tests assert the `Fix:` on each refusal path.

## 2026-12-05

- Run mise only in `scripts/setup-agent-environment.sh` (`mise install --locked`). Setup refuses mise shims and `~` PATH entries, records each pinned tool's install directory under the Git common directory and prints one `export PATH=…` line. The pre-commit gate, the pre-push gitleaks scan, the security scanner and the uv npm scripts (through `gate/run-pinned.sh`) run tools from that record and refuse shims, a missing record or a wrong version. CI and Security install with mise-action without shims or cache, clear the `MISE_GITHUB_TOKEN` it exports in the next step, then check the installs with `scripts/check-mise-installs.sh`. The range secrets scan reads its gitleaks release from `mise.lock`. `.nvmrc`, `gate_require_node` and the scanner's own version checks are gone; `.mise.toml` and `mise.lock` are the only tool pins. A guard test fails on new runtime mise use.

## 2026-11-22

- Remove the `auto-merge.yml` workflow, its `AUTO_MERGE_TOKEN` use and its probe note. Each agent now arms native squash auto-merge on its own reviewed pull request, and GitHub merges it on green `ci` and `security`.

## 2026-11-17

- Run all six math compatibility scenarios through the existing Vitest suite and remove the separate Node test runner and gate step. Bound bootstrap downloads and test timeout refusal.
