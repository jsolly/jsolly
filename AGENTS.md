# AGENTS.md

## Ship

Ship profile: `gate-only`

**Integration: branch → reviewed PR → merge on green `CI / ci`.** Follow [local release instructions](docs/development.md). Agents never push to `main`, change rulesets, or admin-merge.

The agent that opens a pull request owns it: it opens ready work as non-draft and arms native squash auto-merge on the reviewed head with its own session (`gh pr merge <n> --auto --squash --match-head-commit <sha>`, per dotagents `rules/pr-auto-merge.md`). GitHub merges it once the required `ci` and `security` checks pass. Convert it to a draft or run `gh pr merge --disable-auto` to hold it. Dependabot pull requests are never armed unless John asks.

Local gate before push: `npm run gate` (the full gate: the commit checks over the whole tree, then the slow suites; CI runs it too).

**Deploy:** `none` — GitHub renders `README.md` on the [github.com/jsolly](https://github.com/jsolly) profile straight from `main`; there is no deploy step or release-id probe.

## Purpose

John's GitHub profile README. `README.md` is the whole page: HTML plus remote images, with no local image files in the repo.

## Commands

Run `scripts/setup-agent-environment.sh` first. It installs the
[pinned tools](docs/development.md#pinned-tools) with mise and prints the line that puts
mise's shims on PATH; run that line in each new shell, or activate mise in your shell profile.

```bash
npm ci                              # gate tooling (markdownlint; pinned Actions binaries)
npm run gate                        # full gate: commit checks, then the slow suites
npm run check:md                    # markdown lint
npm run check:actions               # actionlint + shellcheck
```

## Git hooks

This repo owns `gate/gate-lib.sh` and `.git-hooks/`. Setup sets `core.hooksPath` to the
relative `.git-hooks`, so Git runs each checkout's pre-commit and pre-push straight from its
own working tree, linked worktrees included. Local agents are trusted: there is no hook
snapshot, digest or approval step. Pre-commit runs the staged gitleaks scan and the fast checks
(`gate/run.sh commit`); the slow suites run in `npm run gate`. Pre-push is the ranged gitleaks
scan only; Semgrep and OSV run in required CI, the backstop. See [development and release](docs/development.md#git-hooks).

## Local UI verification

No local server or build: GitHub renders `README.md`. Once `/ship` pushes, review the pushed head at
`https://github.com/jsolly/jsolly/blob/<head-sha>/README.md` in the harness browser (the SHA URL
survives the squash merge's branch deletion; the loopback-only smoke fallback cannot reach
github.com). After merge, the live page is <https://github.com/jsolly>. No auth. Check that the profile content renders and its images and links remain usable
in both GitHub themes: capture or explicitly observe the page in light and in dark, and exercise
every `<picture>` / `prefers-color-scheme` source. Text in any image must reach 4.5:1 contrast
(3:1 for large text) against each theme's canvas (`#ffffff` light, `#0d1117` dark). Record the
inspected head, live URL, both themes' observations and the measured contrast ratio of each
text-bearing image against each canvas (or that there are none) in the release report.
The fleet No-CDN rule is n/a here: GitHub strips `<script>` and `<style>` from rendered READMEs.

## AWS

No AWS resources or deployment. Cloud setup installs repo-pinned public tools
and hooks without AWS login. Separately authorized native AWS reads follow
[development access](docs/development.md#infrastructure-and-access).

## Verified-tree CI

PRs run the full CI suite. Post-merge CI reuses a successful PR run only when
its recorded checkout tree exactly matches the landed tree, using
the repo-owned `scripts/ci-verified-tree.sh`. Missing proof runs full CI;
manual runs always validate. Job names and deployment triggers stay intact.
Canonical contract: [local CI helper](scripts/ci-verified-tree.sh).

## Dependabot CI

Dependabot PR events allocate no validation runners until an explicitly
authorized maintenance run applies the `ow-ci` label. Only the `labeled` event
that adds `ow-ci` runs the real `ci` check. A later Dependabot push defers again
until a drain re-kicks the new head (remove, then re-add `ow-ci`). Deferred runs
report `ci-deferred` and cannot satisfy the required `ci` check. The Security
workflow follows the same authorization predicate and reports `security-deferred`
for deferred events. Skipped or
absent checks never authorize a dependency merge. See the Dependabot CI kick in
the repository CI workflow and local release instructions.

## Configuration

Move optional root-level settings to `config/<domain>/` or their natural owner.
Keep valid nested, component-owned and tool-owned configuration in place; test
configuration may live under `tests/`. Give each setting one owner. See
[configuration guidance](config/README.md) for native exceptions and verification.
This repository owns its configuration and consumers.

## Repository ownership

This repo maintains its executable helpers, agent instructions and workflow
contracts. Changes in another repo do not automatically rewrite this one. A
cross-repository migration needs the user's explicit scope, independent review,
and a separate verified PR in each affected repository.

## Agent environment

Use this repository's AGENTS.md and [development guide](docs/development.md).
Run its `scripts/setup-agent-environment.sh` for pinned tools and hooks.
No private configuration repo, external instruction import or global skill is
required. Optional personal skills do not change this repository's authority.
