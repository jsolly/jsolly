# AGENTS.md

## Ship

Ship profile: `gate-only`

**Integration: branch → reviewed PR → merge on green `CI / ci`.** Follow [local release instructions](docs/development.md). Agents never push to `main`, change rulesets, or admin-merge.

The agent that opens a pull request owns it: it opens ready work as non-draft and arms native squash auto-merge on the reviewed head with its own session (`gh pr merge <n> --auto --squash --match-head-commit <sha>`, per the `/ship` skill). GitHub merges it once the required `ci` check passes. Convert it to a draft or run `gh pr merge --disable-auto` to hold it. Dependabot PRs auto-merge once `ci` passes (dependabot-auto-merge.yml). Agents still don't rebase or re-run them by hand: that saves CI minutes.

Local gate before push: `npm run gate` (the full gate: the commit checks over the whole tree, then the slow suites; CI runs it too).

**Deploy:** `none` — GitHub renders `README.md` on the [github.com/jsolly](https://github.com/jsolly) profile straight from `main`; there is no deploy step or release-id probe.

## Purpose

John's GitHub profile README. `README.md` is the whole page: HTML plus remote images, with no local image files in the repo.

## Commands

Run `scripts/setup-agent-environment.sh` first. It installs the
[pinned tools](docs/development.md#pinned-tools) with mise and prints the line that puts
mise's shims on PATH; run that line in each new shell, or activate mise in your shell profile.

```bash
npm run gate                        # full gate: commit checks, then the slow suites
npm run check:md                    # markdown lint
npm run check:actions               # actionlint + shellcheck (downloads both on its first run)
npm run check:ts                    # types of the Vitest tests
npm test                            # Vitest; one file: npm test -- tests/math-compat.test.ts
npm run test:python                 # mypy, then pytest; one test: npm run test:python -- -k role
```

## Editing README.md

- Write links as `<a href>` (an `https://`, `mailto:` or `#` target) and images as `<img src>` with
  an `https://` URL. Markdown links, autolinks and bare URLs fail the gate, because the link
  checker cannot verify them.
- `scripts/test-readme-contract.py` holds what the page must keep: the exact role line (`ROLE`), the
  site, resume, blog and contact links, descriptive image alt text, balanced tags and no `target`
  attributes. When the role changes, update `ROLE` and `README.md` together.
- A README-only commit runs only the Markdown lint. Run `npm run test:python` after the edit.
- The gate checks a link's form, not whether it answers, and the live check runs only after merge.
  When you add or change a link, run `bash scripts/repo-python.sh scripts/check-readme-links.py README.md`.

## Git hooks

This repo owns `gate/gate-lib.sh` and `.git-hooks/`. Setup sets `core.hooksPath` to the
relative `.git-hooks`, so Git runs each checkout's pre-commit straight from its own working
tree, linked worktrees included. Local agents are trusted: there is no hook snapshot, digest or
approval step. Pre-commit runs the fast checks (`gate/run.sh commit`); the slow suites run in
`npm run gate`. There is no pre-push hook. The repository runs no secret, source or dependency
scanners (John, 2026-12-16). See [development and release](docs/development.md#git-hooks).

## Tests

Every test is a scenario test: it names a behavior John, an agent or a caller would notice and
fails if that behavior breaks. A scenario is not necessarily end to end: enter at the cheapest real
point that exercises the behavior. Here that is usually a tracked hook, a gate step, setup or a
README check run the way an agent or CI runs it, against a throwaway Git fixture,
checking what they would see: the exit status and the message printed. Tricky logic gets a scenario
too, entered at the function its caller uses.

- Vitest scenarios live in `tests/`; the Python suites are `scripts/test-*.py`.
- Test the happy path, plus a gate refusing what it exists to refuse (a download that fails its
  checksum, an unverifiable README link). Inject a fault only where the failure would otherwise go unnoticed.
- Use a stand-in only for an external service the suite can't reach; don't pin configuration values.
- Expectations come from source data (the README, fixtures, pinned versions), never from the code
  under test.
- Keep each case under 30 s on CI; less coverage beats a slower test. A longer one says why in a
  comment beside it, and its PR names it and its runtime.
- Before deleting a test, map each rule it enforced to a scenario or a gate check, or record that the
  behavior was retired.

## Local UI verification

No local server or build: GitHub renders `README.md`. Once `/ship` pushes, review the pushed head at
`https://github.com/jsolly/jsolly/blob/<head-sha>/README.md` in the harness browser (the SHA URL
survives the squash merge's branch deletion; the loopback-only sanity-check fallback cannot reach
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

## Dependabot CI

Dependabot pull requests run the same single required `ci` job as every other
pull request on `opened`, `synchronize`, and `reopened`: the full repository gate.
Skipped or absent checks never authorize a dependency merge.

Dependabot opens at most one grouped pull request per ecosystem (npm,
github-actions) each month, plus a separate security group so security updates
still land fast. Dependabot PRs auto-merge once `ci` passes
(dependabot-auto-merge.yml). Agents still don't rebase or re-run them by hand:
that saves CI minutes.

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
