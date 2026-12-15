#!/usr/bin/env bash
# Prints the path of the pinned Gitleaks release, downloading it first when this machine has no
# verified copy. Hooks and CI both call it, so this file is the one place the version lives.
# The release tarball comes straight from its pinned GitHub release URL (no API lookup), must match
# the SHA-256 pinned below for this platform, and is unpacked into a per-digest user cache that
# every repository with this file shares. Any download, checksum or unpack failure exits non-zero:
# the scan never runs on an unverified binary and is never skipped.
((BASH_VERSINFO[0] >= 5)) || { echo "✗ $0 requires Bash >= 5, not $BASH_VERSION. Install Bash 5 or newer and run this command with that shell." >&2; exit 1; }
set -euo pipefail

GITLEAKS_VERSION=8.24.2

# sha256sum on Linux, shasum (Perl) on macOS; minimal Linux images may lack shasum. The file goes
# in on stdin and the digest is compared here, with no --check flags: macOS 27's sha256sum is
# BSD's, which rejects them, and every implementation prints the digest first.
gitleaks_sha256_matches() { # <digest> <file>
  local actual
  if command -v sha256sum >/dev/null; then actual="$(sha256sum <"$2")" || return 1
  elif command -v shasum >/dev/null; then actual="$(shasum -a 256 <"$2")" || return 1
  else echo "✗ gitleaks.sh needs sha256sum or shasum to verify the pinned Gitleaks release" >&2; return 1
  fi
  [[ "${actual%% *}" == "$1" ]]
}

# Fetch <url>, verify it against <digest>, unpack its gitleaks binary into <cache>/<digest>/ and
# print the binary's path. A binary already there was verified when it was placed, so it is reused.
gitleaks_fetch() { # <cache> <url> <digest>
  local cache="$1" url="$2" digest="$3" dir bin work
  dir="$cache/$digest"
  bin="$dir/gitleaks"
  if [[ -x "$bin" ]]; then printf '%s\n' "$bin"; return 0; fi
  mkdir -p "$cache" || { echo "✗ could not create the Gitleaks cache $cache" >&2; return 1; }
  work="$(mktemp -d "$cache/download.XXXXXX")" || { echo "✗ could not create a download folder in $cache" >&2; return 1; }
  if ! curl --fail --location --silent --show-error --connect-timeout 10 --max-time 120 "$url" --output "$work/gitleaks.tar.gz"; then
    rm -rf "$work"
    echo "✗ could not download Gitleaks from $url" >&2
    return 1
  fi
  if ! gitleaks_sha256_matches "$digest" "$work/gitleaks.tar.gz"; then
    rm -rf "$work"
    echo "✗ Gitleaks from $url does not match its pinned SHA-256 — verify the upstream release before changing the pin" >&2
    return 1
  fi
  if ! tar --no-same-owner -xzf "$work/gitleaks.tar.gz" -C "$work" gitleaks || [[ ! -f "$work/gitleaks" ]]; then
    rm -rf "$work"
    echo "✗ the verified Gitleaks tarball from $url has no gitleaks binary" >&2
    return 1
  fi
  if ! { chmod 755 "$work/gitleaks" && mkdir -p "$dir" && mv "$work/gitleaks" "$bin.tmp.$$" && mv "$bin.tmp.$$" "$bin"; }; then
    rm -rf "$work" "$bin.tmp.$$"
    echo "✗ could not place Gitleaks at $bin" >&2
    return 1
  fi
  rm -rf "$work"
  printf '%s\n' "$bin"
}

# The pinned release for this machine, cached under the user cache directory.
gitleaks_pinned() {
  local platform digest
  case "$(uname -s):$(uname -m)" in
    Darwin:arm64) platform=darwin_arm64 digest=90d13686937ac7429b97a3acbf1e1d0ce90d92ae2d0cf46a690bd8ae5230bea0 ;;
    Darwin:x86_64) platform=darwin_x64 digest=bc3c46f8039ba716ba8461fa6745c9d1cfb90ca2f5f881d8d0cf66b7ba7b742c ;;
    Linux:aarch64|Linux:arm64) platform=linux_arm64 digest=574a6d52573c61173add7ddb5e3cc68c0e82cb0735818a1eeb9a0a2de1643fbc ;;
    Linux:x86_64) platform=linux_x64 digest=fa0500f6b7e41d28791ebc680f5dd9899cd42b58629218a5f041efa899151a8e ;;
    *) echo "✗ no pinned Gitleaks release for $(uname -s) $(uname -m)" >&2; return 1 ;;
  esac
  gitleaks_fetch "${XDG_CACHE_HOME:-$HOME/.cache}/pinned-gitleaks" \
    "https://github.com/gitleaks/gitleaks/releases/download/v$GITLEAKS_VERSION/gitleaks_${GITLEAKS_VERSION}_$platform.tar.gz" \
    "$digest"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  (($# == 0)) || { echo "✗ usage: $0 (it takes no arguments and prints the pinned Gitleaks path)" >&2; exit 2; }
  gitleaks_pinned
fi
