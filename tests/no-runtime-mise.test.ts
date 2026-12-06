import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, it } from "vitest";

/**
 * mise writes $MISE_STATE_DIR/tracked-configs on every call that loads a config, shims included,
 * and review windows fingerprint that state. So the gate's pinned tools come from the install
 * directories setup records (gate_use_pinned_tools, gate/run-pinned.sh), never from mise.
 * Every fixture here puts a `mise` first on PATH that writes that state and exits 99.
 */
const REPO = fileURLToPath(new URL("../", import.meta.url));
const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** The caller's environment without Git state a hook may have exported. */
const GIT_FREE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);
/** GIT_FREE_ENV without the caller's Git configuration, for fixture repositories. */
const GIT_ENV = {
  ...GIT_FREE_ENV,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** A Bash >= 5 by absolute path, so the PATH under test never chooses the shell. */
const BASH = (() => {
  const found = spawnSync("bash", ["-c", '(( BASH_VERSINFO[0] >= 5 )) && printf "%s" "$BASH"'], {
    encoding: "utf8",
  });
  if (found.status !== 0 || !isAbsolute(found.stdout)) {
    throw new Error("The invoking environment must provide Bash >= 5");
  }
  return found.stdout;
})();

const NODE_VERSION = "26.13.0";
const UV_VERSION = "0.12.22";
const MISE_TOML = `[tools]\nnode = "${NODE_VERSION}"\nuv = "${UV_VERSION}"\n`;
const MISE_LOCK = [
  "[[tools.node]]",
  `version = "${NODE_VERSION}"`,
  'backend = "core:node"',
  "",
  "[[tools.uv]]",
  `version = "${UV_VERSION}"`,
  'backend = "aqua:astral-sh/uv"',
  "",
].join("\n");
const MISE_STUB = [
  "#!/usr/bin/env bash",
  'mkdir -p "$MISE_STATE_DIR/tracked-configs"',
  'echo "$0 $*" > "$MISE_STATE_DIR/tracked-configs/$$"',
  "exit 99",
  "",
].join("\n");

function tool(path: string, output: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/usr/bin/env bash\necho '${output}'\n`, {
    mode: 0o755,
  });
}

const digestOf = (toml: string, lock: string): string =>
  createHash("sha256").update(`${toml}${lock}`).digest("hex");

/** A checkout with .mise.toml, mise.lock and the setup record naming the fixture's install directories. */
function fixture({ uvVersion = UV_VERSION, recordNode = true, repoName = "repo" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "no-runtime-mise-")));
  scratch.push(root);
  const repo = join(root, repoName);
  for (const file of [
    "gate/gate-lib.sh",
    "gate/run-pinned.sh",
    "gate/hooks/pre-commit",
    "scripts/check-mise-installs.sh",
    ".git-hooks/pre-commit",
  ]) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    cpSync(join(REPO, file), join(repo, file));
  }
  const toml = MISE_TOML;
  const lock = MISE_LOCK;
  writeFileSync(join(repo, ".mise.toml"), toml);
  writeFileSync(join(repo, "mise.lock"), lock);
  const init = spawnSync("git", ["init", "-q", repo], {
    encoding: "utf8",
    env: GIT_ENV,
  });
  if (init.status !== 0) throw new Error(init.stderr);
  // A commit, so the fixture checkout has a HEAD like any clone.
  const commit = spawnSync(
    "git",
    [
      "-C",
      repo,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "fixture",
    ],
    { encoding: "utf8", env: GIT_ENV },
  );
  if (commit.status !== 0) throw new Error(commit.stderr);
  const uvDir = join(root, `installs/uv/${UV_VERSION}/.mise-bins`);
  const nodeDir = join(root, `installs/node/${NODE_VERSION}/bin`);
  tool(join(uvDir, "uv"), `uv ${uvVersion} (fixture 2026-01-01)`);
  tool(join(nodeDir, "node"), `v${NODE_VERSION}`);
  mkdirSync(join(repo, ".git/pinned-tools"));
  const record = join(repo, ".git/pinned-tools", digestOf(toml, lock));
  const recorded = [uvDir, ...(recordNode ? [nodeDir] : [])];
  writeFileSync(record, `${recorded.join("\n")}\n`);
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync(BASH, join(bin, "bash"));
  writeFileSync(join(bin, "mise"), MISE_STUB, { mode: 0o755 });
  const state = join(root, "state");
  mkdirSync(state);
  return { root, repo, bin, state, uvDir, nodeDir, record };
}
type Fixture = ReturnType<typeof fixture>;

function run(
  f: Fixture,
  args: string[],
  path = `${f.bin}:/usr/bin:/bin`,
  extra: Record<string, string> = {},
) {
  const r = spawnSync(BASH, args, {
    cwd: f.repo,
    encoding: "utf8",
    env: {
      HOME: f.root,
      LANG: "C.UTF-8",
      PATH: path,
      MISE_STATE_DIR: f.state,
      ...extra,
    },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const useTools = (f: Fixture, path?: string, extra?: Record<string, string>) =>
  run(
    f,
    [
      "-c",
      "source gate/gate-lib.sh && gate_use_pinned_tools uv node && command -v uv node",
      "fixture",
    ],
    path,
    extra,
  );
const runPinned = (f: Fixture, path?: string, extra?: Record<string, string>) =>
  run(f, ["gate/run-pinned.sh", "uv", "--", "uv", "--version"], path, extra);

/** A shims directory holding a uv shim that, like mise, writes its state if it ever runs. */
function plantShims(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "uv"), MISE_STUB, { mode: 0o755 });
  return dir;
}

const assertIncludes = (text: string, part: string, label = part): void =>
  assert.ok(text.includes(part), `${label}\n--- got ---\n${text}`);

/** The fixes CI's check-mise-installs.sh ends its refusals with. Setup never runs in CI. */
const STEP = "(installed by this job's mise-action step)";
const DIR_FIX = `${STEP}. Fix: give the job a MISE_DATA_DIR that is a plain absolute directory with no control, colon or other PATH-breaking character, then rerun this job`;
const VERSION_FIX = `${STEP}. Fix: if .mise.toml or mise.lock moved this tool's pin, rerun this job; otherwise the installed release is not the locked one: find which earlier step replaced it`;
const GITLEAKS_FIX = `${STEP}. Fix: keep gitleaks' pin in .mise.toml and mise.lock in step with GATE_GITLEAKS_VERSION and its GATE_GITLEAKS_BIN_SHA256_* hashes in gate/gate-lib.sh; if they already agree, treat this binary as untrusted and find which earlier step replaced it`;
const RECORD_FIX =
  "(recorded by this job's check). Fix: keep each tool only in its own install directory: no earlier step may add a command to another tool's install directory on mise-action's PATH";

/**
 * Runs CI's check-mise-installs.sh. No refusal of it may name repository setup, and only the
 * missing-PATH-entry refusal may send the reader to the mise-action step's install_args: the workflow
 * guard test already holds every step to them.
 */
function checkInstalls(
  f: Fixture,
  tools: string[],
  path: string,
  extra: Record<string, string> = {},
) {
  const r = run(f, ["scripts/check-mise-installs.sh", ...tools], path, {
    MISE_DATA_DIR: f.root,
    ...extra,
  });
  assert.equal(/setup/i.test(r.stderr), false, r.stderr);
  for (const line of r.stderr.split("\n").filter((l) => l.includes("install_args"))) {
    assert.ok(line.includes("no PATH entry inside"), line);
  }
  return r;
}

describe("pinned tools run without mise", () => {
  it("gate_use_pinned_tools and run-pinned.sh run the recorded tools and leave mise's state untouched", () => {
    const f = fixture();
    const lib = useTools(f);
    assert.equal(lib.status, 0, lib.stderr);
    assert.deepEqual(lib.stdout.split("\n").filter(Boolean), [
      join(f.uvDir, "uv"),
      join(f.nodeDir, "node"),
    ]);
    const wrapped = run(f, [
      "gate/run-pinned.sh",
      "uv",
      "node",
      "--",
      BASH,
      "-c",
      "uv --version && node --version",
    ]);
    assert.equal(wrapped.status, 0, wrapped.stderr);
    assert.equal(wrapped.stdout, `uv ${UV_VERSION} (fixture 2026-01-01)\nv${NODE_VERSION}\n`);
    assert.equal(run(f, ["gate/run-pinned.sh", "uv"]).status, 2);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("refuses a shims directory reached by name, through a link, ., .. or extra slashes, and mise's own by identity", () => {
    const f = fixture();
    const shims = plantShims(join(f.root, "data/mise/shims"));
    const link = join(f.root, "tools-link");
    symlinkSync(shims, link);
    mkdirSync(join(f.root, "data/mise/other"));
    // mise's own shims directory under MISE_DATA_DIR, which no …/mise/shims name gives away.
    const ownData = join(f.root, ".mise");
    const own = plantShims(join(ownData, "shims"));
    const ownLink = join(f.root, "own-link");
    symlinkSync(own, ownLink);
    const cases: [string, Record<string, string>][] = [
      [shims, {}],
      [link, {}],
      [`${link}/`, {}],
      [`${shims}/.`, {}],
      [`${f.root}/data/mise/other/../shims`, {}],
      [`${f.root}//data//mise//shims//`, {}],
      // Not yet created: refused by its name alone.
      [`${f.root}//absent//mise//shims//`, {}],
      [own, { MISE_DATA_DIR: ownData }],
      [ownLink, { MISE_DATA_DIR: ownData }],
    ];
    for (const [entry, extra] of cases) {
      const path = `${entry}:${f.bin}:/usr/bin:/bin`;
      for (const r of [useTools(f, path, extra), runPinned(f, path, extra)]) {
        assert.notEqual(r.status, 0, entry);
        assertIncludes(r.stderr, `PATH holds the shims directory ${entry}`);
        assertIncludes(r.stderr, "Fix: remove it from PATH");
      }
    }
    // Without MISE_DATA_DIR naming it, mise's own directory is not refused for its name alone.
    assert.equal(useTools(f, `${own}:${f.bin}:/usr/bin:/bin`).status, 0);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("refuses a PATH entry or record line that starts with ~, which only Bash expands", () => {
    const f = fixture();
    const ownData = join(f.root, ".mise");
    plantShims(join(ownData, "shims"));
    symlinkSync(plantShims(join(f.root, "data/mise/shims")), join(f.root, "tools-link"));
    // HOME is the fixture root, so Bash would find each shim through these entries (~/bin holds the mise stub).
    const home = { MISE_DATA_DIR: ownData };
    for (const entry of ["~/.mise/shims", "~/tools-link", "~/bin"]) {
      const path = `${entry}:${f.bin}:/usr/bin:/bin`;
      for (const r of [useTools(f, path, home), runPinned(f, path, home)]) {
        assert.notEqual(r.status, 0, entry);
        assertIncludes(
          r.stderr,
          `✗ PATH entry \\${entry} starts with ~, which only Bash expands, so it cannot be checked for a shims directory.`,
        );
        assertIncludes(r.stderr, "Fix: write each such PATH entry as an absolute path.");
      }
    }
    appendFileSync(f.record, "~/bin\n");
    const recorded = useTools(f);
    assert.notEqual(recorded.status, 0);
    assertIncludes(
      recorded.stderr,
      "✗ pinned tools: install directory \\~/bin is not an existing absolute directory. Fix: bash scripts/setup-agent-environment.sh",
    );
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("reads a PATH entry holding a newline as one entry, so a shims entry after it is still refused", () => {
    const f = fixture();
    const shims = plantShims(join(f.root, "data/mise/shims"));
    const r = useTools(f, `/tmp/a\nb:${shims}:${f.bin}:/usr/bin:/bin`);
    assert.notEqual(r.status, 0);
    assertIncludes(r.stderr, `PATH holds the shims directory ${shims}`);
    const kept = run(
      f,
      [
        "-c",
        'source gate/gate-lib.sh && gate_use_pinned_tools uv && printf "%s" "$PATH"',
        "fixture",
      ],
      `${f.bin}:/tmp/a\nb:/usr/bin:/bin`,
    );
    assert.equal(kept.status, 0, kept.stderr);
    // The host's Bash may add its own profile entries; the recorded directories still go first.
    assert.ok(kept.stdout.startsWith(`${f.uvDir}:${f.nodeDir}:`), kept.stdout);
    assert.ok(kept.stdout.endsWith(`${f.bin}:/tmp/a\nb:/usr/bin:/bin`), kept.stdout);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("refuses a recorded directory that is a shims directory, by name or through a link", () => {
    for (const named of [true, false]) {
      const f = fixture();
      const shims = plantShims(join(f.root, "data/mise/shims"));
      const recorded = named ? shims : join(f.root, "pinned-link");
      if (!named) symlinkSync(shims, recorded);
      appendFileSync(f.record, `${recorded}\n`);
      const r = useTools(f);
      assert.notEqual(r.status, 0);
      assertIncludes(
        r.stderr,
        `✗ pinned tools: install directory ${recorded} is a shims directory, whose tools run the version manager. Fix: bash scripts/setup-agent-environment.sh`,
      );
      assert.deepEqual(readdirSync(f.state), []);
    }
  });

  it("loading gate-lib runs nothing found on PATH", () => {
    const f = fixture();
    const stubs = join(f.root, "stubs");
    mkdirSync(stubs);
    const log = join(f.root, "ran.log");
    for (const name of [
      "git",
      "env",
      "dirname",
      "basename",
      "cat",
      "awk",
      "sed",
      "grep",
      "mktemp",
      "uname",
      "readlink",
      "realpath",
      "python3",
      "node",
      "uv",
      "mise",
    ]) {
      writeFileSync(join(stubs, name), `#!${BASH}\necho "${name} $*" >> "${log}"\nexit 99\n`, {
        mode: 0o755,
      });
    }
    const r = run(
      f,
      ["-c", 'source gate/gate-lib.sh && echo "loaded $GATE_HOOKS_DIR."', "fixture"],
      stubs,
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "loaded .\n");
    // An unstubbed command fails too: its "command not found" would be on stderr.
    assert.equal(r.stderr, "");
    assert.equal(existsSync(log), false);
  });

  it("an exported CDPATH with a decoy cannot move run-pinned.sh, check-mise-installs.sh or the installed pre-commit", () => {
    const f = fixture();
    const decoy = join(f.root, "decoy");
    const marker = join(f.root, "decoy.log");
    for (const dir of ["gate", "scripts", "bundle/hooks", "bundle/scripts"]) {
      mkdirSync(join(decoy, dir), { recursive: true });
    }
    writeFileSync(join(decoy, "bundle/scripts/repo-python.sh"), `echo decoy >> "${marker}"\n`);
    const extra = { CDPATH: `${decoy}:.` };
    const pinned = runPinned(f, undefined, extra);
    assert.equal(pinned.status, 0, pinned.stderr);
    assert.equal(pinned.stdout, `uv ${UV_VERSION} (fixture 2026-01-01)\n`);
    const checked = run(
      f,
      ["scripts/check-mise-installs.sh", "uv"],
      `${f.uvDir}:${f.bin}:/usr/bin:/bin`,
      { ...extra, MISE_DATA_DIR: f.root },
    );
    assert.equal(checked.status, 0, checked.stderr);
    // The installed hook runs its own bundle's dispatcher, here by a relative path.
    const bundle = join(f.repo, "bundle");
    mkdirSync(join(bundle, "hooks"), { recursive: true });
    mkdirSync(join(bundle, "scripts"));
    const dispatched = join(f.root, "dispatch.log");
    writeFileSync(join(bundle, "scripts/repo-python.sh"), `echo "$*" >> "${dispatched}"\n`);
    cpSync(join(f.repo, "gate/hooks/pre-commit"), join(bundle, "hooks/pre-commit"));
    const hook = run(f, ["bundle/hooks/pre-commit"], undefined, extra);
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(
      readFileSync(dispatched, "utf8"),
      `${bundle}/scripts/repo-hooks.py dispatch --hook pre-commit\n`,
    );
    assert.equal(existsSync(marker), false);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("refuses when the pins changed since setup recorded the tools, naming setup", () => {
    const f = fixture();
    writeFileSync(join(f.repo, ".mise.toml"), `${MISE_TOML}# a changed pin\n`);
    for (const r of [useTools(f), runPinned(f)]) {
      assert.notEqual(r.status, 0);
      assertIncludes(r.stderr, "no record for the current .mise.toml and mise.lock");
      assertIncludes(r.stderr, "Fix: bash scripts/setup-agent-environment.sh");
    }
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("refuses a tool that resolves outside the recorded directories", () => {
    const f = fixture({ recordNode: false });
    const other = join(f.root, "elsewhere");
    tool(join(other, "node"), `v${NODE_VERSION}`);
    const r = useTools(f, `${other}:${f.bin}:/usr/bin:/bin`);
    assert.notEqual(r.status, 0);
    assertIncludes(
      r.stderr,
      `node resolves to ${join(other, "node")}, outside the recorded pinned directories`,
    );
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("refuses a recorded tool that reports a version other than mise.lock's", () => {
    const f = fixture({ uvVersion: "0.12.21" });
    for (const r of [useTools(f), runPinned(f)]) {
      assert.notEqual(r.status, 0);
      assertIncludes(r.stderr, `reports uv 0.12.21, but mise.lock pins uv ${UV_VERSION}`);
    }
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("refuses a mise.lock without exactly one entry for a tool, naming the pin-maintenance command", () => {
    const f = fixture();
    const r = run(f, [
      "-c",
      "source gate/gate-lib.sh && gate__locked_version . gitleaks",
      "fixture",
    ]);
    assert.notEqual(r.status, 0);
    assertIncludes(
      r.stderr,
      "✗ pinned tools: mise.lock must hold exactly one entry for gitleaks (found: none). Fix: edit the pin in .mise.toml, run 'mise lock', then rerun repository setup",
    );
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("names a Fix: for each gate-lib refusal of a tool, its version, the gitleaks bytes or the record", () => {
    const lib = (f: Fixture, script: string, ...args: string[]) =>
      run(f, ["-c", `source gate/gate-lib.sh && ${script}`, "fixture", ...args]);
    const cases: [string, (f: Fixture) => [ReturnType<typeof run>, string]][] = [
      [
        "unreadable version",
        (f) => {
          tool(join(f.uvDir, "uv"), "not a version");
          return [useTools(f), "not\\ a\\ version. Fix: bash scripts/setup-agent-environment.sh"];
        },
      ],
      [
        "failed version run",
        (f) => {
          writeFileSync(join(f.uvDir, "uv"), "#!/usr/bin/env bash\nexit 3\n", { mode: 0o755 });
          return [useTools(f), "--version failed. Fix: bash scripts/setup-agent-environment.sh"];
        },
      ],
      [
        "unknown tool",
        (f) => [
          lib(f, "gate__reported_version cargo /bin/true"),
          "✗ pinned tools: no version check for cargo. Fix: add a pattern for cargo to gate__reported_version in gate/gate-lib.sh",
        ],
      ],
      [
        "gitleaks not on PATH",
        (f) => [
          lib(f, "gate_gitleaks_bin"),
          "✗ gitleaks is not on PATH. Fix: call gate_use_pinned_tools gitleaks before gate_gitleaks_bin",
        ],
      ],
      [
        "gitleaks on an unsupported platform",
        (f) => {
          const uname = join(f.root, "uname");
          writeFileSync(uname, '#!/bin/sh\ncase "$1" in -s) echo Plan9 ;; *) echo mips ;; esac\n', {
            mode: 0o755,
          });
          return [
            lib(
              f,
              'fake="$1"; gate__system_tool() { printf %s "$fake"; }; gate__verify_gitleaks_bin /bin/true',
              uname,
            ),
            "✗ gitleaks binary verification is unsupported on Plan9/mips. Fix: run the gate on linux-x64, linux-arm64 or macos-arm64, the platforms GATE_GITLEAKS_BIN_SHA256_* and mise.lock cover",
          ];
        },
      ],
      [
        "gitleaks without a valid binary checksum",
        (f) => [
          lib(
            f,
            "GATE_GITLEAKS_BIN_SHA256_DARWIN_ARM64=x GATE_GITLEAKS_BIN_SHA256_LINUX_X64=x GATE_GITLEAKS_BIN_SHA256_LINUX_ARM64=x; gate__verify_gitleaks_bin /bin/true",
          ),
          // The hash comes from the official release, never from a binary that happens to be on this machine.
          "Fix: set its GATE_GITLEAKS_BIN_SHA256_* in gate/gate-lib.sh to the SHA-256 of the gitleaks binary extracted from the checksum-verified official v8.24.2 release archive, never of a binary already on this machine",
        ],
      ],
      [
        "a root with a space, printed escaped",
        (f) => {
          const spaced = join(f.root, "a b");
          mkdirSync(spaced);
          return [
            lib(f, 'gate_pinned_tools_record "$1"', spaced),
            `✗ pinned tools: ${f.root}/a\\ b/.mise.toml is missing. Fix: git -C ${f.root}/a\\ b checkout -- .mise.toml`,
          ];
        },
      ],
      [
        "a directory the record writer's caller did not check",
        (f) => [
          lib(f, 'gate_write_pinned_tools_record . "$1"', "relative/bin"),
          "✗ pinned tools: install directory relative/bin is not an existing absolute directory. Fix: check each directory with gate__check_pinned_dir before recording it",
        ],
      ],
    ];
    for (const [label, refuse] of cases) {
      const f = fixture();
      const [r, fix] = refuse(f);
      assert.notEqual(r.status, 0, label);
      // Each Fix: in full, to the end of its line.
      assertIncludes(r.stderr, `${fix}\n`, label);
      assert.deepEqual(readdirSync(f.state), [], label);
    }
  });

  it("refuses a record call without its root, hint, tool, -- or directory before recording anything", () => {
    const CALL_FORMS = {
      gate_write_pinned_tools_record: "Fix: call it as gate_write_pinned_tools_record <root> <dir>…",
      gate_record_pinned_tools: "Fix: call it as gate_record_pinned_tools <root> <hint> <tool>… -- <dir>…",
    } as const;
    const hint = "(fixture). Fix: x";
    const cases: [keyof typeof CALL_FORMS, string[]][] = [
      // The writer takes a root and directories only.
      ["gate_write_pinned_tools_record", ["."]],
      ["gate_write_pinned_tools_record", ["", "UV"]],
      ["gate_record_pinned_tools", [".", "uv", "--", "UV", "NODE"]],
      ["gate_record_pinned_tools", [".", "", "uv", "--", "UV"]],
      ["gate_record_pinned_tools", [".", hint, "--", "UV", "NODE"]],
      ["gate_record_pinned_tools", [".", hint, "uv", "node", "--"]],
      ["gate_record_pinned_tools", [".", hint, "uv", "UV", "NODE"]],
      // The old forms, without a hint: two tools, or a hint that is not "(context). Fix: …".
      ["gate_record_pinned_tools", [".", "uv", "node", "--", "UV"]],
      ["gate_record_pinned_tools", [".", "Fix: x", "uv", "--", "UV"]],
    ];
    for (const [fn, args] of cases) {
      const f = fixture();
      rmSync(f.record);
      const named = args.map((a) => (a === "UV" ? f.uvDir : a === "NODE" ? f.nodeDir : a));
      const r = run(f, ["-c", `source gate/gate-lib.sh && ${fn} "$@"`, "fixture", ...named]);
      const label = `${fn} ${JSON.stringify(args)}`;
      assert.equal(r.status, 1, label);
      // The called function refuses itself, naming its whole call form to the end of the line.
      assertIncludes(r.stderr, `${CALL_FORMS[fn]}\n`, label);
      assert.deepEqual(readdirSync(join(f.repo, ".git/pinned-tools")), [], label);
    }
  });

  it("refuses a tool name where gate__use_pinned_tools takes its hint, so no tool skips its check", () => {
    const f = fixture({ uvVersion: "0.12.21" });
    const use = (...args: string[]) =>
      run(f, ["-c", 'source gate/gate-lib.sh && gate__use_pinned_tools "$@"', "fixture", ...args]);
    const swallowed = use("uv", "node");
    assert.equal(swallowed.status, 1);
    assertIncludes(
      swallowed.stderr,
      "Fix: call it as gate__use_pinned_tools <hint> [<tool>…]",
    );
    // With an empty hint, uv is checked and refused at its unpinned version.
    const checked = use("", "uv", "node");
    assert.equal(checked.status, 1);
    assertIncludes(checked.stderr, `reports uv 0.12.21, but mise.lock pins uv ${UV_VERSION}`);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("prints ~ and shims PATH entries escaped, so no control character in them reaches the log raw", () => {
    const esc = String.fromCharCode(27);
    const name = `x${esc}[2K\rok`;
    const f = fixture();
    const shims = plantShims(join(f.root, `${name}/mise/shims`));
    for (const entry of [`~/${name}`, shims]) {
      const r = useTools(f, `${entry}:${f.bin}:/usr/bin:/bin`);
      assert.notEqual(r.status, 0, entry);
      assertIncludes(r.stderr, "$'", entry);
      assert.equal(r.stderr.includes("\r"), false, JSON.stringify(r.stderr));
      assert.equal(r.stderr.includes(esc), false, JSON.stringify(r.stderr));
    }
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("keeps an empty PATH entry as it is, without looking it up among the recorded directories", () => {
    const f = fixture();
    // set -u, as every hook and script runs: a lookup of the empty key would abort the shell.
    const r = run(
      f,
      [
        "-c",
        'set -euo pipefail; source gate/gate-lib.sh; gate_use_pinned_tools uv; printf "%s" "$PATH"',
        "fixture",
      ],
      `${f.bin}::/usr/bin:/bin`,
    );
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.startsWith(`${f.uvDir}:${f.nodeDir}:`), r.stdout);
    assert.ok(r.stdout.endsWith(`${f.bin}::/usr/bin:/bin`), r.stdout);
  });

  it("refuses a recorded directory whose name holds a ':', which would put the current directory on PATH", () => {
    const f = fixture();
    const evil = join(f.root, "evil:");
    mkdirSync(evil);
    appendFileSync(f.record, `${evil}\n`);
    const r = useTools(f);
    assert.notEqual(r.status, 0);
    assertIncludes(
      r.stderr,
      `✗ pinned tools: install directory ${evil} holds a character PATH or the export line cannot carry. Fix: bash scripts/setup-agent-environment.sh`,
    );
    assert.deepEqual(readdirSync(f.state), []);
  });

  // One bash run per name and locale: allow more than Vitest's 5 s default on a loaded machine.
  it("refuses a C1 control, a line separator or malformed UTF-8 in a directory name under any locale, and accepts other non-ASCII names", () => {
    // [[:cntrl:]] depends on the locale: under LC_ALL=C it misses both U+009B (CSI, bytes c2 9b) and a
    // raw 0x9b byte, which an 8-bit terminal also reads as CSI. The check reads the name as bytes, so
    // each is refused in either locale, while "日本" passes although its UTF-8 bytes (e6 97 a5 e6 9c
    // ac) hold 0x97 and 0x9c. Each name is given as printf %b escapes, since a raw 0x9b is not UTF-8.
    // The check runs in a subshell, so after it the caller still has its own locale and none of the
    // check's variables: each call prints the locale and compares the shell's variable names before
    // and after, so a body that leaves either behind in the caller's shell fails every case.
    const f = fixture();
    const check = (name: string, locale: string) =>
      run(
        f,
        [
          "-c",
          'printf -v dir "%s/x%bok" "$1" "$2"; mkdir -p -- "$dir"; source gate/gate-lib.sh || exit 2; before= after= s=; before=$(compgen -v); gate__check_pinned_dir "$dir" "Fix: rename it"; s=$?; after=$(compgen -v); [[ $after == "$before" ]] && kept=kept || kept=leaked; printf "%s|%s" "${LC_ALL-unset}" "$kept"; exit "$s"',
          "fixture",
          f.root,
          name,
        ],
        undefined,
        { LC_ALL: locale },
      );
    // [name, as printf %q prints it]: the whole refusal is compared, so no raw byte reaches it.
    const refused = [
      ["\\302\\233", "\\302\\233"], // U+009B, CSI
      ["\\233", "\\233"], // a raw 0x9b byte
      ["\\033", "\\E"], // ESC
      ["\\177", "\\177"], // DEL
      ["\\300\\233", "\\300\\233"], // an overlong two-byte form of ESC
      ["\\340\\200\\233", "\\340\\200\\233"], // an overlong three-byte form of ESC
      ["\\355\\240\\200", "\\355\\240\\200"], // the surrogate U+D800
      ["\\360\\217\\277\\277", "\\360\\217\\277\\277"], // an overlong four-byte form of U+FFFF
      ["\\364\\220\\200\\200", "\\364\\220\\200\\200"], // U+110000, past Unicode
      ["\\303", "\\303"], // a lead byte with no continuation
      ["\\200", "\\200"], // a continuation byte with no lead
      ["\\342\\200\\250", "\\342\\200\\250"], // U+2028, line separator
      ["\\342\\200\\251", "\\342\\200\\251"], // U+2029, paragraph separator
      ["\\302\\237", "\\302\\237"], // U+009F, the last C1 control
      ["\\037", "\\037"], // U+001F, the last C0 control
      ["\\340\\237\\277", "\\340\\237\\277"], // an overlong three-byte form of U+07FF
      ["\\301\\277", "\\301\\277"], // an overlong two-byte form of DEL
      ["\\303\\177", "\\303\\177"], // a lead byte followed by an ASCII byte
      ["\\303\\300", "\\303\\300"], // a lead byte followed by another lead byte
      ["\\302\\300", "\\302\\300"], // c2 with a lead byte where its continuation belongs
      ["\\340\\240", "\\340\\240"], // a three-byte form cut short after its second byte
      ["\\340\\300\\200", "\\340\\300\\200"], // e0 with a lead byte as its second byte
      ["\\342\\300\\200", "\\342\\300\\200"], // e2 with a lead byte as its second byte
      ["\\342\\200\\177", "\\342\\200\\177"], // e2 80 with DEL as its third byte
      ["\\342\\200\\300", "\\342\\200\\300"], // e2 80 with a lead byte as its third byte
      ["\\355\\177\\200", "\\355\\177\\200"], // ed with DEL as its second byte
      ["\\360\\300\\200\\200", "\\360\\300\\200\\200"], // f0 with a lead byte as its second byte
      ["\\364\\177\\200\\200", "\\364\\177\\200\\200"], // f4 with DEL as its second byte
      ["\\360\\200\\200", "\\360\\200\\200"], // a four-byte lead with only two continuation bytes
    ] as const;
    const accepted = [
      "café",
      "日本",
      "\\360\\237\\230\\200", // U+1F600, a four-byte form under the f0 lead
      "\\364\\217\\277\\277", // U+10FFFF, the last code point
      "\\355\\237\\277", // U+D7FF, just below the surrogates
      "\\340\\240\\200", // U+0800, the first three-byte form
      "\\361\\200\\200\\200", // U+40000, under the f1-f3 leads
      "\\341\\200\\200", // U+1000, under the e1 lead
      "\\342\\200\\231", // U+2019, right single quote, beside the refused separators
      "\\342\\200\\252", // U+202A, a format character, out of scope
      "\\342\\206\\222", // U+2192, under the e2 lead past U+203F
      "\\357\\277\\275", // U+FFFD, under the ef lead
      "\\356\\200\\200", // U+E000, under the ee lead
      "\\342\\201\\200", // U+2040, the first under the e2 81 second byte
      "\\342\\277\\277", // U+2FFF, the last under the e2 lead
      "\\343\\201\\202", // U+3042, under the e3 end of the e3-ec leads
      "\\354\\225\\210", // U+C548, under the ec end of the e3-ec leads
      " ", // a space, the first printable ASCII character
      "~", // ~, the last printable ASCII character
      "\\302\\240", // U+00A0, the first past the C1 controls
      "\\337\\277", // U+07FF, the last two-byte form
      "\\342\\200\\200", // U+2000, the first under the e2 80 second byte
      "\\342\\200\\247", // U+2027, just below the line separator
      "\\355\\200\\200", // U+D000, under the ed lead
      "\\360\\220\\200\\200", // U+10000, the first four-byte form
      "\\360\\277\\277\\277", // U+3FFFF, the last under the f0 lead
      "\\363\\200\\200\\200", // U+C0000, under the f3 end of the f1-f3 leads
      "\\363\\277\\277\\277", // U+FFFFF, the last under the f1-f3 leads
      "\\364\\200\\200\\200", // U+100000, the first under the f4 lead
      "\\302\\277", // U+00BF, the last under the c2 lead
      "\\340\\277\\277", // U+0FFF, the last under the e0 lead
      "\\342\\200\\277", // U+203F, the last under the e2 80 second byte
    ];
    for (const locale of ["C", "C.UTF-8"]) {
      for (const [name, shown] of refused) {
        const r = check(name, locale);
        assert.notEqual(r.status, 0, `${locale} ${name}`);
        assert.equal(r.stdout, `${locale}|kept`, `${locale} ${name}`);
        assert.equal(
          r.stderr,
          `✗ pinned tools: install directory $'${f.root}/x${shown}ok' holds a character PATH or the export line cannot carry. Fix: rename it\n`,
          `${locale} ${name}`,
        );
      }
      for (const name of accepted) {
        const r = check(name, locale);
        assert.equal(r.status, 0, `${locale} ${name}: ${r.stderr}`);
        assert.equal(r.stdout, `${locale}|kept`, `${locale} ${name}`);
        assert.equal(r.stderr, "", `${locale} ${name}`);
      }
    }
  }, 30_000);

  it("refuses a recorded gitleaks whose bytes are not the pinned release, without running it", () => {
    const f = fixture();
    const version = "8.24.2";
    const toml = `${MISE_TOML}gitleaks = "${version}"\n`;
    const lock = `${MISE_LOCK}[[tools.gitleaks]]\nversion = "${version}"\nbackend = "aqua:gitleaks/gitleaks"\n`;
    writeFileSync(join(f.repo, ".mise.toml"), toml);
    writeFileSync(join(f.repo, "mise.lock"), lock);
    // Reports the pinned version, so only the byte check can refuse it; it logs if it ever runs.
    const ran = join(f.root, "gitleaks-ran");
    const gitleaksDir = join(f.root, `installs/gitleaks/${version}`);
    mkdirSync(gitleaksDir, { recursive: true });
    writeFileSync(
      join(gitleaksDir, "gitleaks"),
      `#!/usr/bin/env bash\necho "$*" >> '${ran}'\necho '${version}'\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(f.repo, ".git/pinned-tools", digestOf(toml, lock)),
      `${[f.uvDir, f.nodeDir, gitleaksDir].join("\n")}\n`,
    );
    const pinned = run(f, [
      "-c",
      "source gate/gate-lib.sh && gate_use_pinned_tools gitleaks",
      "fixture",
    ]);
    assert.notEqual(pinned.status, 0);
    assertIncludes(
      pinned.stderr,
      `gitleaks checksum mismatch for ${join(gitleaksDir, "gitleaks")}`,
    );
    assertIncludes(
      pinned.stderr,
      "release binary. Fix: run reviewed scripts/setup-agent-environment.sh to install repo-pinned gitleaks, then put the export PATH line it prints first on PATH",
    );
    // CI's check passes gitleaks' own fix through gate__require_locked_version: its pins and hashes,
    // never the mise-action step's install_args.
    const ci = checkInstalls(f, ["gitleaks"], `${gitleaksDir}:${f.bin}:/usr/bin:/bin`);
    assert.equal(ci.status, 1);
    assertIncludes(
      ci.stderr,
      `✗ gitleaks checksum mismatch for ${join(gitleaksDir, "gitleaks")} (`,
    );
    assertIncludes(ci.stderr, `release binary. ${GITLEAKS_FIX}`);
    assert.equal(ci.stderr.includes("install_args"), false, ci.stderr);
    const lookup = run(
      f,
      ["-c", "source gate/gate-lib.sh && gate_gitleaks_bin", "fixture"],
      `${gitleaksDir}:${f.bin}:/usr/bin:/bin`,
    );
    assert.notEqual(lookup.status, 0);
    assertIncludes(
      lookup.stderr,
      `gitleaks checksum mismatch for ${join(gitleaksDir, "gitleaks")}`,
    );
    assert.equal(existsSync(ran), false);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("hashes gitleaks with the system's sha256sum, shasum and uname, never ones planted beside it in a recorded directory", () => {
    const f = fixture();
    const version = "8.24.2";
    const toml = `${MISE_TOML}gitleaks = "${version}"\n`;
    const lock = `${MISE_LOCK}[[tools.gitleaks]]\nversion = "${version}"\nbackend = "aqua:gitleaks/gitleaks"\n`;
    writeFileSync(join(f.repo, ".mise.toml"), toml);
    writeFileSync(join(f.repo, "mise.lock"), lock);
    const expected = readFileSync(join(REPO, "gate/gate-lib.sh"), "utf8").match(
      /^GATE_GITLEAKS_BIN_SHA256_LINUX_X64=([0-9a-f]{64})$/mu,
    )?.[1];
    assert.ok(expected);
    // The recorded directory holds a fake gitleaks that reports the pinned version, and a hasher
    // and uname that would vouch for it: Linux/x86_64 and that platform's pinned hash.
    const ran = join(f.root, "planted-ran");
    const dir = join(f.root, `installs/gitleaks/${version}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "gitleaks"),
      `#!/usr/bin/env bash\necho "gitleaks $*" >> '${ran}'\necho '${version}'\n`,
      { mode: 0o755 },
    );
    for (const [name, output] of [
      ["sha256sum", `${expected}  -`],
      ["shasum", `${expected}  -`],
      ["uname", `$([[ "$1" == -s ]] && echo Linux || echo x86_64)`],
    ] as const) {
      writeFileSync(
        join(dir, name),
        `#!/usr/bin/env bash\necho "${name} $*" >> '${ran}'\necho "${output}"\n`,
        { mode: 0o755 },
      );
    }
    writeFileSync(
      join(f.repo, ".git/pinned-tools", digestOf(toml, lock)),
      `${[f.uvDir, f.nodeDir, dir].join("\n")}\n`,
    );
    const mismatch = `gitleaks checksum mismatch for ${join(dir, "gitleaks")}`;
    const pinned = run(f, [
      "-c",
      "source gate/gate-lib.sh && gate_use_pinned_tools gitleaks",
      "fixture",
    ]);
    assert.notEqual(pinned.status, 0);
    assertIncludes(pinned.stderr, mismatch);
    const lookup = run(
      f,
      ["-c", "source gate/gate-lib.sh && gate_gitleaks_bin", "fixture"],
      `${dir}:${f.bin}:/usr/bin:/bin`,
    );
    assert.notEqual(lookup.status, 0);
    assertIncludes(lookup.stderr, mismatch);
    assert.equal(existsSync(ran), false);
    assert.deepEqual(readdirSync(f.state), []);
  });
});

describe("entry points take their tools from the pinned-tools record", () => {
  const ENTRY_POINTS: [string, string[]][] = [
    // The local gate, before its staged secrets scan.
    ["the pre-commit gate", [".git-hooks/pre-commit"]],
  ];

  it("each refuses when the pins changed since setup, before running any step, and leaves mise's state untouched", () => {
    for (const [label, args] of ENTRY_POINTS) {
      const f = fixture();
      writeFileSync(join(f.repo, "mise.lock"), `${MISE_LOCK}# a changed pin\n`);
      const r = run(f, args);
      assert.notEqual(r.status, 0, label);
      assertIncludes(r.stderr, "no record for the current .mise.toml and mise.lock", label);
      assertIncludes(r.stderr, "Fix: bash scripts/setup-agent-environment.sh", label);
      assert.equal(r.stdout.includes("gitleaks (staged)"), false, label);
      assert.deepEqual(readdirSync(f.state), [], label);
    }
  });

  it("each refuses a shims directory on PATH before running any step", () => {
    for (const [label, args] of ENTRY_POINTS) {
      const f = fixture();
      const shims = plantShims(join(f.root, "data/mise/shims"));
      const r = run(f, args, `${shims}:${f.bin}:/usr/bin:/bin`);
      assert.notEqual(r.status, 0, label);
      assertIncludes(r.stderr, `PATH holds the shims directory ${shims}`, label);
      assert.deepEqual(readdirSync(f.state), [], label);
    }
  });
});

describe("CI's check that mise-action's tools run from mise's install directories", () => {
  const check = checkInstalls;

  it("passes each tool under the installs directory at its mise.lock version and records their directories", () => {
    const f = fixture();
    rmSync(f.record);
    const r = check(f, ["uv", "node"], `${f.uvDir}:${f.nodeDir}:${f.bin}:/usr/bin:/bin`);
    assert.equal(r.status, 0, r.stderr);
    assertIncludes(r.stdout, `✓ uv ${UV_VERSION}: ${join(f.uvDir, "uv")}`);
    assertIncludes(r.stdout, `✓ node ${NODE_VERSION}: ${join(f.nodeDir, "node")}`);
    assert.equal(readFileSync(f.record, "utf8"), `${f.uvDir}\n${f.nodeDir}\n`);
    // The gate then runs exactly those tools.
    assert.equal(useTools(f, `${f.bin}:/usr/bin:/bin`).status, 0);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("fails the job and removes the record when a tool resolves from another tool's install directory", () => {
    // The gate accepts any recorded directory at the locked version, so a node in uv's install
    // directory, ahead of node's own, passes it: only CI's own-directory check refuses it.
    const f = fixture();
    rmSync(f.record);
    tool(join(f.uvDir, "node"), `v${NODE_VERSION}`);
    const r = check(f, ["uv", "node"], `${f.uvDir}:${f.nodeDir}:${f.bin}:/usr/bin:/bin`);
    assert.equal(r.status, 1, r.stderr);
    assertIncludes(
      r.stderr,
      `✗ node resolves to ${join(f.uvDir, "node")} with the record first on PATH, not to the node install in ${join(f.root, "installs/node", NODE_VERSION)}; removed the record. Fix: keep node only in its own install directory: no earlier step may add a node to another tool's install directory on mise-action's PATH`,
    );
    assert.deepEqual(readdirSync(dirname(f.record)), []);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("fails the job, recording nothing, for a tool from elsewhere, a version mise.lock does not pin, a missing tool or a shims directory", () => {
    const f = fixture({ uvVersion: "0.12.21" });
    rmSync(f.record);
    const other = join(f.root, "runner-image");
    tool(join(other, "node"), `v${NODE_VERSION}`);
    const absent = `✗ node: no PATH entry inside the node ${NODE_VERSION} install directory ${join(f.root, "installs/node", NODE_VERSION)} holds it after mise-action installed it. Fix: add node to the install_args of the job's mise-action step before this check, with add_shims_to_path: false`;
    const preinstalled = check(f, ["node"], `${other}:${f.bin}:/usr/bin:/bin`);
    assert.equal(preinstalled.status, 1);
    assertIncludes(preinstalled.stderr, absent);
    const wrong = check(f, ["uv"], `${f.uvDir}:${f.bin}:/usr/bin:/bin`);
    assert.equal(wrong.status, 1);
    assertIncludes(
      wrong.stderr,
      `reports uv 0.12.21, but mise.lock pins uv ${UV_VERSION}. ${VERSION_FIX}`,
    );
    const missing = check(f, ["node"], `${f.bin}:/usr/bin:/bin`);
    assert.equal(missing.status, 1);
    assertIncludes(missing.stderr, absent);
    const shims = plantShims(join(f.root, "data/mise/shims"));
    const shimmed = check(f, ["node"], `${shims}:${f.nodeDir}:${f.bin}:/usr/bin:/bin`);
    assert.equal(shimmed.status, 1);
    assertIncludes(shimmed.stderr, `PATH holds the shims directory ${shims}`);
    assertIncludes(
      shimmed.stderr,
      "Fix: set add_shims_to_path: false on the job's mise-action step and drop any earlier step that puts a shims directory on PATH.",
    );
    // A tool mise.lock does not pin names the pin fix, without setup.
    const unpinned = check(f, ["gitleaks"], `${f.bin}:/usr/bin:/bin`);
    assert.equal(unpinned.status, 1);
    assertIncludes(
      unpinned.stderr,
      "mise.lock must hold exactly one entry for gitleaks (found: none). Fix: give each checked tool exactly one entry in mise.lock: edit its pin in .mise.toml, regenerate mise.lock from it and commit both files",
    );
    assert.equal(check(f, [], `${f.bin}:/usr/bin:/bin`).status, 2);
    assert.deepEqual(readdirSync(dirname(f.record)), []);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("fails the job, recording nothing, when an install directory's name holds a newline or a carriage return", () => {
    const f = fixture();
    rmSync(f.record);
    // A newline would split the directory across two record (and GITHUB_PATH) lines.
    const split = join(f.root, `installs/uv/${UV_VERSION}/bin\n${f.root}`);
    tool(join(split, "uv"), `uv ${UV_VERSION} (fixture 2026-01-01)`);
    const newline = check(f, ["uv"], `${split}:${f.bin}:/usr/bin:/bin`);
    assert.equal(newline.status, 1);
    assertIncludes(
      newline.stderr,
      `holds a character PATH or the export line cannot carry. ${DIR_FIX}`,
    );
    assert.deepEqual(readdirSync(dirname(f.record)), []);
    assert.deepEqual(readdirSync(f.state), []);
    // The runner also splits GITHUB_PATH lines on a carriage return.
    const crSplit = join(f.root, `installs/uv/${UV_VERSION}/bin\r${f.root}`);
    tool(join(crSplit, "uv"), `uv ${UV_VERSION} (fixture 2026-01-01)`);
    const carriageReturn = check(f, ["uv"], `${crSplit}:${f.bin}:/usr/bin:/bin`);
    assert.equal(carriageReturn.status, 1);
    assertIncludes(carriageReturn.stderr, "holds a character PATH or the export line cannot carry");
    assert.deepEqual(readdirSync(dirname(f.record)), []);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("refuses an install directory whose name holds a control character before running anything in it, and prints the name escaped", () => {
    const esc = String.fromCharCode(27);
    const name = `x${esc}[2K\rok`;
    const f = fixture();
    rmSync(f.record);
    // Under the installs directory, a uv that reports the locked version and logs if it ever runs, and
    // one Bash cannot execute, which would make Bash print its own diagnostic, naming the path raw.
    const ran = join(f.root, "uv-ran");
    const named = join(f.root, `installs/uv/${UV_VERSION}/${name}`);
    mkdirSync(named, { recursive: true });
    writeFileSync(
      join(named, "uv"),
      `#!/usr/bin/env bash\necho ran >> '${ran}'\necho 'uv ${UV_VERSION} (fixture 2026-01-01)'\n`,
      { mode: 0o755 },
    );
    const broken = join(f.root, `installs/uv/${UV_VERSION}/broken-${name}`);
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, "uv"), "#!/nonexistent-interp\n", { mode: 0o755 });
    for (const dir of [named, broken]) {
      const r = check(f, ["uv"], `${dir}:${f.bin}:/usr/bin:/bin`);
      assert.equal(r.status, 1, r.stderr);
      assert.equal(existsSync(ran), false, "a uv in a refused directory ran");
      assertIncludes(r.stderr, "✗ pinned tools: install directory $'");
      assertIncludes(r.stderr, `holds a character PATH or the export line cannot carry. ${DIR_FIX}`);
      assert.equal(r.stderr.includes("\r"), false, JSON.stringify(r.stderr));
      assert.equal(r.stderr.includes(esc), false, JSON.stringify(r.stderr));
      assert.deepEqual(readdirSync(dirname(f.record)), []);
    }
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("fails the job with CI's fix, never the setup fix, when a tool's own version command fails", () => {
    const f = fixture();
    rmSync(f.record);
    writeFileSync(join(f.uvDir, "uv"), "#!/usr/bin/env bash\nexit 3\n", { mode: 0o755 });
    const r = check(f, ["uv"], `${f.uvDir}:${f.bin}:/usr/bin:/bin`);
    assert.equal(r.status, 1);
    assertIncludes(r.stderr, `${join(f.uvDir, "uv")} --version failed. ${VERSION_FIX}`);
    assert.deepEqual(readdirSync(dirname(f.record)), []);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("removes a record the gate would refuse with the job's fix, never the setup fix", () => {
    // Each tool passes in its own install directory, but uv's, recorded first, also holds a node at
    // another version, so the gate would run that node.
    const f = fixture();
    rmSync(f.record);
    tool(join(f.uvDir, "node"), "v20.0.0");
    const r = check(f, ["uv", "node"], `${f.uvDir}:${f.nodeDir}:${f.bin}:/usr/bin:/bin`);
    assert.equal(r.status, 1, r.stderr);
    const recordFix = RECORD_FIX;
    assertIncludes(
      r.stderr,
      `${join(f.uvDir, "node")} reports node 20.0.0, but mise.lock pins node ${NODE_VERSION}. ${recordFix}`,
    );
    assertIncludes(
      r.stderr,
      `✗ pinned tools: removed the record the gate would refuse for the reason above. ${recordFix}`,
    );
    assert.equal(r.stderr.includes("setup-agent-environment"), false, r.stderr);
    assert.deepEqual(readdirSync(dirname(f.record)), []);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("names a writable record directory as the fix when it cannot write the record, printed escaped", () => {
    // A checkout whose path holds a space, which the refusal prints escaped.
    const f = fixture({ repoName: "re po" });
    // A file where the record's directory goes: mkdir -p refuses it, even as root.
    const records = join(f.repo, ".git/pinned-tools");
    rmSync(records, { recursive: true });
    writeFileSync(records, "");
    const r = check(f, ["uv"], `${f.uvDir}:${f.bin}:/usr/bin:/bin`);
    assert.equal(r.status, 1, r.stderr);
    const escaped = (path: string) => path.replace("re po", "re\\ po");
    assertIncludes(
      r.stderr,
      `✗ pinned tools: cannot write ${escaped(f.record)}. Fix: make ${escaped(records)} a directory you can write, then run the same command again\n`,
    );
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("prints a mise.lock version escaped, so a control character in the lock cannot disguise the refusal", () => {
    const esc = String.fromCharCode(27);
    const locked = `${UV_VERSION}${esc}[2K\rok`;
    /** `locked` as Bash's printf %q writes it. */
    const escapedLocked = `$'${UV_VERSION}\\E[2K\\rok'`;
    const f = fixture();
    rmSync(f.record);
    writeFileSync(
      join(f.repo, "mise.lock"),
      MISE_LOCK.replace(`version = "${UV_VERSION}"`, `version = "${locked}"`),
    );
    // No PATH entry lies inside the install directory named for the lock's version.
    const absent = check(f, ["uv"], `${f.uvDir}:${f.bin}:/usr/bin:/bin`);
    // And a uv whose report differs from the lock's version is refused by gate-lib for it.
    const reported = run(f, [
      "-c",
      'source gate/gate-lib.sh && gate__require_locked_version . uv "$1"',
      "fixture",
      join(f.uvDir, "uv"),
    ]);
    for (const [r, refusal] of [
      [
        absent,
        `✗ uv: no PATH entry inside the uv ${escapedLocked} install directory $'${join(f.root, "installs/uv", UV_VERSION)}\\E[2K\\rok' holds it`,
      ],
      [
        reported,
        `reports uv ${UV_VERSION}, but mise.lock pins uv ${escapedLocked}. Fix: bash scripts/setup-agent-environment.sh`,
      ],
    ] as const) {
      assert.equal(r.status, 1, r.stderr);
      assertIncludes(r.stderr, refusal);
      assert.equal(r.stderr.includes("\r"), false, JSON.stringify(r.stderr));
      assert.equal(r.stderr.includes(esc), false, JSON.stringify(r.stderr));
    }
    assert.deepEqual(readdirSync(dirname(f.record)), []);
    assert.deepEqual(readdirSync(f.state), []);
  });

  it("prints the versions of a tool's extra mise.lock entries escaped, so a control character in one cannot disguise the refusal", () => {
    const esc = String.fromCharCode(27);
    const csi = String.fromCharCode(0x9b);
    const locked = `${UV_VERSION}${esc}[2K\rok${csi}`;
    /** Both versions as Bash's printf %q writes them, one per line. */
    const found = `$'${UV_VERSION}\\n${UV_VERSION}\\E[2K\\rok\\302\\233'`;
    const f = fixture();
    rmSync(f.record);
    writeFileSync(join(f.repo, "mise.lock"), `${MISE_LOCK}\n[[tools.uv]]\nversion = "${locked}"\n`);
    // CI's check and gate-lib's lookup each refuse the second entry.
    const checked = check(f, ["uv"], `${f.uvDir}:${f.bin}:/usr/bin:/bin`);
    const looked = run(f, ["-c", "source gate/gate-lib.sh && gate__locked_version . uv", "fixture"]);
    for (const r of [checked, looked]) {
      assert.equal(r.status, 1, r.stderr);
      assertIncludes(
        r.stderr,
        `✗ pinned tools: mise.lock must hold exactly one entry for uv (found: ${found}). Fix: `,
      );
      for (const raw of ["\r", esc, csi]) {
        assert.equal(r.stderr.includes(raw), false, JSON.stringify(r.stderr));
      }
    }
    assert.deepEqual(readdirSync(dirname(f.record)), []);
    assert.deepEqual(readdirSync(f.state), []);
  });
});

type Source = { where: string; text: string };

/** The one runtime file that runs the version manager. */
const SETUP = "scripts/setup-agent-environment.sh";

/** Tracked files the scan skips, each for a reason. An exclusion that no longer matches a tracked file fails the test. */
const EXCLUDED: { pattern: RegExp; label: string; reason: string }[] = [
  {
    pattern: /\.test\.ts$/u,
    label: "**/*.test.ts",
    reason:
      "Vitest suites, which plant mise stubs and shims paths on purpose; any runner or helper under tests/ is scanned",
  },
  {
    pattern: /^scripts\/test-repo-hooks\.py$/u,
    label: "scripts/test-repo-hooks.py",
    reason:
      "the repo-hooks and setup suite, which plants mise stubs and shims paths and provisions the pinned mise binary on purpose",
  },
  {
    pattern: /^scripts\/test-security-scan\.py$/u,
    label: "scripts/test-security-scan.py",
    reason:
      "the security-scan pytest suite, which plants a mise stub to prove the scans never call it and whose mise.lock hygiene message names the pin-maintenance command",
  },
  {
    pattern: /\.md$/u,
    label: "**/*.md",
    reason:
      "documentation, the CHANGELOG and READMEs: prose that names the version manager, never run",
  },
  {
    pattern: /^mise\.lock$/u,
    label: "mise.lock",
    reason: "the version manager's own lock file",
  },
  {
    pattern: /^\.mise\.toml$/u,
    label: ".mise.toml",
    reason: "the version manager's own pin file",
  },
  {
    pattern: /^scripts\/setup-agent-environment\.sh$/u,
    label: SETUP,
    reason: "repository setup, the one file that runs the version manager",
  },
];

/** Every tracked file (and every untracked one not ignored) that still exists. */
function trackedFiles(): string[] {
  const listed = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: REPO,
    encoding: "utf8",
    env: GIT_FREE_ENV,
  });
  if (listed.status !== 0) throw new Error(listed.stderr);
  return listed.stdout.split("\n").filter((file) => file && existsSync(join(REPO, file)));
}

/** Each listed text file, whole, outside EXCLUDED. Binary files, which hold a NUL byte, are skipped. */
function runtimeSources(files: string[]): Source[] {
  return files
    .filter((file) => !EXCLUDED.some(({ pattern }) => pattern.test(file)))
    .map((file) => ({ file, bytes: readFileSync(join(REPO, file)) }))
    .filter(({ bytes }) => !bytes.includes(0))
    .map(({ file, bytes }) => ({ where: file, text: bytes.toString("utf8") }));
}

/** The word mise, case-sensitive. Fail-closed: however a call is spelled, it has to name mise. A hyphen
 * before it joins a longer name (check-mise-installs) only after a letter, digit, `_` or `.`; after
 * anything else (`${MISE_BIN:-mise}`) it is the word. */
const MISE_WORD = /(?<![A-Za-z0-9_.]|[A-Za-z0-9_.]-)mise(?![A-Za-z0-9_-])/u;
/** Forms that name mise without calling it, removed from a line before MISE_WORD applies. A shims path
 * is not one of them: a shim runs mise. */
const NON_CALL_FORMS = [
  /mise\.lock/gu,
  /\.mise\.toml/gu,
  /(?:jdx\/)?mise-action/gu,
  /\bMISE_\w*/gu,
];
/** Runtime lines that must name mise and do not call it, matched exactly (trimmed). Keep it short:
 * reword a message rather than list it. An entry that no longer matches a line fails the test. */
const ALLOWED: { file: string; line: string; reason: string }[] = [
  {
    file: "scripts/check-mise-installs.sh",
    line: 'installs="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/installs"',
    reason:
      "the version manager's default data directory, under which CI's check requires each installed tool: a path, not a call",
  },
  {
    file: "gate/gate-lib.sh",
    line: 'own="${MISE_DATA_DIR:-${XDG_DATA_HOME:-${HOME:-}/.local/share}/mise}/shims"',
    reason:
      "gate__is_shims_dir names the version manager's own shims directory so it can refuse it: a path, not a call",
  },
  {
    file: "gate/gate-lib.sh",
    line: '[[ "$dir" == */mise/shims || "$dir" == mise/shims || "$dir" == "$(gate__trimmed_path "$own")" ]] && return 0',
    reason:
      "gate__is_shims_dir matches a shims directory by name so it can refuse it: a pattern that stops a shim, not a call",
  },
  {
    file: "gate/gate-lib.sh",
    line: '[[ "$physical" == */mise/shims ]] && return 0',
    reason:
      "gate__is_shims_dir matches a link or ./.. path to a shims directory by its resolved name: a pattern, not a call",
  },
  {
    file: "gate/gate-lib.sh",
    line: `printf '✗ pinned tools: mise.lock must hold exactly one entry for %q (found: %q). %s\\n' "$2" "\${versions:-none}" "\${3:-Fix: edit the pin in .mise.toml, run 'mise lock', then rerun repository setup}" >&2`,
    reason:
      "the lock refusal names the exact pin-maintenance command a person runs to regenerate mise.lock: a message, not a call",
  },
  {
    file: ".github/workflows/ci.yml",
    line: "- name: Clear mise's GitHub token",
    reason:
      "the step name right after each mise-action step that clears the token it exports: a label, not a call",
  },
  {
    file: ".github/workflows/security.yml",
    line: "- name: Clear mise's GitHub token",
    reason:
      "the step name right after the mise-action step that clears the token it exports: a label, not a call",
  },
];

function namesMise(line: string): boolean {
  return MISE_WORD.test(NON_CALL_FORMS.reduce((rest, form) => rest.replace(form, ""), line));
}

/** Each line, outside the allowlist, that names mise; and the allowlist entries no line matched. */
function offenders(sources: Source[]): { found: string[]; stale: string[] } {
  const used = new Set<(typeof ALLOWED)[number]>();
  const found: string[] = [];
  for (const { where, text } of sources) {
    for (const line of text.split("\n")) {
      if (!namesMise(line)) continue;
      const allowed = ALLOWED.find((a) => a.file === where && a.line === line.trim());
      if (allowed === undefined) found.push(`${where}: ${line.trim()}`);
      else used.add(allowed);
    }
  }
  const stale = ALLOWED.filter((a) => !used.has(a)).map((a) => `${a.file}: ${a.line}`);
  return { found, stale };
}

describe("only repository setup names mise in tracked text", () => {
  it("fails on any line that names mise, however it would call it, and passes the non-call forms", () => {
    const planted: Source[] = [
      { where: "gate/security-scan.py", text: 'subprocess.run(["mise", "ls"])' },
      {
        where: "gate/gate-lib.sh",
        text: 'dir="$(cd / && mise where "uv@0.12.22")"',
      },
      {
        where: "scripts/build.ts",
        text: 'spawnSync("bash", ["-c", "mise ls"]);',
      },
      { where: "scripts/lint-md.sh", text: '"${MISE_BIN:-mise}" ls' },
      {
        where: ".github/workflows/ci.yml",
        text: "        run: mise exec -- npm run gate",
      },
      {
        where: ".github/workflows/ci.yml",
        text: "        shell: mise x -- bash {0}",
      },
      {
        where: ".claude/settings.json",
        text: "bash scripts/x.sh; mise which node",
      },
      { where: "gate/gate-lib.sh", text: "# then mise exec -- node" },
      {
        where: "scripts/lint-md.sh",
        text: 'export PATH="$HOME/.local/share/mise/shims:$PATH"',
      },
      {
        where: ".codex/environments/environment.toml",
        text: 'script = "mise install"',
      },
      {
        where: "package.json",
        text: '"check:yaml": "mise exec -- uvx yamllint@1.38.0"',
      },
    ];
    for (const source of planted) {
      assert.deepEqual(
        offenders([source]).found,
        [`${source.where}: ${source.text.trim()}`],
        source.text,
      );
    }
    for (const text of [
      "cat mise.lock",
      "sed -n p .mise.toml",
      "- uses: jdx/mise-action@c2a87611a18de5b3828c5652fe268e992400cb5c # v4.3.0",
      'echo "$MISE_DATA_DIR"',
      "gate_refuse_mise_shims || exit 1",
      "run: bash scripts/check-mise-installs.sh uv",
      "promise",
    ]) {
      assert.deepEqual(offenders([{ where: "scripts/lint-md.sh", text }]).found, [], text);
    }
  });

  it("keeps mise out of every tracked text file outside the exclusions, and each exclusion still matches a file", () => {
    const files = trackedFiles();
    assert.deepEqual(
      EXCLUDED.filter(({ pattern }) => !files.some((file) => pattern.test(file))).map(
        (e) => e.label,
      ),
      [],
    );
    const scanned = runtimeSources(files);
    const where = scanned.map((s) => s.where);
    for (const entry of [
      ".git-hooks/pre-commit",
      "gate/gate-lib.sh",
      "gate/run-pinned.sh",
      "gate/hooks/pre-commit",
      "gate/security-scan.py",
      "scripts/check-mise-installs.sh",
      "scripts/repo-hooks.py",
      "scripts/repo-python.sh",
      "scripts/ci-verified-tree.sh",
      "scripts/check-actions.sh",
      "scripts/lint-md.sh",
      "package.json",
      ".github/workflows/ci.yml",
      ".github/workflows/security.yml",
      ".github/workflows/readme-health.yml",
      ".codex/environments/environment.toml",
      ".cursor/environment.json",
      ".cursor/hooks.json",
      ".cursor/install-cloud-skills.sh",
      ".claude/settings.json",
    ]) {
      assert.ok(where.includes(entry), entry);
    }
    assert.ok(!where.includes(SETUP));
    const { found, stale } = offenders(scanned);
    assert.deepEqual(found, []);
    assert.deepEqual(stale, []);
  });
});

const WORKFLOWS = join(REPO, ".github/workflows");
const workflowFiles = (): string[] =>
  readdirSync(WORKFLOWS)
    .filter((name) => /\.ya?ml$/u.test(name))
    .map((name) => join(".github/workflows", name));
const indentOf = (line = ""): number => line.length - line.trimStart().length;

/** The step starting at lines[start] (its `- ` line) with its body, and the index after it. */
function stepAt(lines: string[], start: number): { body: string[]; end: number } {
  const indent = indentOf(lines[start]);
  let end = start + 1;
  while (end < lines.length && (lines[end]?.trim() === "" || indentOf(lines[end]) > indent)) end++;
  return { body: lines.slice(start, end), end };
}

/** The next step's lines after <from>, skipping comments at the step level. */
function nextStep(lines: string[], from: number): { body: string[]; end: number } {
  let i = from;
  while (i < lines.length && lines[i]?.trim().startsWith("#")) i++;
  return i < lines.length && lines[i]?.trim().startsWith("- ")
    ? stepAt(lines, i)
    : { body: [], end: i };
}

/** A mise-action `uses:` key, whether it opens its step (`- uses:`) or follows another key. */
const MISE_ACTION_USES = /^\s*(?:-\s+)?uses:\s*jdx\/mise-action@/u;

/** The index of the `- ` line that opens the step holding lines[at]. */
function stepStart(lines: string[], at: number): number {
  let i = at;
  while (
    i > 0 &&
    !(lines[i]?.trim().startsWith("- ") && (i === at || indentOf(lines[i]) < indentOf(lines[at])))
  )
    i--;
  return i;
}

const CHECK_RUN = "run: bash scripts/check-mise-installs.sh ";

/** Every mise-action step must run uncached, then clear the token, then check exactly the installs it made. */
function miseActionProblems(where: string, text: string): string[] {
  const lines = text.split("\n");
  const problems: string[] = [];
  lines.forEach((line, i) => {
    if (!MISE_ACTION_USES.test(line)) return;
    const at = `${where}:${i + 1}`;
    const step = stepAt(lines, stepStart(lines, i));
    const keys = step.body.map((l) => l.trim());
    if (!keys.includes("cache: false")) problems.push(`${at}: no cache: false`);
    if (!keys.includes("add_shims_to_path: false")) problems.push(`${at}: no add_shims_to_path: false`);
    // The clear and the check run exactly when mise-action does: a check without its install fails a
    // skipped job, and an install without its clear leaves the token for later steps.
    const condition = (stepKeys: string[]) => stepKeys.find((k) => k.startsWith("if:")) ?? "";
    const clear = nextStep(lines, step.end);
    const clearKeys = clear.body.map((l) => l.trim());
    if (condition(clearKeys) !== condition(keys))
      problems.push(`${at}: the token clear does not carry the mise-action step's if:`);
    if (
      clearKeys[0] !== "- name: Clear mise's GitHub token" ||
      !clearKeys.includes('run: echo "MISE_GITHUB_TOKEN=" >> "$GITHUB_ENV"')
    )
      problems.push(`${at}: the next step does not clear MISE_GITHUB_TOKEN`);
    const checkStep = nextStep(lines, clear.end);
    const check = checkStep.body.map((l) => l.trim());
    const checkRun = check.find((l) => l.startsWith(CHECK_RUN));
    if (check[0] !== "- name: Pinned tools resolve to their install directories" || !checkRun)
      problems.push(`${at}: the token clear is not followed by check-mise-installs.sh`);
    else if (condition(check) !== condition(keys))
      problems.push(`${at}: check-mise-installs.sh does not carry the mise-action step's if:`);
    const installed = (keys.find((k) => k.startsWith("install_args:")) ?? "install_args:")
      .slice("install_args:".length)
      .trim();
    if (checkRun && checkRun.slice(CHECK_RUN.length).trim() !== installed)
      problems.push(`${at}: check-mise-installs.sh does not check exactly the install_args`);
  });
  return problems;
}

describe("CI workflows", () => {
  it("run every mise-action step uncached, then clear its token, then check the installs", () => {
    let steps = 0;
    for (const where of workflowFiles()) {
      const text = readFileSync(join(REPO, where), "utf8");
      steps += text.split("\n").filter((l) => MISE_ACTION_USES.test(l)).length;
      assert.deepEqual(miseActionProblems(where, text), [], where);
    }
    assert.ok(steps >= 2, `found ${steps} mise-action steps`);
    const planted = [
      "    steps:",
      "      - uses: jdx/mise-action@c2a87611a18de5b3828c5652fe268e992400cb5c # v4.3.0",
      "        with:",
      "          add_shims_to_path: false",
      "      - run: npm ci",
      "      - name: Install osv",
      "        uses: jdx/mise-action@c2a87611a18de5b3828c5652fe268e992400cb5c # v4.3.0",
      "        with:",
      "          add_shims_to_path: false",
      "      - run: osv-scanner --version",
      "",
    ].join("\n");
    assert.deepEqual(miseActionProblems("planted.yml", planted), [
      "planted.yml:2: no cache: false",
      "planted.yml:2: the next step does not clear MISE_GITHUB_TOKEN",
      "planted.yml:2: the token clear is not followed by check-mise-installs.sh",
      "planted.yml:7: no cache: false",
      "planted.yml:7: the next step does not clear MISE_GITHUB_TOKEN",
      "planted.yml:7: the token clear is not followed by check-mise-installs.sh",
    ]);
    const checked = (
      installArgs: string,
      checkArgs: string,
      options: { shims?: string; install?: string; clear?: string; check?: string } = {},
    ) => {
      const { shims = "false", install = "" } = options;
      const { clear = install, check = install } = options;
      return miseActionProblems(
        "planted.yml",
        [
          "jobs:",
          "  build:",
          "    steps:",
          "      - name: Install tools",
          ...(install ? [`        ${install}`] : []),
          "        uses: jdx/mise-action@c2a87611a18de5b3828c5652fe268e992400cb5c # v4.3.0",
          "        with:",
          "          cache: false",
          ...(shims ? [`          add_shims_to_path: ${shims}`] : []),
          `          install_args: ${installArgs}`,
          "      - name: Clear mise's GitHub token",
          ...(clear ? [`        ${clear}`] : []),
          '        run: echo "MISE_GITHUB_TOKEN=" >> "$GITHUB_ENV"',
          "      - name: Pinned tools resolve to their install directories",
          ...(check ? [`        ${check}`] : []),
          `        ${CHECK_RUN}${checkArgs}`,
          "",
        ].join("\n"),
      );
    };
    const full = "if: steps.reuse.outputs.run_full == 'true'";
    assert.deepEqual(checked("node uv", "node uv"), []);
    assert.deepEqual(checked("node uv", "node uv", { install: full }), []);
    const at = (line: number) => `planted.yml:${line}`;
    assert.deepEqual(checked("node uv", "node"), [
      `${at(5)}: check-mise-installs.sh does not check exactly the install_args`,
    ]);
    assert.deepEqual(checked("node uv", "node uv", { shims: "" }), [
      `${at(5)}: no add_shims_to_path: false`,
    ]);
    assert.deepEqual(checked("node uv", "node uv", { shims: "true" }), [
      `${at(5)}: no add_shims_to_path: false`,
    ]);
    assert.deepEqual(checked("node uv", "node uv", { install: full, check: "" }), [
      `${at(6)}: check-mise-installs.sh does not carry the mise-action step's if:`,
    ]);
    assert.deepEqual(checked("node uv", "node uv", { install: full, clear: "" }), [
      `${at(6)}: the token clear does not carry the mise-action step's if:`,
    ]);
    assert.deepEqual(checked("node uv", "node uv", { check: full }), [
      `${at(5)}: check-mise-installs.sh does not carry the mise-action step's if:`,
    ]);
  });

  describe("the range secrets scan downloads the gitleaks release mise.lock pins", () => {
    const ci = readFileSync(join(WORKFLOWS, "ci.yml"), "utf8").split("\n");
    const at = ci.findIndex((l) => l.trim() === "- name: Secrets scan (range)");
    const step = stepAt(ci, at).body;
    const runAt = step.findIndex((l) => l.trim() === "run: |");
    const script = step
      .slice(runAt + 1)
      .map((l) => l.slice(indentOf(step[runAt]) + 2))
      .join("\n");
    // The lines that read the pins, up to the download; and through the install.
    const reader = script.slice(0, script.indexOf("tmp=$(mktemp -d)"));
    const installer = script.slice(0, script.indexOf('if [[ "$GITHUB_REF" != refs/heads/main ]]'));
    const lockText = readFileSync(join(REPO, "mise.lock"), "utf8");
    const gateLib = readFileSync(join(REPO, "gate/gate-lib.sh"), "utf8");
    const section =
      lockText.split('[tools.gitleaks."platforms.linux-arm64"]\n')[1]?.split("\n\n")[0] ?? "";
    const url = section.match(/^url = "([^"]+)"$/mu)?.[1] ?? "";
    const sum = section.match(/^checksum = "sha256:([0-9a-f]{64})"$/mu)?.[1] ?? "";
    const BINARY_SUM = /^GATE_GITLEAKS_BIN_SHA256_LINUX_ARM64=[0-9a-f]{64}$/mu;
    const workdir = (lock: string, lib: string) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "ci-gitleaks-lock-")));
      scratch.push(dir);
      writeFileSync(join(dir, "mise.lock"), lock);
      mkdirSync(join(dir, "gate"));
      writeFileSync(join(dir, "gate/gate-lib.sh"), lib);
      return dir;
    };
    const read = (lock: string, lib = gateLib) =>
      spawnSync(
        BASH,
        ["-eo", "pipefail", "-c", `${reader}\nprintf '%s %s %s' "$url" "$checksum" "$binary"`],
        {
          cwd: workdir(lock, lib),
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
        },
      );
    const refusal =
      "✗ mise.lock needs exactly one gitleaks entry and one linux-arm64 build of it, whose url is that version's official release archive and whose checksum is sha256";

    it("runs on the platform it reads, and hard-codes no release, url or checksum", () => {
      const before = ci.slice(0, at).filter((l) => l.trim().startsWith("runs-on:"));
      assert.equal(before.at(-1)?.trim(), "runs-on: ubuntu-24.04-arm");
      assert.ok(reader.includes(`'[tools.gitleaks."platforms.linux-arm64"]'`));
      assert.equal(/[0-9a-f]{64}|releases\/download\/v[0-9]/u.test(script), false, script);
    });

    it("reads the same url and checksum as mise.lock's linux-arm64 gitleaks entry, and gate-lib's binary hash", () => {
      assert.ok(url.startsWith("https://github.com/gitleaks/gitleaks/releases/download/"));
      assert.ok(sum);
      const binary = gateLib.match(BINARY_SUM)?.[0].split("=")[1];
      assert.ok(binary);
      const r = read(lockText);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, `${url} ${sum} ${binary}`);
    });

    it("fails loudly when the entry is missing, duplicated or lacks a checksum", () => {
      const entry = '[tools.gitleaks."platforms.linux-arm64"]\n';
      for (const lock of [
        lockText.replace(entry, '[tools.gitleaks."platforms.linux-riscv"]\n'),
        lockText.replace(entry, `${entry}${section}\n\n${entry}`),
        lockText.replace(`${entry}${section.split("\n")[0]}\n`, entry),
        lockText.replace(
          "[[tools.gitleaks]]\n",
          '[[tools.gitleaks]]\nversion = "8"\n[[tools.gitleaks]]\n',
        ),
      ]) {
        assert.notEqual(lock, lockText);
        const r = read(lock);
        assert.equal(r.status, 1, r.stdout);
        assertIncludes(r.stderr, refusal);
      }
    });

    it("refuses a url other than the locked version's official release archive", () => {
      const version = lockText.match(/^\[\[tools\.gitleaks\]\]\nversion = "([^"]+)"$/mu)?.[1];
      assert.ok(version && url.includes(`/v${version}/`));
      for (const other of [
        // curl normalises the dot-segments, which then reach another repository's release.
        `https://github.com/gitleaks/gitleaks/releases/download/../../../../attacker/tools/releases/download/v${version}/gitleaks_${version}_linux_arm64.tar.gz`,
        url.replace(`/v${version}/`, "/v8.24.1/").replace(`_${version}_`, "_8.24.1_"),
        url.replace(`/v${version}/`, "/v8.24.1/"),
        url.replace("linux_arm64", "linux_x64"),
        `${url}?`,
        url.replace("https://github.com/", "https://github.com.attacker.example/"),
      ]) {
        assert.notEqual(other, url);
        const r = read(lockText.replace(`url = "${url}"`, `url = "${other}"`));
        assert.equal(r.status, 1, other);
        assertIncludes(r.stderr, refusal, other);
      }
    });

    it("fails loudly when gate-lib has no single linux-arm64 binary hash", () => {
      const line = gateLib.match(BINARY_SUM)?.[0] ?? "";
      for (const lib of [
        gateLib.replace(line, ""),
        gateLib.replace(line, `${line}\n${line}`),
        gateLib.replace(line, `${line.slice(0, -1)}`),
      ]) {
        assert.notEqual(lib, gateLib);
        const r = read(lockText, lib);
        assert.equal(r.status, 1, r.stdout);
        assertIncludes(
          r.stderr,
          "✗ gate/gate-lib.sh needs exactly one GATE_GITLEAKS_BIN_SHA256_LINUX_ARM64 sha256",
        );
      }
    });

    // The step checks with the runner's /usr/bin/sha256sum, which a macOS host does not have.
    it.skipIf(!existsSync("/usr/bin/sha256sum"))(
      "installs the downloaded gitleaks only when its bytes match gate-lib's binary hash",
      () => {
        const src = realpathSync(mkdtempSync(join(tmpdir(), "ci-gitleaks-archive-")));
        scratch.push(src);
        writeFileSync(join(src, "gitleaks"), "#!/bin/sh\necho fixture gitleaks\n", { mode: 0o755 });
        const archive = join(src, "gitleaks.tar.gz");
        const tar = spawnSync("tar", ["-czf", archive, "-C", src, "gitleaks"], {
          encoding: "utf8",
        });
        assert.equal(tar.status, 0, tar.stderr);
        const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
        const lock = lockText.replace(`sha256:${sum}`, `sha256:${sha(archive)}`);
        const line = gateLib.match(BINARY_SUM)?.[0] ?? "";
        const stubs = join(src, "stubs");
        mkdirSync(stubs);
        const installed = join(src, "installed.log");
        // curl hands back the fixture archive; sudo only logs what it would install.
        writeFileSync(
          join(stubs, "curl"),
          `#!${BASH}\nwhile (($#)); do [[ "$1" == --output ]] && cp "${archive}" "$2"; shift; done\n`,
          { mode: 0o755 },
        );
        writeFileSync(join(stubs, "sudo"), `#!${BASH}\necho "$*" >> "${installed}"\n`, {
          mode: 0o755,
        });
        const install = (binary: string) => {
          const dir = workdir(
            lock,
            gateLib.replace(line, `GATE_GITLEAKS_BIN_SHA256_LINUX_ARM64=${binary}`),
          );
          return spawnSync(BASH, ["-eo", "pipefail", "-c", installer], {
            cwd: dir,
            encoding: "utf8",
            env: { PATH: `${stubs}:/usr/bin:/bin`, LANG: "C.UTF-8", TMPDIR: dir },
          });
        };
        const mismatch = install("0".repeat(64));
        assert.notEqual(mismatch.status, 0);
        assertIncludes(mismatch.stdout + mismatch.stderr, "FAILED");
        assert.equal(existsSync(installed), false);
        const match = install(sha(join(src, "gitleaks")));
        assert.equal(match.status, 0, match.stderr);
        assert.match(
          readFileSync(installed, "utf8"),
          /^install -m 755 \S+\/gitleaks \/usr\/local\/bin\/gitleaks\n$/u,
        );
      },
    );
  });
});

describe("npm scripts", () => {
  const scripts: Record<string, string> = JSON.parse(
    readFileSync(join(REPO, "package.json"), "utf8"),
  ).scripts;
  /** A command that runs a pinned tool by name. */
  const PINNED_TOOL = /(?:^|[\s;&|(])uvx?\s/u;
  const WRAPPED = /^(?:npm run check:python && )?bash gate\/run-pinned\.sh [a-z -]+ -- /u;

  it("run every pinned tool, and every check that runs one, through gate/run-pinned.sh", () => {
    const expected: Record<string, string> = {
      "check:python": "uv",
      "test:python": "uv",
    };
    for (const [name, tools] of Object.entries(expected)) {
      assert.ok(
        scripts[name]?.includes(`bash gate/run-pinned.sh ${tools} -- `),
        `${name}: ${scripts[name]}`,
      );
    }
    const unwrapped = Object.entries(scripts)
      .filter(([, command]) => PINNED_TOOL.test(command) && !WRAPPED.test(command))
      .map(([name, command]) => `${name}: ${command}`);
    assert.deepEqual(unwrapped, []);
  });
});
