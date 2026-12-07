# Configuration

This directory groups the repository's quality and hook settings by owner.
Each setting has one authoritative owner. `quality/` contains lint settings:
`quality/.markdownlint-cli2.jsonc` owns Markdownlint rules and ignore settings.
`scripts/lint-md.sh` selects it explicitly after changing to the repository root,
preserving command scope from any working directory.

Native exceptions remain at their required discovery paths: package manifests
and lockfiles, `.npmrc`, `.mise.toml`, `mise.lock`, Git files, `.github/`, native agent
registrations. Executable helpers and behavioral
instructions remain with their owners. Gitleaks continues to use its pinned
built-in rules; there is no repository-specific scanner configuration.

Move optional root-level settings to the relevant `config/<domain>/` directory
or their natural owner. Preserve valid existing nested, component-owned and
tool-owned configuration; test configuration may live under `tests/`. Create only
domains this repository uses. Read the pinned tool's official configuration
documentation and preserve effective roots, scopes, imports and outputs when
moving settings. Prove that the actual consumers apply them. Select supported CLI
paths explicitly. Keep a minimal native adapter only for a named active consumer
without an equivalent supported path, and document it here.

Validate with `npm ci`, `npm run check:md` and the full `npm run gate`. This
repository requires no external configuration checkout, home links, generation
step or automatic synchronization.

`python/pytest.ini` owns Python test discovery: the `test-*.py` repository setup, committing-tree and
security-scan tests and the README link-checker and README contract tests. `npm run test:python` selects it explicitly.

`typescript/tooling.json` owns strict checking for the Vitest TypeScript tests.
`npm run check:ts` selects it explicitly; no root TypeScript adapter is needed.
`npm test` uses Vitest’s native test discovery. The complete gate runs both.
