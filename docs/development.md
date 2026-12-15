# Development and release

This repository owns its gate, setup, CI and deployment scripts. A separate
configuration repository, private package or global skill installation is not
required. Templates used during migration are examples, not an enforced upstream.

Prerequisites: Git, Bash >= 5 and Python >= 3.11. The repository pins Node
26.13.0 with npm 11.20.0 to enforce its seven-day npm release-age policy. Install mise on non-Linux hosts;
fresh Linux setup provisions a pinned, checksum-verified public mise binary in
`/usr/local/bin`, using noninteractive sudo only when needed. The repository's `.mise.toml`
owns its tool pins, Node included; `mise.lock` records each tool's download URL and checksum per
platform so installs need no GitHub API lookup. Setup runs `mise install --locked`, and `.mise.toml` sets `locked = true`, so a tool missing from `mise.lock` fails with "is not in the lockfile" instead of falling back to that lookup, which proxied cloud sessions refuse. Locked installs work only on the platforms in `lockfile_platforms` in `.mise.toml`; to add a host platform, add it there and rerun `mise lock`. mise also applies locked mode to your global tools when setup runs `mise install --locked` here, so any global tool not recorded in your own `~/.config/mise/mise.lock` fails it, installed or not; add `locked_scopes = ["project"]` under `[settings]` in your own `~/.config/mise/config.toml` to keep it to project tools. To bump a pin, edit `.mise.toml`, run `mise lock` and
commit both files. After `mise lock` and before committing, delete the `provenance.slsa` subtables under `tools.osv-scanner` in `mise.lock`: its Aqua registry entry names no signer, so mise refuses to install from them (seen with mise 2026.9.16 and 2026.10.14). Checksums and URLs still pin the download, and `scripts/test-security-scan.py` fails the gate if the subtables return. Recheck the registry on each osv-scanner bump; if it now names a signer, keep the subtables and remove `test_mise_lock_records_no_slsa_provenance_for_osv_scanner`. On a reviewed fresh `origin/main` checkout run:

```bash
bash scripts/setup-agent-environment.sh
```

Setup points Git at the tracked hooks, provisions the [pinned tools](#pinned-tools)
and lockfile dependencies, and installs pinned Chromium when this repo uses
Playwright. It ends by printing the line that puts mise's shims on PATH. Run it in
each new shell, or activate mise in your shell profile; setup also appends it to
`$CLAUDE_ENV_FILE` when that is set. Then run the full gate:

```bash
npm run gate
```

Use the repository's README and AGENTS.md for its build, test and deployment
commands. A missing prerequisite is a failed setup; report it rather than claiming
that the gate ran. No setup command deploys the application or infrastructure.

## Pinned tools

`.mise.toml` and `mise.lock` pin Node, uv and OSV-Scanner. Setup runs
`mise install --locked`. The hooks and `gate/run.sh` call `gate_use_mise_tools`
in `gate/gate-lib.sh`: it puts each named tool's install directory
(`mise bin-paths`) first on PATH, so test fixtures in other directories run the
same versions. It fails, naming setup as the fix, when mise is not on PATH or
the tree's `.mise.toml` does not pin a named tool installed at its `mise.lock`
version; it never falls back to another copy on PATH. It trusts the gated
tree's `.mise.toml` for those calls, so a new linked worktree needs no
`mise trust`. Interactive shells get the tools from mise's shims or activation.

Gitleaks is pinned in `scripts/gitleaks.sh` instead, so the secret scans need no
mise and a fresh cloud session can push through the real pre-push hook. The script
prints the path of the pinned release, downloading it on first use from its fixed
GitHub release URL (no API lookup), checking its SHA-256 for this platform and
caching it under `$XDG_CACHE_HOME/pinned-gitleaks` (default
`~/.cache/pinned-gitleaks`). `gate_gitleaks_scan` in
`gate/gate-lib.sh` runs only that binary, never another gitleaks on PATH, and
fails when it cannot be fetched or verified. Setup fetches it once so a blocked
download shows there. The script started as a byte copy of the dotagents
`new-solly-repo` starter; this repository owns its copy and bumps its version and
checksums there.

CI installs the same pins with `jdx/mise-action`,
`add_shims_to_path: false` and `cache: false`; the action puts each tool's
install directory on PATH. The next step clears any `MISE_GITHUB_TOKEN` the
action left (defence in depth: at the pinned v5.2.7, `persist_github_token`
defaults to false, so the token stays in the action's own process), before any
later step runs repository scripts. mise-action itself evaluates the checked-out
`.mise.toml` while the job token is in that process (on a fork PR, the fork's
file), so no job that runs mise-action has a write scope or `id-token: write`.
The CI job's range secrets scan gets gitleaks from `scripts/gitleaks.sh`, the
same pinned, checksummed release the hooks use; `tests/pinned-gitleaks.test.ts`
checks that the script delivers the pinned version and refuses a download whose
checksum does not match. `tests/ci-mise-action.test.ts` checks that every
mise-action step runs uncached without shims and is followed by the token clear.

## Commit checks and the full gate

`gate/run.sh` holds the checks. `.git-hooks/pre-commit` runs the staged gitleaks
scan, lints Markdown when the commit stages some, then runs `gate/run.sh commit`:
the Bash floor, zizmor, actionlint with ShellCheck and the TypeScript check, a few
seconds in all. A docs-only commit stops after the Markdown lint
(`FLEET_DOC_FAST=0 git commit` runs the checks anyway). `npm run gate` runs
`gate/run.sh full`: the same checks over the whole tree, then gitleaks over
`refs/remotes/origin/main..HEAD`, Semgrep `p/default`, the OSV-Scanner lockfile
scan, the Markdown lint, Vitest and the Python suites. Semgrep and OSV-Scanner
stay off the commit hook and off pre-push: both fail closed when semgrep.dev or
api.osv.dev cannot be reached. `/ship` runs the full gate before a push and CI
runs it on every change, so every step runs in CI. See
[repository security checks](security-scanning.md).

## Git hooks

Local agents are trusted. Setup runs `git config --local core.hooksPath .git-hooks`,
so Git runs `.git-hooks/pre-commit` and `.git-hooks/pre-push` straight from the
working tree, with no snapshot, digest or approval. The path is relative, so each
linked worktree runs its own hooks; setup gives a worktree-scoped `core.hooksPath`
the same value, and fails loudly if a dependency install changed it. Claude desktop
writes the primary's value, made absolute, into each linked worktree
(anthropics/claude-code#88747); `gate_enter_committing_tree` then hands over to the
committing tree's own hook of the same name, so a commit always gates the tree it
commits. A change to a hook or `gate/gate-lib.sh` takes effect on the next
commit, with nothing to approve or reinstall.

Never check out or execute third-party/fork PR code in a trusted clone; review its
diff through GitHub. Do not run its npm lifecycle or setup scripts. Use a separate
disposable environment when execution of untrusted code has been explicitly
authorized.

## Review and integration

Work from fresh main on an isolated branch. Review the actual final diff for bugs,
secrets, security, tests and repository guidelines; use an independent reviewer
for substantial or sensitive changes. Run the required complete local gate before
pushing. Create a same-repository PR; use a draft while approval/work remains.
Merge only when the required CI validates the exact current head. Never push to
the default branch, weaken rulesets, bypass checks or use an admin merge.

The agent that opens a pull request owns it. It opens ready work as non-draft
and, right after the last of opening it, marking it ready, or pushing the final reviewed head, arms native squash auto-merge on the reviewed head
with its own session: `gh pr merge <n> --auto --squash --match-head-commit <sha>`
(dotagents `rules/pr-auto-merge.md`). GitHub merges once the required `ci`
check passes on that head. The merge is attributed to the agent's
account, so the normal `push` workflows run. Hold a pull request by converting
it to a draft or running `gh pr merge --disable-auto`. Dependabot pull requests
are never armed unless John asks. Repository auto-merge stays enabled. Rulesets
are unchanged. Optional personal review skills may help, but they are not
prerequisites for this flow.

Preserve existing code-only Deploy, production-main-only Vercel and opt-in Preview
rules. Never trigger a preview merely to validate this migration. Verify the
intended deployment and exact-release sanity check when the repository requires them.

## Infrastructure and access

This profile repository has no AWS stack, infrastructure checks or deployment.
Setup and gate use public tools and need no AWS login. Separately authorized AWS
reads use exactly one native production `aws_mcp` connection for
`agent@jsolly.com`, authorized as `AgentMcp` in account `730335616323`. Do not
install an agent AWS profile or credential-process helper, export OAuth
credentials, add a second MCP connection or bridge it into local CLI calls.
Preserve AWS Core for skills and public knowledge, named human administrator
profiles, and application/provider credentials.

Source cleanup does not remove installed helpers, cached sessions, saved provider
settings or live IAM trust. Provider isolation and legacy credential retirement
require their separate acceptance evidence. Agents do not recover credentials,
broaden grants or run destructive infrastructure/database operations.

Repository instructions and access rules are maintained here. Personal home
configuration and optional global skills remain separate and are not installed,
removed or overwritten by repo setup.

See [repository security checks](security-scanning.md) for local scanning, CI
coverage and remaining human installation steps.

## TypeScript push-policy tests

`npm test` runs Vitest against the tracked `.git-hooks/pre-push` in isolated Git
fixtures. Network-tool stand-ins fail if the hook attempts Semgrep, OSV, a
reachability probe or a download (it reuses the cached pinned gitleaks). The suite
also verifies real gitleaks history and redaction, and that a gitleaks on PATH
cannot stand in for the pinned one.
`npm run check:ts` uses `config/typescript/tooling.json` for strict checking.
The TypeScript check runs on each commit and in the full gate; Vitest runs in the full gate. The existing Python and
math compatibility tests remain in that gate.

## Python tests

`npm run check:python` runs pinned mypy 2.4.1 in strict mode for the README
link checker and both README test modules, targeting the Python 3.11 floor.
`npm run test:python` runs this check before pytest, so the complete local and CI
gates enforce it. Pytest 9.0.2 is present in the checker environment to type fixtures.
The dynamically loaded CLI in the link tests has a precise protocol; the real
implementation is checked separately and exercised by those same offline tests.

Coverage is intentionally partial: `scripts/test-repo-setup.py` remains outside
this initial typing slice. This does not establish strict typing
for the whole repository. No runtime or test file within the README slice is
excluded.

Run `npm run test:python` for the repository setup, committing-tree, bootstrap and
README link-checker and README contract regressions. The full gate uses the same pytest 9.0.2 runner through the
pinned uv's uvx.
The existing TestCase assertions, cleanup and subtests remain intact under
pytest. Direct unittest runner entrypoints have been retired.

## README health

`.github/workflows/readme-health.yml` runs `scripts/check-readme-links.py` weekly,
on manual dispatch, and on each push to main that changes the page, the checker or
the workflow. Every `href`, `src` and `srcset` in `README.md` must be an https URL
answering 2xx, and images must answer `image/*` (`mailto:` and `#` links are not
fetched). Write profile links as HTML
`<a href>` and images as `<img src>`: link forms the checker cannot verify fail
instead of passing unchecked, as its module docstring lists. The gate's Python
tests also parse the shipped `README.md` offline, so an unverifiable form fails
PR CI before it reaches main. Run the same check locally from the repository root:

```bash
bash scripts/repo-python.sh scripts/check-readme-links.py README.md
```

A broken reference fails the run, with the failures in an error annotation and the
job summary. Issues are disabled on this repository, so GitHub's failed-workflow
notification is the alert. GitHub sends it to the account that last changed the
workflow's `cron` line or, after a disable, to whoever re-enabled it. Only the
owner account (`jsolly`) should edit the schedule or re-enable the workflow, so
alerts keep reaching John.

GitHub disables scheduled workflows after 60 days without repository activity, and
a disabled workflow runs on no trigger, push included. If the Actions tab shows
README health as disabled, re-enable it there as `jsolly`, or run as `jsolly`:

```bash
gh workflow enable readme-health.yml --repo jsolly/jsolly
```
