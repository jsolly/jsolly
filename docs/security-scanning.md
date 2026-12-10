# Repository security checks

Secrets and known-bad code are stopped at four points. Each scan fails closed:
a missing tool, an unreachable rule or advisory service, or any finding exits
non-zero. Git runs the tracked `.git-hooks/pre-commit` and `.git-hooks/pre-push`
from each checkout ([Git hooks](development.md#git-hooks)). The fast checks that
follow the staged scan are in [commit checks](development.md#commit-checks-and-the-full-gate).

| Where | Scans |
| --- | --- |
| Pre-commit | Offline gitleaks on the staged index (`gitleaks git --pre-commit --staged`), from `gate_begin_commit`, then the fast checks. zizmor's workflow check is offline |
| Pre-push | Gitleaks on the outgoing range only. No Semgrep or OSV-Scanner |
| Full local gate (`npm run gate`) | The pre-commit checks, then gitleaks over `refs/remotes/origin/main..HEAD`, Semgrep `p/default` and the OSV-Scanner lockfile scan, then the slow suites. No Checkov: this repository has no CloudFormation. Trivy stays excluded |
| CI | `CI / ci` runs its own gitleaks range, then `npm run gate`, so those three scans run there too. `Security / security` runs `python3 -I gate/security-scan.py ci` (Semgrep `p/default`, the OSV-Scanner lockfile scan and offline zizmor). `ci.yml` has no separate Semgrep step |

Pre-push checks every pushed ref, including commits created with hooks bypassed.
Pinned built-in gitleaks rules are explicit; repository config, ignore files and
inline allow comments cannot suppress findings. Required secret checks refuse a
root `.gitleaksignore`, which the pinned gitleaks loads even with an explicit
ignore-path flag. Only the destination's advertised old commit determines
excluded history. Cached tracking refs may be stale and are never exclusions.
New refs scan their complete reachable history. Deletions send no commits.
Malformed input, scanner failure, non-commit targets and outgoing octopus merges
fail. Git replacement objects cannot hide the actual pushed commits.

Semgrep and OSV-Scanner stay off the commit hook and off pre-push. Both fail
closed when semgrep.dev or api.osv.dev cannot be reached, so a session that
cannot reach those hosts can still commit and push. `npm run gate` and CI run
both scans and fail when a host is unreachable; they never skip the scan. There
are no local push-time reachability probes. Semgrep findings fail through
`--error`; telemetry and version checks are disabled. Its service-managed rules
can change independently of the pinned CLI. Tests are included, repository
ignore files cannot remove targets, and only generated `node_modules` is
explicitly excluded. Parser warnings remain visible and do not establish
complete language coverage. OSV reads `package-lock.json` with an empty external
config and all findings enabled. The full gate's gitleaks range is
`gate_secrets_scan_unpushed`: the same log options as CI's pull-request scan
(`--text --diff-merges=remerge --no-color --no-textconv`), over
`refs/remotes/origin/main..HEAD`. A missing `origin/main` fails closed. This
repository has no inherited risk exceptions.

The same Semgrep and OSV checks run in `Security / security` on PRs and main,
with Dependabot validation deferred until an authorized `ow-ci` label event,
matching the existing CI policy. Every later bot update needs a fresh kick.

The existing `CI / ci` job still runs a gitleaks range before any repository
code, of the history the change adds (on main, since the nearest green push).
The full gate, later in that same job, scans `refs/remotes/origin/main..HEAD`.
No second gitleaks job is added. The job uses SHA-pinned Actions and disabled
persisted checkout credentials. The Security job also uses SHA-pinned Actions,
read-only repository permission, and no AWS credentials. A failed security job
blocks only when GitHub rulesets require it; committing a workflow does not
establish that setting.

## Installation and verification

After review and merge, run the existing
`bash scripts/setup-agent-environment.sh`. Setup points Git at the tracked
hooks and installs the `mise.lock` gitleaks, uv and OSV
([pinned tools](development.md#pinned-tools)). Python scanner versions are pinned
in the trusted runner and resolved through uvx when invoked. Network access is
needed for initial tool resolution, Semgrep rules and OSV advisory queries.
Unavailable tools fail the relevant check. Semgrep and OSV service failures fail
the full local gate and CI.

Run `npm run gate` for the complete local gate, including Semgrep `p/default`,
the OSV-Scanner lockfile scan and the gitleaks range over
`refs/remotes/origin/main..HEAD`. `python3 -I gate/security-scan.py ci` is what
`Security / security` runs: those two scans plus offline zizmor, on a copy of
the tree. The pre-commit hook's gitleaks scan is the staged index. Pre-push and
CI each scan a commit range.

The existing Python suites retain real Git/gitleaks, malformed-input and
staged coverage. New Vitest tests run the tracked
pre-push hook with failing network-tool stand-ins, covering clean updated/new tips,
removed secrets, advertised-history exclusion, and multiple supplied refs.
`npm test` runs those tests; `npm run check:ts` checks their strict TypeScript.

This profile repository has no CFN or CDK. cfn-lint, cdk-nag and Checkov on
`cdk.out` do not apply. Dependabot covers npm and GitHub Actions with a seven-day
proposal cooldown. Socket Free installation and required-check settings remain
human/account acceptance steps; neither is inferred from this configuration.

## Remediation and compatibility

The initial scan found two Semgrep audit matches and five advisories across
three development dependencies. The shipping candidate fixes those findings
without suppressions or accepted vulnerabilities.

The npm policy sets `min-release-age=7`. `.mise.toml` pins Node
26.13.0, which includes npm 11.20.0 and supports that policy. Lockfile installs
remain reproducible; the age policy applies when resolving new package versions.

The README checker now uses an explicit HTTP(S) opener with no file, data or FTP
handler. It validates the initial URL and every redirect, keeping HTTPS-only
production requests and normal certificate verification. Loopback tests enable
HTTP explicitly. Tests cover non-web targets, same-scheme redirects, HTTPS
downgrade prevention and bounded redirect loops.

Markdownlint CLI 0.24.0 supplies patched `markdown-it@15.0.3` and
`smol-toml@1.9.1`. A scoped `markdownlint` override updates its pinned
`re2js` from 2.8.6 to the patched 2.8.7 for GHSA-gg6h-894w-4m9c. Its math extension still declares KaTeX `^0.16.0`, whose latest
release is affected by GHSA-238p-pmpm-9mq7. A scoped override selects
`micromark-extension-math`'s KaTeX 0.18.2, outside that declared range.
`npm test`, included in the complete gate, verifies the actual parent's
resolved KaTeX version, inline and block rendering, malformed input, untrusted
commands, bounded macro expansion and Markdownlint's handling of math tokens.
The override changes development tooling only. Remove it when the parent
supports a patched release directly.
