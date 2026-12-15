#!/usr/bin/env python3
"""Exercise this repository's setup and tracked hooks with real Git and an isolated home."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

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


class CommittingTree(unittest.TestCase):
    """Git runs .git-hooks from the working tree; each checkout's hooks gate that checkout."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name).resolve()
        self.root = self.scratch / 'repo'
        self.root.mkdir()
        config = self.scratch / 'fixture.gitconfig'
        config.write_text('[maintenance]\n    auto = false\n')
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(('GIT_', 'PYTHON'))}
        self.env.update(HOME=str(self.scratch), GIT_CONFIG_GLOBAL=str(config), GIT_CONFIG_NOSYSTEM='1',
                        GIT_AUTHOR_NAME='fixture', GIT_AUTHOR_EMAIL='fixture@example.invalid',
                        GIT_COMMITTER_NAME='fixture', GIT_COMMITTER_EMAIL='fixture@example.invalid')
        self.git('init', '-q', '-b', 'main')
        (self.root / 'gate').mkdir()
        shutil.copy2(SOURCE / 'gate/gate-lib.sh', self.root / 'gate/gate-lib.sh')
        floor = (SOURCE / '.git-hooks/pre-commit').read_text().splitlines()[1]
        (self.root / '.git-hooks').mkdir()
        # Each hook reports the tree it gates, its arguments and the refs Git gave it on stdin; the
        # pre-commit also scans the index Git is committing with a fixture scanner.
        for hook in ('pre-commit', 'pre-push'):
            path = self.root / '.git-hooks' / hook
            path.write_text('#!/usr/bin/env bash\n' + floor + '''
set -euo pipefail
here="${BASH_SOURCE[0]}"
source "${here%/*}/../gate/gate-lib.sh"
gate_enter_committing_tree "${BASH_SOURCE[0]}" "$@"
printf 'root=%s\\n' "$ROOT"
printf 'args=%s\\n' "$*"
if [[ "${BASH_SOURCE[0]##*/}" == pre-push ]]; then while read -r line; do printf 'ref=%s\\n' "$line"; done; exit 0; fi
gate_secrets_scan_staged
''')
            path.chmod(0o755)
        (self.root / 'tools').mkdir()
        scanner = self.root / 'tools/gitleaks'
        scanner.write_text('''#!/usr/bin/env bash
if git diff --cached --text | grep -q REPO_FIXTURE_SECRET; then
  echo fixture-secret-found >&2
  exit 1
fi
''')
        scanner.chmod(0o755)
        # gate-lib asks its tree's scripts/gitleaks.sh for the scanner; here that is the fixture scanner.
        (self.root / 'scripts').mkdir()
        (self.root / 'scripts/gitleaks.sh').write_text(
            '#!/usr/bin/env bash\nprintf \'%s/tools/gitleaks\\n\' "$(cd "$(dirname "$0")/.." && pwd -P)"\n')
        (self.root / 'content.txt').write_text('baseline\n')
        self.git('add', '-A')
        self.git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture baseline')
        self.git('config', '--local', 'core.hooksPath', '.git-hooks')

    def git(self, *args, root=None, check=True):
        return subprocess.run(['git', '-C', str(root or self.root), *args], env=self.env,
                              text=True, capture_output=True, check=check)

    def commit(self, root):
        (root / 'content.txt').write_text(f'changed in {root.name}\n')
        return self.git('commit', '-qam', 'change', root=root)

    def test_each_checkout_commits_through_its_own_hook(self):
        result = self.commit(self.root)
        self.assertIn(f'root={self.root}', result.stdout + result.stderr)
        linked = self.scratch / 'linked'
        self.git('worktree', 'add', '-qb', 'linked', str(linked))
        result = self.commit(linked)
        self.assertIn(f'root={linked}', result.stdout + result.stderr)

    def test_the_primary_absolute_hooks_path_hands_over_to_the_linked_worktree_hook(self):
        # Claude desktop writes the primary's hooksPath, made absolute, into each linked worktree.
        linked = self.scratch / 'linked-absolute'
        self.git('worktree', 'add', '-qb', 'linked-absolute', str(linked))
        (linked / '.git-hooks/pre-push').write_text((linked / '.git-hooks/pre-push').read_text() + 'echo linked-own-hook\n')
        refs = 'refs/heads/x ' + 'a' * 40 + ' refs/heads/x ' + '0' * 40 + '\n'
        result = subprocess.run([str(self.root / '.git-hooks/pre-push'), 'origin', 'url'], cwd=linked, env=self.env,
                                text=True, capture_output=True, input=refs)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, f'root={linked}\nargs=origin url\nref={refs.strip()}\n')

    def test_a_tree_without_the_hook_fails_loudly(self):
        other = self.scratch / 'other'
        other.mkdir()
        self.git('init', '-q', root=other)
        result = subprocess.run([str(self.root / '.git-hooks/pre-commit')], cwd=other, env=self.env,
                                text=True, capture_output=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr, f'✗ {other} has no executable .git-hooks/pre-commit to gate its own tree\n')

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

    def test_the_tracked_pre_push_hands_its_arguments_to_the_committing_tree(self):
        text = (SOURCE / '.git-hooks/pre-push').read_text()
        self.assertIn('gate_enter_committing_tree "${BASH_SOURCE[0]}" "$@"', text)
        self.assertIn('gate_gitleaks_scan git --no-banner --no-color --redact --log-opts="$opts"', text)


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


class Setup(unittest.TestCase):
    """Setup installs the locked tools with mise, points Git at the tracked hooks and prints the shims line."""

    def fixture(self):
        """A checkout with a mise that logs each call and answers setup's."""
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        tmp = Path(scratch.name).resolve()
        root = tmp / 'repo'
        (root / 'scripts').mkdir(parents=True)
        shutil.copy2(SOURCE / 'scripts/setup-agent-environment.sh', root / 'scripts/setup-agent-environment.sh')
        shutil.copy2(SOURCE / 'scripts/gitleaks.sh', root / 'scripts/gitleaks.sh')
        (root / '.mise.toml').write_text('[tools]\nuv = "0.12.22"\n')
        # Setup fetches the pinned Gitleaks; fill this machine's cache once and let the fixture reuse it.
        cache = os.environ.get('XDG_CACHE_HOME') or str(Path.home() / '.cache')
        filled = subprocess.run(['bash', str(SOURCE / 'scripts/gitleaks.sh')], text=True, capture_output=True)
        self.assertEqual(filled.returncode, 0, filled.stderr)
        shims = tmp / 'mise data' / 'shims'
        bin_dir = tmp / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'mise').write_text('#!' + sys.executable + '\n' +
                                      'import json,os,sys\n'
                                      'args=sys.argv[1:]\n'
                                      'with open(os.environ["FIXTURE_MISE_LOG"],"a") as log: log.write(json.dumps(args)+"\\n")\n'
                                      'if args==["activate","bash","--shims"]: print(\'export PATH="\'+os.environ["FIXTURE_SHIMS"]+\':$PATH"\')\n'
                                      'elif args[:1] not in (["trust"],["install"],["--version"]): sys.exit(99)\n')
        (bin_dir / 'mise').chmod(0o755)
        env = {k: v for k, v in os.environ.items() if not k.startswith(('GIT_', 'MISE_', 'PYTHON', 'XDG_'))}
        env_file = tmp / 'session-env.sh'
        env.update(HOME=str(tmp), PATH=_fixture_path(bin_dir), GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1',
                   CLAUDE_ENV_FILE=str(env_file), FIXTURE_MISE_LOG=str(tmp / 'mise.jsonl'), FIXTURE_SHIMS=str(shims),
                   XDG_CACHE_HOME=cache)
        subprocess.run(['git', 'init', '-q', str(root)], env=env, check=True)
        return dict(tmp=tmp, root=root, env=env, env_file=env_file, shims=shims, mise_log=tmp / 'mise.jsonl',
                    command=[_bash(), str(root / 'scripts' / 'setup-agent-environment.sh')])

    def test_setup_installs_the_locked_tools_and_prints_the_shims_line(self):
        f = self.fixture()
        line = f'export PATH="{f["shims"]}:$PATH"'
        for _ in range(2):
            result = subprocess.run(f['command'], env=f['env'], text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.splitlines()[-1], line)
        # One line however often setup runs.
        self.assertEqual(f['env_file'].read_text(), line + '\n')
        calls = [json.loads(entry) for entry in f['mise_log'].read_text().splitlines()]
        self.assertEqual([call for call in calls if call != ['--version']],
                         [['trust', str(f['root'] / '.mise.toml')], ['install', '--locked'],
                          ['activate', 'bash', '--shims']] * 2)
        hooks_path = subprocess.run(['git', '-C', str(f['root']), 'config', '--local', '--get', 'core.hooksPath'],
                                    env=f['env'], text=True, capture_output=True, check=True)
        self.assertEqual(hooks_path.stdout, '.git-hooks\n')

    def test_setup_points_every_worktree_at_the_tracked_hooks(self):
        f = self.fixture()
        root, env = f['root'], f['env']

        def git(*args, cwd=root):
            return subprocess.run(['git', '-C', str(cwd), '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
                                   *args], env=env, text=True, capture_output=True, check=True).stdout

        git('commit', '-q', '--allow-empty', '-m', 'fixture baseline')
        linked = f['tmp'] / 'linked'
        git('worktree', 'add', '-qb', 'linked', str(linked))
        # Claude desktop writes the primary's hooksPath, made absolute, into each linked worktree.
        git('config', 'extensions.worktreeConfig', 'true')
        git('config', '--worktree', 'core.hooksPath', str(root / '.git-hooks'), cwd=linked)
        result = subprocess.run(f['command'], env=env, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(git('config', '--local', '--get', 'core.hooksPath'), '.git-hooks\n')
        self.assertEqual(git('config', '--show-scope', '--get', 'core.hooksPath', cwd=linked), 'worktree\t.git-hooks\n')

    def test_an_install_that_changes_hooks_path_fails_loudly(self):
        f = self.fixture()
        (f['root'] / 'package-lock.json').write_text('{}\n')
        npm = Path(f['env']['PATH'].split(os.pathsep)[0]) / 'npm'
        npm.write_text(f'#!{_bash()}\ngit config --local core.hooksPath hooks-from-a-lifecycle-script\n')
        npm.chmod(0o755)
        result = subprocess.run(f['command'], env=f['env'], text=True, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('✗ core.hooksPath is hooks-from-a-lifecycle-script after the installs, not .git-hooks: '
                      'a lifecycle script changed it.', result.stderr)
        self.assertFalse(f['env_file'].exists())


def _bash() -> str:
    """A Bash >= 5 by absolute path, never chosen by the PATH under test."""
    found = subprocess.run(['bash', '-c', '(( BASH_VERSINFO[0] >= 5 )) && printf "%s" "$BASH"'],
                           text=True, capture_output=True)
    if found.returncode != 0 or not os.path.isabs(found.stdout):
        raise AssertionError('Bash >= 5 is required')
    return found.stdout


def _fixture_path(*first):
    """`first`, then the directories of any rm wrapper ahead of the system one (a hosted session's
    rm guard), then the system directories."""
    system = ('/usr/bin', '/bin')
    guards = [str(path.parent) for path in tool_chain('rm') if str(path.parent) not in system]
    return os.pathsep.join([*map(str, first), *guards, *system])
