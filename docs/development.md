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
commit both files. After `mise lock` and before committing, delete the `provenance.slsa` subtables under `tools.osv-scanner` in `mise.lock`: its Aqua registry entry names no signer, so mise refuses to install from them (seen with mise 2026.9.16 and 2026.10.14). Checksums and URLs still pin the download, and `scripts/test-security-scan.py` fails the gate if the subtables return. Recheck the registry on each osv-scanner bump; if it now names a signer, keep the subtables and remove `test_mise_lock_records_no_slsa_provenance_for_osv_scanner`. A gitleaks bump also changes `GATE_GITLEAKS_VERSION` and the release binary hashes in `gate/gate-lib.sh`. On a reviewed fresh `origin/main` checkout run:

```bash
bash scripts/setup-agent-environment.sh
```

Setup installs repo-owned hooks outside the working tree, provisions the pinned
tools and lockfile dependencies, and installs pinned Chromium when this repo uses
Playwright. It ends by printing one `export PATH=…` line that puts the
[pinned tools](#pinned-tools) first. Run it in each new shell; setup also
appends it to `$CLAUDE_ENV_FILE` when that is set. Then run the full gate:

```bash
npm run gate
```

Use the repository's README and AGENTS.md for its build, test and deployment
commands. A missing prerequisite is a failed setup; report it rather than claiming
that the gate ran. No setup command deploys the application or infrastructure.

## Pinned tools

`.mise.toml` and `mise.lock` pin Node, uv, gitleaks and OSV-Scanner. mise runs
only during repository setup. Every mise command that loads a config, a shim
included, writes `$MISE_STATE_DIR/tracked-configs`. Review fingerprints read that
state, so nothing after setup calls mise.

Setup runs `mise install --locked`, then asks `mise bin-paths` for each tool's
install directory. It checks that each directory holds the tool at its locked
version, and checks gitleaks against its pinned SHA-256 before it runs. It
writes the directories, one per line, to `<git common dir>/pinned-tools/<digest>`.
The digest is the SHA-256 of `.mise.toml` followed by `mise.lock`. Every
worktree of the clone shares the record, and a pin change needs setup again.
Setup then checks the record as the gate will: with the recorded directories
first on PATH, every recorded tool must resolve inside them at its `mise.lock`
version. It removes a record the gate would refuse and fails.

The pre-commit gate, the pre-push gitleaks scan and the security scanner's
phases call `gate_use_pinned_tools` in `gate/gate-lib.sh`. The npm scripts that
run uv run `bash gate/run-pinned.sh uv -- <command>`. Both put the recorded
directories first on PATH and stop, naming the fix, when:

1. PATH holds a shims directory. Remove it from PATH. A shims directory is a
   `…/mise/shims` path, with any repeated or trailing slashes, or one reached
   through a link, `.` or `..`, or mise's own shims directory
   (`$MISE_DATA_DIR/shims`, else under `$XDG_DATA_HOME` or `~/.local/share`)
   under any name. An entry that starts with `~` is refused too: only Bash
   expands it, so it cannot be checked. Write it as an absolute path. Setup
   checks this before it runs anything from PATH, git included.
2. No record matches the current pins. Run setup.
3. The record names a shims directory, or a tool resolves outside the recorded
   directories. Run setup.
4. A tool reports a version other than the one `mise.lock` pins. Run setup.

CI and Security install the same pins with `jdx/mise-action`,
`add_shims_to_path: false` and `cache: false`; the action puts each tool's
install directory on PATH. The next step clears any `MISE_GITHUB_TOKEN` the
action left (defence in depth: at the pinned v5.2.7, `persist_github_token`
defaults to false, so the token stays in the action's own process), before any
later step runs repository scripts. mise-action itself evaluates the checked-out
`.mise.toml` while the job token is in that process (on a fork PR, the fork's
file), so no job that runs mise-action has a write scope or `id-token: write`.
The step after that runs `scripts/check-mise-installs.sh` with the same tools.
It fails the job unless each tool is installed in its own directory under mise's
installs directory at its `mise.lock` version. It then records those directories
as setup does, with the same check, and fails unless each command then resolves
in its own install directory, so `npm run gate` and the scans run them through
`gate_use_pinned_tools` like any clone. The CI job's range secrets scan
downloads gitleaks only from the official release URL of the `mise.lock`
version, checks the archive against the `mise.lock` checksum and installs the
binary only when it matches `GATE_GITLEAKS_BIN_SHA256_LINUX_ARM64` in
`gate/gate-lib.sh`. `tests/no-runtime-mise.test.ts` fails when tracked text
outside setup names mise, and checks those workflow steps.

## Hook trust

The dispatcher lives in this clone's Git common directory, shared only by its
linked worktrees. It registers pre-commit and pre-push. The complete hook/library/setup
bundle must match current reviewed `origin/main`, or a deliberately approved exact
bundle digest. Missing files, symlinks, unreviewed modes and a foreign origin fail
closed. The dispatcher executes a verified snapshot, then runs quality scripts in
the committing checkout. Re-run reviewed setup after changing tool setup on main.

This is hook-registration integrity, not a sandbox. Never check out or execute
third-party/fork PR code in a trusted clone; review its diff through GitHub. Do not
run its npm lifecycle or setup scripts. Use a separate disposable environment when
execution of untrusted code has been explicitly authorized.

After independent semantic/security review of your own gate change, get its exact
digest with `bash scripts/repo-python.sh scripts/repo-hooks.py digest`. Use the installed snapshot's
`approve --root <absolute-repo-root> --digest <reviewed-digest>` command, with actual
values, to approve only those bytes; never approve a fork's bundle. Approvals are
repo-local. Revoke explicit approvals with `git config --local --unset-all
repo.trustedGateBundle`; current reviewed main remains trusted. Changing origin
invalidates the bundle identity. No environment variable selects another library.

For the first scanner-roster transition, an installed pre-scanner helper cannot
parse the new roster. After independently reviewing the complete candidate
bundle, use that reviewed candidate's helper for `digest` and `approve`, then
`install` and `verify`. The candidate helper authenticates the old installed
snapshot before granting an exact-digest approval. Do not use this procedure
for arbitrary branch code or an unreviewed helper.

```bash
digest="$(bash scripts/repo-python.sh scripts/repo-hooks.py digest)" &&
  bash scripts/repo-python.sh scripts/repo-hooks.py approve --digest "$digest" &&
  bash scripts/repo-python.sh scripts/repo-hooks.py install &&
  bash scripts/repo-python.sh scripts/repo-hooks.py verify
```

The authoritative identity manifest is `config/agents/repository.json`. Current
checkouts refuse a retired root `.repo-independent.json`, including dangling links.
An installed snapshot from before this relocation needs the explicit upgrade flow.
After reviewing the complete candidate hook bundle, run from its repository root:

```bash
digest="$(bash scripts/repo-python.sh scripts/repo-hooks.py digest)" &&
  bash scripts/repo-python.sh scripts/repo-hooks.py approve-upgrade --digest "$digest" &&
  bash scripts/repo-python.sh scripts/repo-hooks.py install &&
  bash scripts/repo-python.sh scripts/repo-hooks.py verify
```

The upgrade reauthorizes the exact old installed snapshot against protected
`origin/main` or an existing repo-local approval, verifies its origin, files, modes,
digest and dispatcher, then approves only the reviewed new digest. It does not
trust an old manifest in the candidate checkout. Once reviewed main has the new
layout, ordinary setup installs it directly, including over a valid old snapshot.
Older checkouts must merge the reviewed migration before rerunning setup.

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
(dotagents `rules/pr-auto-merge.md`). GitHub merges once the required `ci` and
`security` checks pass on that head. The merge is attributed to the agent's
account, so the normal `push` workflows run. Hold a pull request by converting
it to a draft or running `gh pr merge --disable-auto`. Dependabot pull requests
are never armed unless John asks. Repository auto-merge stays enabled. Rulesets
are unchanged. Optional personal review skills may help, but they are not
prerequisites for this flow.

Preserve existing code-only Deploy, production-main-only Vercel and opt-in Preview
rules. Never trigger a preview merely to validate this migration. Verify the
intended deployment and exact-release smoke when the repository requires them.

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

See [repository security checks](security-scanning.md) for local scanning, the
Cursor gate, CI coverage and remaining human installation steps.

## TypeScript push-policy tests

`npm test` runs Vitest against the installed pre-push dispatcher in isolated Git
fixtures. Network-tool stand-ins fail if the hook attempts Semgrep, OSV, or a
reachability probe. The suite also verifies real gitleaks history and redaction.
`npm run check:ts` uses `config/typescript/tooling.json` for strict checking.
Both commands run in the complete local and CI gate. The existing Python and
math compatibility tests remain in that gate.

## Python tests

`npm run check:python` runs pinned mypy 2.4.1 in strict mode for the README
link checker and both README test modules, targeting the Python 3.11 floor.
`npm run test:python` runs this check before pytest, so the complete local and CI
gates enforce it. Pytest 9.0.2 is present in the checker environment to type fixtures.
The dynamically loaded CLI in the link tests has a precise protocol; the real
implementation is checked separately and exercised by those same offline tests.

Coverage is intentionally partial: `scripts/repo-hooks.py`,
`scripts/test-repo-hooks.py` and the frozen
`scripts/fixtures/repo-hooks-legacy.py` remain outside this initial typing slice
while the separate hook rollout owns them. This does not establish strict typing
for the whole repository. No runtime or test file within the README slice is
excluded.

Run `npm run test:python` for the repository hook, bootstrap and
README link-checker and README contract regressions. The gate uses the same pytest 9.0.2 runner through the
pinned uv's uvx (`gate/run-pinned.sh`).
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
