#!/bin/bash
# Smoke-test a packaged percy executable.
#
# Treats the binary as broken if `--version` exits non-zero, prints no version,
# or emits a runtime-error marker — a bare exit-code check misses startup crashes.
# Then checks what the binary is made of and that it can do real work: the bundled
# Node, the CA certificates it trusts, loading a PAC file, and finding snapshots.
#
# Usage: scripts/verify-executable.sh [path-to-binary]   (default: ./percy)
set -u -o pipefail

BIN="${1:-./percy}"
echo "Verifying: $BIN --version"

# Capture stdout+stderr together; keep the exit code without tripping set -e.
output="$("$BIN" --version 2>&1)"
status=$?

echo "----- output -----"
echo "$output"
echo "------------------"

if [ "$status" -ne 0 ]; then
  echo "::error::'$BIN --version' exited with status $status"
  exit 1
fi

# Scan for the signatures a binary that crashed on startup leaves behind.
if echo "$output" | grep -qiE 'UnhandledPromiseRejection|is not a function|TypeError|ReferenceError|SyntaxError|Cannot find module|Error:'; then
  echo "::error::'$BIN --version' emitted a runtime error (binary is broken)"
  exit 1
fi

# A healthy binary prints its semver. If it crashed before printing one, fail.
if ! echo "$output" | grep -qE '[0-9]+\.[0-9]+\.[0-9]+'; then
  echo "::error::'$BIN --version' did not print a valid version string"
  exit 1
fi

echo "OK: $BIN is healthy"

# pkg's default targets follow the host arch, so assert explicitly.
arch_info="$(file "$BIN")"
if ! echo "$arch_info" | grep -qE 'x86[-_]64|PE32\+'; then
  echo "::error::'$BIN' is not an x86-64 binary: $arch_info"
  exit 1
fi
echo "OK: $BIN is x86-64"

# These checks need no Percy token and create nothing outside a temp folder.
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FILES="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/files"

# Windows programs need Windows paths
native() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else echo "$1"; fi; }

# The bundled Node is what customers actually run, and they can't patch it.
node_version="v$(tr -d '[:space:]' < "$FILES/../../.nvmrc")"
runtime="$(PKG_EXECPATH=PKG_INVOKE_NODEJS "$BIN" "$(native "$FILES/executable-probe.cjs")" 2>&1)"
echo "Bundled runtime: $runtime"
if [ "$runtime" != "$node_version x64 brotli-fix=true distrusted-roots=0" ]; then
  echo "::error::expected '$node_version x64 brotli-fix=true distrusted-roots=0'"
  exit 1
fi
echo "OK: $BIN bundles Node $node_version"

mkdir "$WORK/site"
echo '<!doctype html><title>Test</title><p>Hello</p>' > "$WORK/site/index.html"

# Fails unless a dry run exits normally, finds the snapshot, and has no hidden errors
dry_run() {
  local output status
  output="$("$BIN" snapshot --dry-run "$1" 2>&1)"
  status=$?
  if [ "$status" -ne 0 ] || ! echo "$output" | grep -q 'Found 1 snapshot' ||
    echo "$output" | grep -qE 'garbage collection|Uncaught exception'; then
    echo "$output"
    echo "::error::'$BIN snapshot --dry-run $1' failed with status $status"
    exit 1
  fi
}

dry_run "$(native "$WORK/site")"
echo "OK: $BIN finds snapshots"

# This host doesn't exist. Its sitemap can only be found by loading the PAC file, running it, and
# sending the request to the proxy it names.
PKG_EXECPATH=PKG_INVOKE_NODEJS "$BIN" "$(native "$FILES/executable-proxy.cjs")" "$(native "$WORK/proxy.pac")" &
proxy=$!
trap 'kill "$proxy" 2>/dev/null; rm -rf "$WORK"' EXIT
for _ in $(seq 1 60); do [ -s "$WORK/proxy.pac" ] && break; sleep 0.5; done

PERCY_PAC_FILE_URL="file://$(native "$WORK/proxy.pac" | sed 's|^\([A-Za-z]:\)|/\1|')"
export PERCY_PAC_FILE_URL
dry_run http://percy-pac-check.invalid/sitemap.xml
echo "OK: $BIN sends requests through a PAC file"
