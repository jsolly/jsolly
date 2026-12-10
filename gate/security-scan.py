#!/usr/bin/env python3
"""Pinned scanners for the commit checks, the full local gate and pull-request CI.

commit runs offline zizmor. semgrep and osv are the full gate's two network scans
(Semgrep p/default, OSV-Scanner over package-lock.json). ci runs those plus zizmor
on a copy of the working tree; Security / security calls that phase.
"""
import argparse
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


VERSIONS = {"semgrep": "1.182.1", "zizmor": "1.31.1"}
# uv and osv-scanner are .mise.toml and mise.lock pins, found on PATH. gate/run.sh puts uv on PATH
# for every phase and osv-scanner on PATH for the full gate (gate_use_mise_tools). CI's mise-action
# steps install the pins each job runs.

def dependencies(scanner, root):
    # Repository ignore files cannot suppress dependency findings.
    with tempfile.TemporaryDirectory(prefix="jsolly-osv-") as directory:
        config = Path(directory) / "empty.toml"
        config.write_text("")
        run([scanner, "scan", "source", "--lockfile", "package-lock.json",
             "--config", str(config), "--all-vulns"], root)


def binary(name):
    """A pinned tool from PATH."""
    found = shutil.which(name)
    if found:
        return found
    raise ValueError(f"Missing {name} on PATH. Fix: bash scripts/setup-agent-environment.sh")


def run(args, root, **kwargs):
    print("security: " + " ".join(map(str, args)), file=sys.stderr)
    subprocess.run(args, cwd=root, check=True, stdout=sys.stderr, **kwargs)


def python_tool(name, args, root):
    run([binary("uvx"), "--from", f"{name}=={VERSIONS[name]}", name, *args], root)


def structural(root):
    python_tool("zizmor", ["--offline", ".github/workflows"], root)


def source(root):
    python_tool("semgrep", ["scan", "--config", "p/default", "--error",
                           "--metrics", "off", "--disable-version-check", "--no-git-ignore",
                           # Semgrep's built-in ignore list skips tests/ and build/; scan them.
                           "--x-ignore-semgrepignore-files",
                           "--exclude", "node_modules", "."], root)


def dependency_scan(root):
    dependencies(binary("osv-scanner"), root)


def git(root, *args):
    return subprocess.check_output(["git", "--no-replace-objects", "-C", str(root), *args])


def working_tree(root, tree):
    """Copy tracked and unignored files without following links outside the repo."""
    paths = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
    for raw in set(paths.split(b"\0")) - {b""}:
        path = Path(raw.decode())
        original = root / path
        if path.is_absolute() or ".." in path.parts or original.is_symlink():
            raise ValueError("Unsafe path in security scan")
        if not original.exists():
            continue
        if not original.resolve().is_relative_to(root):
            raise ValueError("Security scan path escapes the repository")
        target = tree / path
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(original, target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("commit", "semgrep", "osv", "ci"))
    parser.add_argument("--root", type=Path, default=Path.cwd())
    args = parser.parse_args()
    root = args.root.resolve(strict=True)
    try:
        if args.phase == "commit":
            structural(root)
        elif args.phase == "semgrep":
            source(root)
        elif args.phase == "osv":
            dependency_scan(root)
        else:
            with tempfile.TemporaryDirectory(prefix="jsolly-ci-scan-") as directory:
                tree = Path(directory)
                working_tree(root, tree)
                failures = []
                for check in (structural, source, dependency_scan):
                    try:
                        check(tree)
                    except (OSError, ValueError, subprocess.CalledProcessError) as error:
                        print(f"{check.__name__} failed: {error}", file=sys.stderr)
                        failures.append(check.__name__)
                if failures:
                    raise ValueError("Failed security checks: " + ", ".join(failures))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"security scan failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
