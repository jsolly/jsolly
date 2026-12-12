import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** John's scanner stages (2026-12-10): where each scanner runs, and where it must not. */
const read = (path: string) => readFileSync(path, 'utf8');

describe('scanner stages', () => {
  it('keeps gitleaks on the commit index, the push range and the full-gate range', () => {
    const precommit = read('.git-hooks/pre-commit');
    const lib = read('gate/gate-lib.sh');
    const run = read('gate/run.sh');
    const split = run.indexOf('[[ "$phase" == full ]] || exit 0');
    const fast = run.slice(0, split);
    const full = run.slice(split);
    expect(split).toBeGreaterThan(-1);
    expect(precommit).toContain('gate_begin_commit "jsolly"');
    expect(lib).toContain('gate_secrets_scan_staged');
    expect(lib).toContain('gate_gitleaks_scan git --no-banner --no-color --redact --verbose --pre-commit --staged');
    expect(fast).toContain('run_step "workflow security" python3 -I gate/security-scan.py commit');
    expect(fast).toContain('run_step "actionlint" npm run check:actions');
    expect(fast).not.toContain('gate_secrets_scan_unpushed');
    expect(fast).not.toContain('security-scan.py semgrep');
    expect(fast).not.toContain('security-scan.py osv');
    expect(full).toContain('run_step "gitleaks (range)" gate_secrets_scan_unpushed');
    expect(full).toContain('run_step "semgrep" python3 -I gate/security-scan.py semgrep');
    expect(full).toContain('run_step "osv-scanner" python3 -I gate/security-scan.py osv');
    expect(lib).toContain('--log-opts="--text --diff-merges=remerge --no-color --no-textconv $range"');
    expect(lib).toContain('range="refs/remotes/origin/main..HEAD"');
  });

  it('keeps Semgrep and OSV-Scanner off pre-push, and Checkov and Trivy out of the gate', () => {
    const prepush = read('.git-hooks/pre-push');
    const ci = read('.github/workflows/ci.yml');
    const gate = [
      prepush,
      read('.git-hooks/pre-commit'),
      read('gate/run.sh'),
      read('gate/gate-lib.sh'),
      read('gate/security-scan.py'),
      ci,
    ].join('\n');
    expect(prepush).toContain('gate_gitleaks_scan git --no-banner --no-color --redact --log-opts="$opts"');
    expect(prepush).not.toMatch(/\b(semgrep|osv-scanner|checkov|trivy)\b/u);
    expect(gate).not.toMatch(/\b(checkov|trivy)\b/iu);
    expect(existsSync('.github/workflows/security.yml')).toBe(false);
    expect(ci).toContain('install_args: node uv gitleaks osv-scanner');
    expect(ci).toContain('npm run gate');
    expect(ci).not.toMatch(/\blabeled\b|dependabot\[bot\]|ow-ci|Deferred validation|ci-deferred/u);
    const scan = read('gate/security-scan.py');
    expect(scan).toContain('"p/default"');
    expect(scan).toContain('"package-lock.json"');
  });
});
