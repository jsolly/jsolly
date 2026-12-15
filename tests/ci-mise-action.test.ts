import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

const REPO = fileURLToPath(new URL("../", import.meta.url));

/**
 * mise-action evaluates the checked-out .mise.toml with the job token in its process. Every step that
 * uses it installs fresh (a restored cache is unverified), keeps shims off PATH, and is followed at
 * once by a step, under the same `if:`, that clears the token it may export.
 */
describe("every mise-action step", () => {
  const workflows = readdirSync(join(REPO, ".github/workflows")).filter((n) => /\.ya?ml$/u.test(n));
  const using = workflows.filter((n) => readFileSync(join(REPO, ".github/workflows", n), "utf8").includes("jdx/mise-action@"));
  it("exists in CI", () => assert.deepEqual(using, ["ci.yml"]));
  for (const name of using) {
    it(`in ${name} runs uncached without shims and is followed by the token clear`, () => {
      const lines = readFileSync(join(REPO, ".github/workflows", name), "utf8").split("\n");
      const starts = lines.flatMap((l, i) => (/^\s*- uses: jdx\/mise-action@[0-9a-f]{40} /u.test(l) ? [i] : []));
      assert.ok(starts.length > 0, `${name}: a jdx/mise-action use that is not a pinned \`- uses:\` step`);
      for (const start of starts) {
        const next = lines.findIndex((l, i) => i > start && /^\s*- /u.test(l));
        const step = lines.slice(start + 1, next).map((l) => l.trim());
        const clear = lines.slice(next, lines.findIndex((l, i) => i > next && /^\s*- /u.test(l))).map((l) => l.trim());
        assert.ok(step.includes("cache: false"), `${name}:${start + 1}: no cache: false`);
        assert.ok(step.includes("add_shims_to_path: false"), `${name}:${start + 1}: no add_shims_to_path: false`);
        assert.equal(clear[0], "- name: Clear mise's GitHub token", `${name}:${start + 1}: the next step is not the token clear`);
        assert.ok(clear.includes('run: echo "MISE_GITHUB_TOKEN=" >> "$GITHUB_ENV"'), `${name}:${start + 1}: the next step does not clear MISE_GITHUB_TOKEN`);
        assert.deepEqual(
          clear.filter((l) => l.startsWith("if:")),
          step.filter((l) => l.startsWith("if:")),
          `${name}:${start + 1}: the token clear does not carry the mise-action step's if:`,
        );
      }
    });
  }
});
