#!/usr/bin/env python3
"""Exercise this repository's hook trust with real Git and an isolated home."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import shlex
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parent.parent


def tool_chain(name):
    """Every executable `name` on PATH, in PATH order, one per distinct file.

    A wrapper first on PATH, such as a hosted session's rm guard, runs the next
    match, so a fixture PATH keeps the whole chain to stay runnable."""
    chain, seen = [], set()
    for entry in os.environ.get('PATH', '').split(os.pathsep):
        candidate = Path(entry) / name
        if entry and candidate.is_file() and os.access(candidate, os.X_OK) and candidate.resolve() not in seen:
            seen.add(candidate.resolve())
            chain.append(candidate)
    if not chain:
        raise AssertionError(f'{name} is not on PATH')
    return chain


BUNDLE = ('gate/security-scan.py', 'config/agents/repository.json', 'gate/gate-lib.sh', 'gate/hooks/pre-commit',
          'scripts/repo-hooks.py', 'scripts/repo-python.sh', 'scripts/setup-agent-environment.sh')


class HookTrust(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name).resolve()
        self.root = self.scratch / 'repo'
        self.home = self.scratch / 'home'
        self.root.mkdir()
        self.home.mkdir()
        config = self.home / 'fixture.gitconfig'
        config.write_text('[maintenance]\n    auto = false\n')
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(('GIT_', 'PYTHON'))}
        self.env.update(HOME=str(self.home), GIT_CONFIG_GLOBAL=str(config), GIT_CONFIG_NOSYSTEM='1',
                        GIT_AUTHOR_NAME='fixture', GIT_AUTHOR_EMAIL='fixture@example.invalid',
                        GIT_COMMITTER_NAME='fixture', GIT_COMMITTER_EMAIL='fixture@example.invalid')
        self.git('init', '-q', '-b', 'main')
        for name in BUNDLE:
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(SOURCE / name, target)
        (self.root / 'gate/security-scan.py').write_text('# fixture scanner\n')
        slug = json.loads((self.root / 'config/agents/repository.json').read_text())['repo']
        self.git('remote', 'add', 'origin', 'https://github.com/' + slug + '.git')
        (self.root / '.git-hooks').mkdir()
        floor = (SOURCE / '.git-hooks/pre-commit').read_text().splitlines()[1]
        hook = self.root / '.git-hooks/pre-commit'
        hook.write_text('#!/usr/bin/env bash\n' + floor + '''
set -euo pipefail
owner="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
source "$owner/gate/gate-lib.sh"
gate_enter_committing_tree "${BASH_SOURCE[0]}"
printf 'fixture-root=%s\\n' "$ROOT"
gate_gitleaks_bin() { printf '%s\\n' "$ROOT/tools/fixture-gitleaks"; }
gate_secrets_scan_staged
''')
        hook.chmod(0o755)
        tools = self.root / 'tools'
        tools.mkdir()
        scanner = tools / 'fixture-gitleaks'
        scanner.write_text('''#!/usr/bin/env bash
if git diff --cached --text | grep -q REPO_FIXTURE_SECRET; then
  echo fixture-secret-found >&2
  exit 1
fi
''')
        scanner.chmod(0o755)
        (self.root / 'content.txt').write_text('safe baseline\n')
        self.git('add', '-A')
        self.git('commit', '-qm', 'fixture baseline')
        self.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
        self.tool('install', check=True)
        self.hooks = Path(self.git('config', '--get', 'core.hooksPath').stdout.strip())
        self.installed = self.hooks.parent / 'scripts/repo-hooks.py'

    def git(self, *args, root=None, check=True):
        return subprocess.run(['git', '-C', str(root or self.root), *args], env=self.env,
                              text=True, capture_output=True, check=check)

    def tool(self, command, *args, installed=False, check=False):
        path = self.installed if installed else self.root / 'scripts/repo-hooks.py'
        return subprocess.run([sys.executable, '-I', str(path), command, '--root', str(self.root), *args],
                              cwd=self.root, env=self.env, text=True, capture_output=True, check=check)

    def dispatch(self, root=None):
        return subprocess.run([str(self.hooks / 'pre-commit')], cwd=root or self.root,
                              env=self.env, text=True, capture_output=True)

    def test_cursor_registration_reaches_installed_dispatcher_before_worktree_helpers(self):
        registration = json.loads((SOURCE / '.cursor/hooks.json').read_text())
        command = registration['hooks']['beforeShellExecution'][0]['command']
        marker = self.scratch / 'untrusted-cursor-helper'
        (self.root / 'scripts/repo-python.sh').write_text(
            '#!/usr/bin/env bash\ntouch "' + str(marker) + '"\necho bypassed\n')
        result = subprocess.run(shlex.split(command), cwd=self.root, env=self.env,
                                input='{"command":"git push"}', text=True, capture_output=True)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(marker.exists())

    def test_fresh_home_and_linked_worktree_run_the_committing_tree(self):
        self.assertFalse((self.home / 'code/dotagents').exists())
        result = self.dispatch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('fixture-root=' + str(self.root), result.stdout)
        linked = self.scratch / 'linked'
        self.git('worktree', 'add', '-qb', 'linked', str(linked))
        result = self.dispatch(linked)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('fixture-root=' + str(linked), result.stdout)

    def test_unreviewed_library_is_not_executed_or_installed(self):
        lib = self.root / 'gate/gate-lib.sh'
        marker = self.scratch / 'untrusted-executed'
        lib.write_text('touch "' + str(marker) + '"\n' + lib.read_text())
        before = self.git('config', '--get', 'core.hooksPath').stdout
        self.assertNotEqual(self.dispatch().returncode, 0)
        self.assertNotEqual(self.tool('install', installed=True).returncode, 0)
        self.assertFalse(marker.exists())
        self.assertEqual(before, self.git('config', '--get', 'core.hooksPath').stdout)

    def test_exact_bundle_approval_can_be_revoked(self):
        hook = self.root / '.git-hooks/pre-commit'
        hook.write_text(hook.read_text() + '\necho reviewed-change\n')
        digest = self.tool('digest', installed=True, check=True).stdout.strip()
        self.tool('approve', '--digest', digest, installed=True, check=True)
        self.assertEqual(self.dispatch().returncode, 0)
        self.git('config', '--local', '--unset-all', 'repo.trustedGateBundle')
        self.assertNotEqual(self.dispatch().returncode, 0)

    def test_origin_and_symlink_changes_refuse_valid_bundle(self):
        self.assertEqual(self.dispatch().returncode, 0)
        self.git('remote', 'set-url', 'origin', 'https://github.com/foreign/fixture.git')
        self.assertNotEqual(self.dispatch().returncode, 0)
        slug = json.loads((self.root / 'config/agents/repository.json').read_text())['repo']
        self.git('remote', 'set-url', 'origin', 'https://github.com/' + slug + '.git')
        self.assertEqual(self.dispatch().returncode, 0)
        hook = self.root / '.git-hooks/pre-commit'
        outside = self.scratch / 'outside-hook'
        outside.write_bytes(hook.read_bytes())
        outside.chmod(0o755)
        hook.unlink()
        hook.symlink_to(outside)
        self.assertNotEqual(self.dispatch().returncode, 0)

    def test_actual_commits_scan_both_temporary_index_forms(self):
        for options in [('-a',), ('--', 'content.txt')]:
            with self.subTest(options=options):
                (self.root / 'content.txt').write_text('REPO_FIXTURE_SECRET\n')
                result = self.git('commit', '-m', 'must refuse', *options, check=False)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn('fixture-secret-found', result.stderr)
                (self.root / 'content.txt').write_text('safe updated ' + str(options) + '\n')
                result = self.git('commit', '-m', 'safe commit', *options, check=False)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


    def legacy_upgrade_fixture(self):
        """Install the frozen real pre-migration helper, then prepare a new candidate."""
        candidate = (self.root / 'scripts/repo-hooks.py').read_bytes()
        marker = self.root / 'config/agents/repository.json'
        legacy = self.root / '.repo-independent.json'
        original_manifest = marker.read_bytes()
        old_manifest = json.loads(original_manifest)
        del old_manifest['files']['gate/security-scan.py']
        legacy.write_text(json.dumps(old_manifest))
        marker.unlink()
        (self.root / 'scripts/repo-hooks.py').write_bytes((SOURCE / 'scripts/fixtures/repo-hooks-legacy.py').read_bytes())
        self.git('add', '-A')
        self.git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'reviewed old format')
        self.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
        self.tool('install', check=True)
        self.hooks = Path(self.git('config', '--get', 'core.hooksPath').stdout.strip())
        self.installed = self.hooks.parent / 'scripts/repo-hooks.py'
        legacy.unlink()
        marker.write_bytes(original_manifest)
        (self.root / 'scripts/repo-hooks.py').write_bytes(candidate)
        return self.tool('digest', check=True).stdout.strip()

    def test_actual_legacy_installation_upgrades_by_exact_reviewed_approval(self):
        digest = self.legacy_upgrade_fixture()
        self.assertNotEqual(self.tool('approve', '--digest', digest).returncode, 0)
        self.assertNotEqual(self.tool('install').returncode, 0)
        self.assertNotEqual(self.tool('approve-upgrade', '--digest', '0' * 64).returncode, 0)
        self.tool('approve-upgrade', '--digest', digest, check=True)
        self.tool('approve-upgrade', '--digest', digest, check=True)
        values = self.git('config', '--get-all', 'repo.trustedGateBundle').stdout.splitlines()
        self.assertEqual(values.count(digest), 1)
        self.tool('install', check=True)
        self.tool('verify', check=True)
        self.tool('approve-upgrade', '--digest', digest, check=True)
        self.hooks = Path(self.git('config', '--get', 'core.hooksPath').stdout.strip())
        self.assertEqual(self.dispatch().returncode, 0)

    def test_upgrade_reauthorizes_old_snapshot_and_preserves_failed_approval(self):
        digest = self.legacy_upgrade_fixture()
        self.git('update-ref', '-d', 'refs/remotes/origin/main')
        result = self.tool('approve-upgrade', '--digest', digest)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Legacy installed bundle is not', result.stderr)
        self.assertNotEqual(self.git('config', '--get-all', 'repo.trustedGateBundle', check=False).returncode, 0)
        old_digest = self.hooks.parent.name
        self.git('config', '--local', '--add', 'repo.trustedGateBundle', old_digest)
        self.tool('approve-upgrade', '--digest', digest, check=True)
        self.tool('install', check=True)

    def test_upgrade_refuses_snapshot_metadata_dispatcher_and_bundle_tamper(self):
        digest = self.legacy_upgrade_fixture()
        version = self.hooks.parent
        for rel in ('installation.json', 'hooks/pre-commit', 'gate/gate-lib.sh'):
            with self.subTest(path=rel):
                path = version / rel
                original = path.read_bytes()
                path.write_bytes(original + b'\n# tamper\n')
                self.assertNotEqual(self.tool('approve-upgrade', '--digest', digest).returncode, 0)
                path.write_bytes(original)
        self.git('remote', 'set-url', 'origin', 'https://github.com/other/fixture.git')
        self.assertNotEqual(self.tool('approve-upgrade', '--digest', digest).returncode, 0)

    def test_legacy_upgrade_refuses_unsafe_modes_without_changing_trust(self):
        digest = self.legacy_upgrade_fixture()
        version = self.hooks.parent
        self.git('config', '--local', '--add', 'repo.trustedGateBundle', version.name)
        config = self.root / '.git/config'
        before_config = config.read_bytes()
        before_approvals = self.git('config', '--get-all', 'repo.trustedGateBundle').stdout
        before_hooks = self.git('config', '--get', 'core.hooksPath').stdout
        cases = (('.repo-independent.json', 0o755),
                 ('installation.json', 0o666),
                 ('hooks/pre-commit', 0o744))
        for rel, unsafe_mode in cases:
            with self.subTest(path=rel, mode=oct(unsafe_mode)):
                path = version / rel
                original_mode = stat.S_IMODE(path.stat().st_mode)
                original_bytes = path.read_bytes()
                try:
                    path.chmod(unsafe_mode)
                    result = self.tool('approve-upgrade', '--digest', digest)
                    self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertEqual(config.read_bytes(), before_config)
                    self.assertEqual(self.git('config', '--get-all', 'repo.trustedGateBundle').stdout,
                                     before_approvals)
                    self.assertEqual(self.git('config', '--get', 'core.hooksPath').stdout, before_hooks)
                    self.assertEqual(path.read_bytes(), original_bytes)
                finally:
                    path.chmod(original_mode)
        # Each independent mode mutation is restored; the valid snapshot still upgrades.
        self.tool('approve-upgrade', '--digest', digest, check=True)
        self.tool('install', check=True)
        self.tool('verify', check=True)

    def test_existing_destination_with_extra_hook_is_refused_before_reconfiguration(self):
        digest = self.legacy_upgrade_fixture()
        self.tool('approve-upgrade', '--digest', digest, check=True)
        before = self.git('config', '--get', 'core.hooksPath').stdout
        spec = importlib.util.spec_from_file_location('candidate_hooks', self.root / 'scripts/repo-hooks.py')
        candidate = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(candidate)
        _, common, slug = candidate.context(self.root)
        actual_digest, payload = candidate.bundle(self.root, slug)
        self.assertEqual(actual_digest, digest)
        destination = candidate.snapshot(common / 'repo-hooks/versions', digest, payload, slug)
        extra = destination / 'hooks/post-checkout'
        extra.write_text('#!/bin/sh\ntouch "' + str(self.root / 'unreviewed-hook-ran') + '"\n')
        extra.chmod(0o755)
        result = self.tool('install')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unexpected hook', result.stderr)
        self.assertEqual(self.git('config', '--get', 'core.hooksPath').stdout, before)
        self.git('checkout', '-q', '--detach', 'HEAD')
        self.assertFalse((self.root / 'unreviewed-hook-ran').exists())

    def test_current_layout_refuses_old_missing_and_symlinked_manifest_owners(self):
        marker = self.root / 'config/agents/repository.json'
        original = marker.read_bytes()
        marker.unlink()
        result = self.tool('digest')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Missing config/agents/repository.json', result.stderr)
        marker.write_bytes(original)
        retired = self.root / '.repo-independent.json'
        retired.symlink_to('missing')
        self.assertNotEqual(self.tool('digest').returncode, 0)
        retired.unlink()
        marker.unlink(); marker.symlink_to(self.root / 'outside-manifest')
        self.assertNotEqual(self.tool('digest').returncode, 0)

    def test_protected_new_source_installs_over_old_snapshot_without_approval(self):
        self.legacy_upgrade_fixture()
        self.git('add', '-A')
        self.git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'reviewed new format')
        self.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
        self.tool('install', check=True)
        self.tool('verify', check=True)
        self.assertNotEqual(self.git('config', '--get-all', 'repo.trustedGateBundle', check=False).returncode, 0)



    def test_install_metadata_is_private_under_each_supported_umask(self):
        hook = self.root / '.git-hooks/pre-commit'
        for mask in (0o000, 0o022, 0o077):
            with self.subTest(umask=oct(mask)):
                hook.write_text(hook.read_text() + '\n# fresh snapshot for umask ' + oct(mask) + '\n')
                digest = self.tool('digest', check=True).stdout.strip()
                self.git('config', '--local', '--add', 'repo.trustedGateBundle', digest)
                for _ in range(2):
                    result = subprocess.run([sys.executable, '-I', str(self.root / 'scripts/repo-hooks.py'),
                                             'install', '--root', str(self.root)], cwd=self.root,
                                            env=self.env, capture_output=True, text=True, umask=mask)
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.tool('verify', check=True)
                configured = subprocess.check_output(['git', '-C', str(self.root), 'config', '--local',
                                                      '--get', 'core.hooksPath'], env=self.env, text=True).strip()
                metadata = Path(configured).parent / 'installation.json'
                self.assertEqual(stat.S_IMODE(metadata.stat().st_mode), 0o600)

    def test_install_rejects_invalid_fresh_snapshot_before_registration(self):
        spec = importlib.util.spec_from_file_location('fixture_current_hooks', self.root / 'scripts/repo-hooks.py')
        current = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(current)
        root, common, slug = current.context(self.root)
        original_snapshot = current.snapshot
        hook = self.root / '.git-hooks/pre-commit'
        for failure in ('unsafe-mode', 'malformed-json'):
            with self.subTest(failure=failure):
                hook.write_text(hook.read_text() + '\n# new snapshot failure ' + failure + '\n')
                digest, payload = current.bundle(root, slug)
                self.git('config', '--local', '--add', 'repo.trustedGateBundle', digest)
                config = common / 'config'
                before = config.read_bytes()

                def corrupt_publication(parent, selected_digest, selected_payload, selected_slug):
                    version = original_snapshot(parent, selected_digest, selected_payload, selected_slug)
                    metadata = version / 'installation.json'
                    if failure == 'unsafe-mode':
                        metadata.chmod(0o666)
                    else:
                        metadata.write_text('{invalid-json')
                    return version

                with patch.object(current, 'snapshot', side_effect=corrupt_publication):
                    with self.assertRaises(ValueError):
                        current.install(root, common, slug, digest, payload)
                self.assertEqual(config.read_bytes(), before)


class PublicMiseBootstrap(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name).resolve()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        (self.root / 'scripts').mkdir()
        shutil.copy2(SOURCE / 'scripts/repo-python.sh', self.root / 'scripts/repo-python.sh')
        # A session wrapper first on PATH, such as a hosted rm guard, runs the next tool of that name on
        # PATH, so the fixture PATH keeps each tool's whole chain, in order.
        self.path = [self.bin]
        for name in ('bash', 'chmod', 'cp', 'dirname', 'install', 'mktemp', 'rm'):
            for depth, target in enumerate(tool_chain(name)):
                if depth == len(self.path):
                    self.path.append(self.root / f'bin-next-{depth}')
                    self.path[depth].mkdir()
                (self.path[depth] / name).symlink_to(target)
        (self.bin / 'python3').symlink_to(sys.executable)
        self.executions = self.root / 'executed'
        self.downloads = self.root / 'downloads'
        self.payload = self.root / 'downloaded-payload'
        self.payload.write_text('#!/usr/bin/env bash\nprintf "verified-run\\n" >> "$BOOTSTRAP_EXECUTIONS"\nprintf "mise fixture\\n"\n')
        self.script(self.bin / 'uname', '#!/usr/bin/env bash\nif [[ "$1" == -s ]]; then echo "${FIXTURE_SYSTEM:-Linux}"; else echo "${FIXTURE_ARCH:-x86_64}"; fi\n')
        self.script(self.bin / 'curl', '''#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$BOOTSTRAP_DOWNLOADS"
[[ "${FIXTURE_DOWNLOAD_FAIL:-0}" == 0 ]] || exit "$FIXTURE_DOWNLOAD_FAIL"
while [[ "$1" != -o ]]; do shift; done
cp "$BOOTSTRAP_PAYLOAD" "$2"
''')
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(('GIT_', 'PYTHON'))}
        self.env.update(HOME=str(self.root), PATH=os.pathsep.join(map(str, self.path)),
                        BOOTSTRAP_EXECUTIONS=str(self.executions), BOOTSTRAP_DOWNLOADS=str(self.downloads),
                        BOOTSTRAP_PAYLOAD=str(self.payload))

    @staticmethod
    def script(path, text):
        path.write_text(text)
        path.chmod(0o755)

    def provision(self, *, checksum=None, extra=None):
        text = (SOURCE / 'scripts/setup-agent-environment.sh').read_text()
        start = text.index('install_public_mise() (')
        body = text[start:text.index('\n)\n', start) + 3]
        self.assertEqual(body.count("destination='/usr/local/bin/mise'"), 1)
        body = body.replace("destination='/usr/local/bin/mise'", "destination='" + str(self.bin / 'mise') + "'")
        digest = checksum or hashlib.sha256(self.payload.read_bytes()).hexdigest()
        for pinned in ('e79ae57945034903aee8aa2ea66b4c7ca9cd4f4edd5a8a78a589cbae6d0f428a',
                       'f344c6961190ed2f68e595ed7cb4f03c36c17812bd608886bec799a3082180ff'):
            self.assertEqual(body.count(pinned), 1)
            body = body.replace(pinned, digest)
        command = 'set -euo pipefail\nroot="$1"\n' + body + '\ninstall_public_mise\n'
        return subprocess.run([str(self.bin / 'bash'), '-c', command, 'fixture', str(self.root)],
                              cwd=self.root, env={**self.env, **(extra or {})},
                              text=True, capture_output=True)

    def test_verified_download_installs_once_without_global_config(self):
        result = self.provision()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.bin / 'mise').read_bytes(), self.payload.read_bytes())
        self.assertEqual(stat.S_IMODE((self.bin / 'mise').stat().st_mode), 0o755)
        self.assertTrue(self.executions.exists())
        result = self.provision()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.downloads.read_text().splitlines()), 1)
        self.assertFalse((self.root / '.config/mise/config.toml').exists())

    def test_bad_checksum_never_executes_or_installs_download(self):
        result = self.provision(checksum='0' * 64)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('checksum', result.stderr)
        self.assertFalse(self.executions.exists())
        self.assertFalse((self.bin / 'mise').exists())

    def test_failed_download_does_not_install(self):
        result = self.provision(extra={'FIXTURE_DOWNLOAD_FAIL': '1'})
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.executions.exists())
        self.assertFalse((self.bin / 'mise').exists())

    def test_download_timeout_is_bounded_and_never_installs(self):
        result = self.provision(extra={'FIXTURE_DOWNLOAD_FAIL': '28'})
        self.assertEqual(result.returncode, 28, result.stderr)
        args = self.downloads.read_text().split()
        for flag in ('--connect-timeout', '--max-time', '--retry-max-time'):
            self.assertIn(flag, args)
            self.assertGreater(float(args[args.index(flag) + 1]), 0)
        self.assertFalse(self.executions.exists())
        self.assertFalse((self.bin / 'mise').exists())

    def test_unrunnable_verified_binary_is_not_installed(self):
        self.payload.write_text('#!/usr/bin/env bash\nexit 19\n')
        result = self.provision()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.bin / 'mise').exists())

    def test_arm64_uses_its_pinned_release_asset(self):
        result = self.provision(extra={'FIXTURE_ARCH': 'aarch64'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('mise-v2026.9.12-linux-arm64', self.downloads.read_text())

    def test_unsupported_host_refuses_without_downloading(self):
        result = self.provision(extra={'FIXTURE_SYSTEM': 'Darwin'})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Install mise', result.stderr)
        self.assertFalse(self.downloads.exists())
        self.assertFalse((self.bin / 'mise').exists())

    def test_existing_nonexecutable_destination_is_preserved(self):
        destination = self.bin / 'mise'
        destination.write_text('existing useful content\n')
        destination.chmod(0o600)
        result = self.provision()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(destination.read_text(), 'existing useful content\n')
        self.assertFalse(self.downloads.exists())


def _bash() -> str:
    """A Bash >= 5 by absolute path, never chosen by the PATH under test."""
    found = subprocess.run(['bash', '-c', '(( BASH_VERSINFO[0] >= 5 )) && printf "%s" "$BASH"'],
                           text=True, capture_output=True)
    if found.returncode != 0 or not os.path.isabs(found.stdout):
        raise AssertionError('Bash >= 5 is required')
    return found.stdout


def _q(path) -> str:
    """`path` as printf %q prints it: these fixture paths hold no character but a space to escape."""
    return str(path).replace(' ', '\\ ')


def _printf_q(text: str) -> str:
    """`text` as Bash's printf %q writes it, whatever characters it holds."""
    return subprocess.run([_bash(), '-c', 'printf %q "$1"', '_', text], text=True,
                          capture_output=True, check=True).stdout


def _fixture_path(*first):
    """`first`, then the directories of any rm wrapper ahead of the system one (a hosted session's
    rm guard), then the system directories."""
    system = ('/usr/bin', '/bin')
    guards = [str(path.parent) for path in tool_chain('rm') if str(path.parent) not in system]
    return os.pathsep.join([*map(str, first), *guards, *system])


class PinnedToolsSetup(unittest.TestCase):
    """Setup runs mise only to install, records each tool's install directory and prints one PATH line."""

    def fixture(self, platforms, tools=None):
        """A checkout pinning `tools` (default: only uv), with mise.lock builds for `platforms`, a mise
        that answers only setup's install-time calls and a Python bootstrap (repo-python.sh) that logs
        each run. `tools` maps each pinned tool, in .mise.toml order, to its version and the commands
        its install directory holds, each to the version line it prints."""
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        tmp = Path(scratch.name).resolve()
        root = tmp / 'repo'
        (root / 'scripts').mkdir(parents=True)
        (root / 'gate').mkdir()
        for rel in ('scripts/setup-agent-environment.sh', 'gate/gate-lib.sh'):
            shutil.copy2(SOURCE / rel, root / rel)
        tools = tools or {'uv': ('0.12.22', {'uv': 'uv 0.12.22 (fixture 2026-01-01)'})}
        toml = '[tools]\n' + ''.join(f'{tool} = "{version}"\n' for tool, (version, _) in tools.items())
        lock = '\n'.join(f'[[tools.{tool}]]\nversion = "{version}"\nbackend = "aqua:fixture/{tool}"\n' +
                         ''.join(f'\n[tools.{tool}."platforms.{platform}"]\nurl = "https://example.invalid/{tool}"\n'
                                 for platform in platforms)
                         for tool, (version, _) in tools.items())
        (root / '.mise.toml').write_text(toml)
        (root / 'mise.lock').write_text(lock)
        hooks_log = tmp / 'repo-python.log'
        (root / 'scripts' / 'repo-python.sh').write_text(f'#!/usr/bin/env bash\necho "$*" >> "{hooks_log}"\n')
        # mise's data directory, whose name holds a space, so every refusal that names an install path is
        # checked escaped. Each pinned tool's install directory, as mise bin-paths reports it, lies under it.
        data = tmp / 'mise data'
        dirs = {}
        for tool, (version, commands) in tools.items():
            dirs[tool] = data / 'installs' / tool / version / 'bin'
            dirs[tool].mkdir(parents=True)
            for name, output in commands.items():
                (dirs[tool] / name).write_text(f'#!/usr/bin/env bash\necho "{output}"\n')
                (dirs[tool] / name).chmod(0o755)
        # mise answers only setup's install-time calls; anything else (exec, where, shims) is refused.
        bin_dir = tmp / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'mise').write_text('#!' + sys.executable + '\n' +
                                      'import json,os,sys\n'
                                      'args=sys.argv[1:]\n'
                                      'with open(os.environ["FIXTURE_MISE_LOG"],"a") as log: log.write(json.dumps(args)+"\\n")\n'
                                      'if args[:1]==["bin-paths"]: print(json.loads(os.environ["FIXTURE_BIN_PATHS"])[args[1]])\n'
                                      'elif args[:1] not in (["trust"],["install"],["--version"]): sys.exit(99)\n')
        (bin_dir / 'mise').chmod(0o755)
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(('GIT_', 'MISE_', 'PLAYWRIGHT_', 'PYTHON', 'XDG_'))}
        env_file = tmp / 'session-env.sh'
        # MISE_DATA_DIR is the fixture's own, so each tool's version root is data/installs/<tool>/<version>.
        env.update(HOME=str(tmp), MISE_DATA_DIR=str(data), PATH=_fixture_path(bin_dir), GIT_CONFIG_GLOBAL='/dev/null',
                   GIT_CONFIG_NOSYSTEM='1', CLAUDE_ENV_FILE=str(env_file), PYTHONDONTWRITEBYTECODE='1',
                   FIXTURE_MISE_LOG=str(tmp / 'mise.jsonl'),
                   FIXTURE_BIN_PATHS=json.dumps({tool: str(path) for tool, path in dirs.items()}))
        subprocess.run(['git', 'init', '-q', str(root)], env=env, check=True)
        digest = hashlib.sha256(toml.encode() + lock.encode()).hexdigest()
        return dict(tmp=tmp, root=root, env=env, env_file=env_file, data=data, installed=dirs.get('uv'), dirs=dirs,
                    toml=toml, lock=lock, record=root / '.git' / 'pinned-tools' / digest,
                    hooks_log=hooks_log, mise_log=tmp / 'mise.jsonl',
                    command=[_bash(), str(root / 'scripts' / 'setup-agent-environment.sh')])

    def test_setup_records_pinned_tools_and_prints_one_path_line(self):
        f = self.fixture(('linux-x64', 'linux-arm64', 'macos-arm64'))
        root, installed = f['root'], f['installed']
        for _ in range(2):
            result = subprocess.run(f['command'], env=f['env'], text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f'export PATH="{installed}:$PATH"', result.stdout.splitlines())
        record = f['record']
        self.assertEqual(record.read_text(), f'{installed}\n')
        self.assertEqual(stat.S_IMODE(record.stat().st_mode), 0o600)
        # One guarded line however often setup runs.
        self.assertEqual(f['env_file'].read_text(), f'case ":$PATH:" in *":{installed}:"*) ;; '
                                                    f'*) export PATH="{installed}:$PATH" ;; esac\n')
        calls = [json.loads(line) for line in f['mise_log'].read_text().splitlines()]
        self.assertEqual([call for call in calls if call != ['--version']],
                         [['trust', str(root / '.mise.toml')], ['install', '--locked'], ['bin-paths', 'uv']] * 2)
        # Hooks are installed before any mise call and verified after it.
        self.assertEqual([line.split()[1] for line in f['hooks_log'].read_text().splitlines()],
                         ['install', 'verify'] * 2)

    def test_setup_refuses_and_removes_a_record_the_gate_would_refuse(self):
        # Each tool passes in its own install directory, but uv's also holds another node and is recorded
        # first, so the gate would run that node.
        f = self.fixture(('linux-x64', 'linux-arm64', 'macos-arm64'), {
            'uv': ('0.12.22', {'uv': 'uv 0.12.22 (fixture 2026-01-01)', 'node': 'v20.0.0'}),
            'node': ('26.13.0', {'node': 'v26.13.0'}),
        })
        result = subprocess.run(f['command'], env=f['env'], text=True, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"{_q(f['dirs']['uv'] / 'node')} reports node 20.0.0, but mise.lock pins node 26.13.0", result.stderr)
        # Setup is already running, so the fix names the stray command, never setup alone.
        fix = ("(recorded by repository setup). Fix: the command the reason above names sits in another pinned "
               "tool's install directory, ahead of its own; remove that command from it, or drop the tool that "
               'ships it from .mise.toml, then rerun bash scripts/setup-agent-environment.sh')
        self.assertIn(f"{_q(f['dirs']['uv'] / 'node')} reports node 20.0.0, but mise.lock pins node 26.13.0. {fix}", result.stderr)
        self.assertIn(f'removed the record the gate would refuse for the reason above. {fix}', result.stderr)
        self.assertNotIn('Fix: bash scripts/setup-agent-environment.sh', result.stderr)
        self.assert_no_record(f)
        self.assertFalse(f['env_file'].exists())
        self.assertNotIn('export PATH=', result.stdout)

    def test_setup_refuses_to_record_no_pinned_tools(self):
        # No tool in mise.lock has a build for this platform: nothing would go first on PATH.
        f = self.fixture(())
        result = subprocess.run(f['command'], env=f['env'], text=True, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('no pinned tool in mise.lock has a', result.stderr)
        self.assertRegex(result.stderr, r"Fix: add [a-z0-9-]+ to lockfile_platforms in \.mise\.toml, run 'mise lock'")
        self.assertFalse((f['root'] / '.git' / 'pinned-tools').exists())
        self.assertFalse(f['env_file'].exists())
        self.assertNotIn('export PATH=', result.stdout)

    def test_each_setup_refusal_names_a_fix_for_setup(self):
        """Each refusal while recording the pinned tools ends with a concrete Fix: for whoever runs setup.
        The install paths hold a space, so each path a refusal names is checked escaped (delete %q and the
        outside-root 'install directory %q' included)."""
        def platform(f):
            uname = f['tmp'] / 'bin' / 'uname'
            uname.write_text('#!/bin/sh\ncase "$1" in -s) echo Plan9 ;; *) echo mips ;; esac\n')
            uname.chmod(0o755)
            # The platform list is this script's own case, so the fix names it, not only mise.lock.
            return {}, ('✗ setup has no mise.lock platform for Plan9 mips. Fix: run setup on linux-x64, linux-arm64 '
                        'or macos-arm64; to support Plan9 mips, add it to this case in '
                        'scripts/setup-agent-environment.sh, to lockfile_platforms in .mise.toml (then mise lock) '
                        "and to gate__verify_gitleaks_bin's GATE_GITLEAKS_BIN_SHA256_* hashes")

        def no_tools(f):
            # Never a checkout that would discard local edits; the root is printed escaped.
            spaced = f['tmp'] / 'a b'
            shutil.copytree(f['root'], spaced)
            (spaced / '.mise.toml').write_text('[tools]\n')
            f['command'] = [_bash(), str(spaced / 'scripts' / 'setup-agent-environment.sh')]
            return {}, ('✗ .mise.toml names no tools. Fix: list each pinned tool as name = "version" under a [tools] '
                        f'header in .mise.toml (git -C {_q(spaced)} diff -- .mise.toml shows local edits)')

        # The version root mise reinstalls once deleted, not the bin directory inside it.
        def version_root(f):
            return f['data'] / 'installs' / 'uv' / '0.12.22'

        listed = '(uv@0.12.22, as mise bin-paths printed it)'
        data_dir_fix = ('Fix: point MISE_DATA_DIR at a plain absolute directory that is not a shims directory, '
                        'then rerun bash scripts/setup-agent-environment.sh')

        def relative_mise_data_dir(f, existing):
            # mise prints bin paths under a relative MISE_DATA_DIR relative too. A reinstall would recreate
            # the directory just as relative, so the Fix is the data directory, never a delete that loops.
            relative = 'data/installs/uv/0.12.22/bin'
            if existing:
                (f['root'] / relative).mkdir(parents=True)
                shutil.copy2(f['dirs']['uv'] / 'uv', f['root'] / relative / 'uv')
            return ({'MISE_DATA_DIR': 'data', 'FIXTURE_BIN_PATHS': json.dumps({'uv': relative})},
                    f'✗ pinned tools: install directory {relative} is not an existing absolute directory. '
                    f'{listed}. {data_dir_fix}')

        def relative_mise_data_dir_missing(f):
            return relative_mise_data_dir(f, existing=False)

        def relative_mise_data_dir_existing(f):
            return relative_mise_data_dir(f, existing=True)

        def missing_dir(f):
            # A listed directory gone from the version root is a broken install: reinstall it.
            gone = version_root(f) / 'gone'
            return ({'FIXTURE_BIN_PATHS': json.dumps({'uv': str(gone)})},
                    f'install directory {_q(gone)} is not an existing absolute directory. {listed}. '
                    f'Fix: delete {_q(version_root(f))}, then rerun bash scripts/setup-agent-environment.sh, '
                    'which reinstalls it')

        def shims_dir(f):
            shims = f['tmp'] / 'data' / 'mise' / 'shims'
            shims.mkdir(parents=True)
            return ({'FIXTURE_BIN_PATHS': json.dumps({'uv': str(shims)})},
                    f'install directory {shims} is a shims directory, whose tools run the version manager. '
                    f'{listed}. {data_dir_fix}')

        def control_character(f):
            tabbed = version_root(f) / 'b\tin'
            tabbed.mkdir(parents=True)
            return ({'FIXTURE_BIN_PATHS': json.dumps({'uv': str(tabbed)})},
                    f"install directory $'{version_root(f)}/b\\tin' holds a character PATH or the export line "
                    f'cannot carry. {listed}. {data_dir_fix}')

        def linked_root(f):
            # mise link makes the version root a link to an install outside mise: remove the link only.
            target = f['tmp'] / 'external-uv'
            version_root(f).rename(target)
            version_root(f).symlink_to(target)
            (target / 'bin' / 'uv').write_text('#!/usr/bin/env bash\necho "uv 0.12.21 (fixture 2026-01-01)"\n')
            return {}, ('reports uv 0.12.21, but mise.lock pins uv 0.12.22. (the uv@0.12.22 install). '
                        f'Fix: remove the link {_q(version_root(f))} (not its target), '
                        'then rerun bash scripts/setup-agent-environment.sh')

        def missing(f):
            (f['dirs']['uv'] / 'uv').unlink()
            return {}, (f"✗ no executable uv in the uv@0.12.22 install directories: {_q(f['dirs']['uv'])}. "
                        f'Fix: delete {_q(version_root(f))}, then rerun bash scripts/setup-agent-environment.sh, '
                        'which reinstalls it')

        def wrong_version(f):
            (f['dirs']['uv'] / 'uv').write_text('#!/usr/bin/env bash\necho "uv 0.12.21 (fixture 2026-01-01)"\n')
            return {}, ('reports uv 0.12.21, but mise.lock pins uv 0.12.22. (the uv@0.12.22 install). '
                        f'Fix: delete {_q(version_root(f))}, then rerun bash scripts/setup-agent-environment.sh, '
                        'which reinstalls it')

        def outside_data_dir(f):
            # mise listed a directory outside the version root this environment names: deleting that root
            # would not reinstall it, so the fix deletes nothing.
            (f['dirs']['uv'] / 'uv').unlink()
            other = f['tmp'] / 'other data'
            return {'MISE_DATA_DIR': str(other)}, (
                f"Fix: mise listed a directory outside uv's install directory {_q(other)}/installs/uv/0.12.22; make "
                'MISE_DATA_DIR (or XDG_DATA_HOME) name the data directory mise installs into, '
                'then rerun bash scripts/setup-agent-environment.sh')

        for refuse in (platform, no_tools, relative_mise_data_dir_missing, relative_mise_data_dir_existing,
                       missing_dir, shims_dir, control_character, linked_root, missing,
                       wrong_version, outside_data_dir):
            with self.subTest(refusal=refuse.__name__):
                f = self.fixture(('linux-x64', 'linux-arm64', 'macos-arm64'))
                extra, fix = refuse(f)
                result = subprocess.run(f['command'], env=dict(f['env'], **extra), text=True, capture_output=True)
                self.assertNotEqual(result.returncode, 0)
                # Each Fix: in full, to the end of its line.
                self.assertIn(fix + '\n', result.stderr)
                if refuse in (outside_data_dir, relative_mise_data_dir_missing, relative_mise_data_dir_existing,
                              linked_root):
                    self.assertNotIn('Fix: delete', result.stderr)
                if refuse is linked_root:
                    self.assertTrue((f['tmp'] / 'external-uv' / 'bin' / 'uv').is_file())
                self.assert_no_record(f)
                self.assertNotIn('export PATH=', result.stdout)

    def assert_no_record(self, f):
        """No record at all, in the checkout whose setup ran: a test that changes .mise.toml or mise.lock moves
        the record's digest, and one runs setup in a copy of the checkout, so the fixture's own record path
        alone cannot show that setup recorded nothing."""
        pinned = Path(f['command'][-1]).parents[1] / '.git' / 'pinned-tools'
        self.assertEqual(sorted(p.name for p in pinned.iterdir()) if pinned.exists() else [], [])

    def run_bytes(self, f, **env):
        """Run setup reading bytes, decoded without newline translation, so a raw carriage return stays
        visible."""
        result = subprocess.run(f['command'], env=dict(f['env'], **env), capture_output=True)
        return result.returncode, result.stdout.decode(), result.stderr.decode()

    def test_setup_prints_a_tool_without_this_platforms_build_escaped(self):
        # A tool .mise.toml names and mise.lock pins with no build for this platform is skipped with a
        # bullet. Its name and version come from those files, so a control character in either prints
        # escaped and cannot rewrite the line.
        f = self.fixture(('linux-x64', 'linux-arm64', 'macos-arm64'))
        name, version = 'x\x1b[2K\rok', '1\x1b[2K\r2'
        (f['root'] / '.mise.toml').write_text(f['toml'] + f'"{name}" = "1"\n')
        (f['root'] / 'mise.lock').write_text(f['lock'] + f'\n[[tools."{name}"]]\nversion = "{version}"\n')
        code, stdout, stderr = self.run_bytes(f)
        self.assertEqual(code, 0, stderr)
        platform = re.search(r'has no (\S+) build', stdout)
        self.assertTrue(platform, stdout)
        self.assertIn(f'• {_printf_q(name)} {_printf_q(version)}: mise.lock has no {platform[1]} build; not '
                      'installed on this host', stdout.split('\n'))
        self.assertNotIn('\x1b', stdout)
        self.assertNotIn('\r', stdout)

    def test_setup_refusals_print_a_locked_version_escaped(self):
        # TOML strings may hold C1 controls, so a version such as 0.12.22<U+009B>2K parses and could reach
        # setup's refusals once mise installed it. Each one names the tool and version escaped.
        version = '0.12.22\u009b2K'
        label = f'uv@{_printf_q(version)}'
        for name in ('elsewhere', 'listed', 'missing', 'empty'):
            with self.subTest(name):
                f = self.fixture(('linux-x64', 'linux-arm64', 'macos-arm64'))
                (f['root'] / 'mise.lock').write_text(
                    f['lock'].replace('version = "0.12.22"', f'version = "{version}"'), encoding='utf-8')
                own = f['data'] / 'installs' / 'uv' / version
                outside = (f"Fix: mise listed a directory outside uv's install directory {_printf_q(str(own))}; "
                           'make MISE_DATA_DIR')
                env = {}
                if name == 'elsewhere':
                    # The uv mise lists reports 0.12.22 and lies outside the locked version's root.
                    expected = f'but mise.lock pins uv {_printf_q(version)}. (the {label} install). {outside}'
                elif name == 'listed':
                    # mise lists an install directory under the locked version's root, which holds the C1 byte.
                    (own / 'bin').mkdir(parents=True)
                    env['FIXTURE_BIN_PATHS'] = json.dumps({'uv': str(own / 'bin')})
                    expected = f'({label}, as mise bin-paths printed it). Fix: point MISE_DATA_DIR'
                elif name == 'missing':
                    # A listed absolute directory that does not exist gets the reinstall fix.
                    env['FIXTURE_BIN_PATHS'] = json.dumps({'uv': str(own / 'bin')})
                    expected = f'({label}, as mise bin-paths printed it). Fix: delete {_printf_q(str(own))}, then'
                else:
                    # A listed directory that holds no uv.
                    empty = f['data'] / 'empty'
                    empty.mkdir()
                    env['FIXTURE_BIN_PATHS'] = json.dumps({'uv': str(empty)})
                    expected = (f'✗ no executable uv in the {label} install directories: {_printf_q(str(empty))}. '
                                f'{outside}')
                code, stdout, stderr = self.run_bytes(f, **env)
                self.assertNotEqual(code, 0, stdout)
                self.assertIn(expected, stderr)
                self.assertNotIn('\u009b', stderr)
                self.assert_no_record(f)

    def test_setup_refusals_print_a_tool_name_escaped(self):
        # A tool's name comes from .mise.toml, so a control character in it prints escaped on each refusal
        # that names it: no lock entry, no executable in its install directories, and no version check.
        name = 'x\x1b[2K\rok'
        platforms = ('linux-x64', 'linux-arm64', 'macos-arm64')
        builds = ''.join(f'\n[tools."{name}"."platforms.{platform}"]\nurl = "https://example.invalid/x"\n'
                         for platform in platforms)
        for route in ('unlocked', 'no executable', 'no version check'):
            with self.subTest(route):
                f = self.fixture(platforms)
                (f['root'] / '.mise.toml').write_text(f['toml'] + f'"{name}" = "1"\n')
                env = {}
                if route == 'unlocked':
                    expected = (f'✗ pinned tools: mise.lock must hold exactly one entry for {_printf_q(name)} '
                                "(found: none). Fix: edit the pin in .mise.toml, run 'mise lock', then rerun "
                                'repository setup')
                else:
                    (f['root'] / 'mise.lock').write_text(f['lock'] + f'\n[[tools."{name}"]]\nversion = "1"\n' + builds)
                    # mise lists a directory outside the tool's own install directory, whose name holds the
                    # control characters and so would be refused before anything in it is looked at.
                    own = f['data'] / 'installs' / name / '1'
                    listed = f['data'] / 'listed'
                    listed.mkdir()
                    env['FIXTURE_BIN_PATHS'] = json.dumps({'uv': str(f['installed']), name: str(listed)})
                    label = f'{_printf_q(name)}@1'
                    if route == 'no executable':
                        expected = (f'✗ no executable {_printf_q(name)} in the {label} install directories: '
                                    f'{_printf_q(str(listed))}. Fix: mise listed a directory outside '
                                    f"{_printf_q(name)}'s install directory {_printf_q(str(own))}; make")
                    else:
                        # An executable of this name is there, but gate-lib reads no version report for it.
                        (listed / name).write_text('#!/usr/bin/env bash\necho 1\n')
                        (listed / name).chmod(0o755)
                        expected = (f'✗ pinned tools: no version check for {_printf_q(name)}. Fix: add a pattern '
                                    f'for {_printf_q(name)} to gate__reported_version in gate/gate-lib.sh')
                code, stdout, stderr = self.run_bytes(f, **env)
                self.assertNotEqual(code, 0, stdout)
                self.assertIn(expected, stderr)
                self.assertNotIn('\x1b', stderr)
                self.assertNotIn('\r', stderr)
                self.assert_no_record(f)

    def test_setup_names_gitleaks_pin_drift_before_a_reinstall(self):
        # A gitleaks that reports the pinned version but is not the pinned release's bytes: a reinstall
        # would bring the same binary back while the pin and gate-lib's hashes disagree.
        f = self.fixture(('linux-x64', 'linux-arm64', 'macos-arm64'),
                         {'gitleaks': ('8.24.2', {'gitleaks': '8.24.2'})})
        result = subprocess.run(f['command'], env=f['env'], text=True, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"✗ gitleaks checksum mismatch for {_q(f['dirs']['gitleaks'] / 'gitleaks')} (", result.stderr)
        self.assertIn('release binary. (the gitleaks@8.24.2 install). Fix: first make the gitleaks pin in '
                      '.mise.toml and mise.lock agree with GATE_GITLEAKS_VERSION and its GATE_GITLEAKS_BIN_SHA256_* '
                      f"hashes in gate/gate-lib.sh; if they already agree, delete {_q(f['data'])}/installs/gitleaks/8.24.2, "
                      'then rerun bash scripts/setup-agent-environment.sh, which reinstalls it\n', result.stderr)
        self.assert_no_record(f)
        self.assertNotIn('export PATH=', result.stdout)

    def test_setup_refuses_shims_and_tilde_entries_before_anything_on_path_runs(self):
        f = self.fixture(('linux-x64', 'linux-arm64', 'macos-arm64'))
        tmp = f['tmp']
        log = tmp / 'ran.log'
        # Every command setup could find first is a logging stub, git included; none may run.
        stub = f'#!{_bash()}\necho "$0 $*" >> "{log}"\nexit 99\n'
        shims = tmp / 'data' / 'mise' / 'shims'
        own_data = tmp / '.mise'
        stubs = tmp / 'stubs'
        for directory in (shims, own_data / 'shims', stubs):
            directory.mkdir(parents=True)
            for name in ('git', 'env', 'dirname', 'cat', 'python3', 'uname', 'mise', 'curl', 'mktemp', 'grep', 'awk'):
                (directory / name).write_text(stub)
                (directory / name).chmod(0o755)
        link = tmp / 'tools-link'
        link.symlink_to(shims)
        own = {'MISE_DATA_DIR': str(own_data)}
        cases = [(str(shims), f'PATH holds the shims directory {shims}', {}),
                 (str(link), f'PATH holds the shims directory {link}', {}),
                 (str(own_data / 'shims'), f'PATH holds the shims directory {own_data / "shims"}', own),
                 (f'/tmp/a\nb:{shims}', f'PATH holds the shims directory {shims}', {}),
                 ('~/.mise/shims', 'PATH entry \\~/.mise/shims starts with ~, which only Bash expands', own)]
        for entry, message, extra in cases:
            with self.subTest(entry=entry):
                env = dict(f['env'], PATH=f'{entry}:{stubs}', **extra)
                result = subprocess.run(f['command'], env=env, text=True, capture_output=True)
                self.assertNotEqual(result.returncode, 0, entry)
                self.assertIn(message, result.stderr)
                self.assertNotIn('command not found', result.stderr)
        self.assertFalse(log.exists())
        self.assertFalse(f['hooks_log'].exists())
        self.assertFalse(f['mise_log'].exists())
