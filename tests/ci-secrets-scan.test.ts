import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, it } from "vitest";

/** CI's range secrets scan downloads the gitleaks release mise.lock pins and checks its archive checksum;
 * every mise-action step runs uncached and clears its token. */
const REPO = fileURLToPath(new URL("../", import.meta.url));
const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const ci = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8").split("\n");
const at = ci.findIndex((l) => l.trim() === "- name: Secrets scan (range)");
const runAt = ci.findIndex((l, i) => i > at && l.trim() === "run: |");
const indent = (ci[runAt]?.length ?? 0) - (ci[runAt]?.trimStart().length ?? 0) + 2;
const script = ci
  .slice(runAt + 1)
  .map((l) => l.slice(indent))
  .join("\n");
/** The lines that read the pins, up to the download. */
const reader = script.slice(0, script.indexOf("tmp=$(mktemp -d)"));
const lockText = readFileSync(join(REPO, "mise.lock"), "utf8");
const entry = '[tools.gitleaks."platforms.linux-arm64"]\n';
const section = lockText.split(entry)[1]?.split("\n\n")[0] ?? "";
const url = section.match(/^url = "([^"]+)"$/mu)?.[1] ?? "";
const sum = section.match(/^checksum = "sha256:([0-9a-f]{64})"$/mu)?.[1] ?? "";
const refusal =
  "✗ mise.lock needs exactly one gitleaks entry and one linux-arm64 build of it, whose url is that version's official release archive and whose checksum is sha256";

function read(lock: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ci-gitleaks-lock-")));
  scratch.push(dir);
  writeFileSync(join(dir, "mise.lock"), lock);
  return spawnSync(
    "bash",
    ["-eo", "pipefail", "-c", `${reader}\nprintf '%s %s' "$url" "$checksum"`],
    { cwd: dir, encoding: "utf8", env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } },
  );
}

describe("the range secrets scan reads the gitleaks release mise.lock pins", () => {
  it("runs on the platform it reads and hard-codes no release, url or checksum", () => {
    const runsOn = ci.slice(0, at).filter((l) => l.trim().startsWith("runs-on:"));
    assert.equal(runsOn.at(-1)?.trim(), "runs-on: ubuntu-24.04-arm");
    assert.ok(reader.includes(`'${entry.trim()}'`));
    assert.equal(/[0-9a-f]{64}|releases\/download\/v[0-9]/u.test(script), false, script);
  });

  it("reads the url and archive checksum of mise.lock's linux-arm64 gitleaks entry", () => {
    assert.ok(url.startsWith("https://github.com/gitleaks/gitleaks/releases/download/"));
    assert.ok(sum);
    const r = read(lockText);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${url} ${sum}`);
  });

  it("fails loudly when the entry is missing, duplicated or lacks a checksum", () => {
    for (const lock of [
      lockText.replace(entry, '[tools.gitleaks."platforms.linux-riscv"]\n'),
      lockText.replace(entry, `${entry}${section}\n\n${entry}`),
      lockText.replace(`${entry}${section.split("\n")[0]}\n`, entry),
      lockText.replace("[[tools.gitleaks]]\n", '[[tools.gitleaks]]\nversion = "8"\n[[tools.gitleaks]]\n'),
    ]) {
      assert.notEqual(lock, lockText);
      const r = read(lock);
      assert.equal(r.status, 1, r.stdout);
      assert.ok(r.stderr.includes(refusal), r.stderr);
    }
  });

  it("refuses a url other than the locked version's official release archive", () => {
    const version = lockText.match(/^\[\[tools\.gitleaks\]\]\nversion = "([^"]+)"$/mu)?.[1];
    assert.ok(version && url.includes(`/v${version}/`));
    for (const other of [
      // curl normalises the dot-segments, which then reach another repository's release.
      `https://github.com/gitleaks/gitleaks/releases/download/../../../../attacker/tools/releases/download/v${version}/gitleaks_${version}_linux_arm64.tar.gz`,
      url.replace(`/v${version}/`, "/v8.24.1/").replace(`_${version}_`, "_8.24.1_"),
      url.replace("linux_arm64", "linux_x64"),
      `${url}?`,
      url.replace("https://github.com/", "https://github.com.attacker.example/"),
    ]) {
      assert.notEqual(other, url);
      const r = read(lockText.replace(`url = "${url}"`, `url = "${other}"`));
      assert.equal(r.status, 1, other);
      assert.ok(r.stderr.includes(refusal), other);
    }
  });
});

/**
 * mise-action evaluates the checked-out .mise.toml with the job token in its process. Every step that
 * uses it installs fresh (a restored cache is unverified), keeps shims off PATH, and is followed at
 * once by a step, under the same `if:`, that clears the token it may export.
 */
describe("every mise-action step", () => {
  const workflows = readdirSync(join(REPO, ".github/workflows")).filter((n) => /\.ya?ml$/u.test(n));
  const using = workflows.filter((n) => readFileSync(join(REPO, ".github/workflows", n), "utf8").includes("jdx/mise-action@"));
  it("exists in CI and in the security workflow", () => assert.deepEqual(using, ["ci.yml", "security.yml"]));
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
