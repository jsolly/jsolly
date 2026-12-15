import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/** scripts/gitleaks.sh gives the hooks and CI the pinned Gitleaks without mise or a manual install. */
const SOURCE = process.cwd();
const VERSION = readFileSync(join(SOURCE, 'scripts/gitleaks.sh'), 'utf8').match(/^GITLEAKS_VERSION=(\S+)$/mu)?.[1];
const scratch: string[] = [];
afterAll(() => { for (const path of scratch) rmSync(path, { recursive: true, force: true }); });

describe('the pinned gitleaks', () => {
  it('reaches a machine with no gitleaks installed, at the pinned version', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/u);
    const got = spawnSync('bash', ['scripts/gitleaks.sh'], { cwd: SOURCE, encoding: 'utf8' });
    expect(got.status, got.stderr).toBe(0);
    const ran = spawnSync(got.stdout.trim(), ['version'], { encoding: 'utf8' });
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout.trim()).toBe(VERSION);
  });

  // A tampered or swapped download must never become the scanner; nothing else would notice it.
  it('refuses a download that does not match its pinned checksum, and caches nothing', () => {
    const root = mkdtempSync(join(tmpdir(), 'jsolly-gitleaks-'));
    scratch.push(root);
    const bin = join(root, 'bin'); const cache = join(root, 'cache');
    mkdirSync(bin);
    writeFileSync(join(bin, 'curl'),
      '#!/usr/bin/env bash\nwhile (($#)); do [[ $1 == --output ]] && printf swapped > "$2"; shift; done\n', { mode: 0o755 });
    const got = spawnSync('bash', ['scripts/gitleaks.sh'], {
      cwd: SOURCE, encoding: 'utf8',
      env: { ...process.env, XDG_CACHE_HOME: cache, PATH: `${bin}:${process.env['PATH'] ?? '/usr/bin:/bin'}` },
    });
    expect(got.status, got.stdout).not.toBe(0);
    expect(got.stdout).toBe('');
    expect(got.stderr).toContain('does not match its pinned SHA-256');
    const kept = spawnSync('find', [cache, '-name', 'gitleaks'], { encoding: 'utf8' });
    expect(existsSync(cache) ? kept.stdout : '').toBe('');
  });
});
