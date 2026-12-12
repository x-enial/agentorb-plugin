#!/usr/bin/env bash
# Puts Node.js on this computer for the AgentOrb plugin when it's missing or older than 18 (run by /agentorb:init).
# Every plugin script runs on Node, and Claude Code's own installer doesn't include it (a Dec 10 2026 sign-up's init
# never reached the board for that reason).
#
# No admin rights and no package manager: the official build from nodejs.org (the current LTS line), checked against
# nodejs.org's published SHA-256, and only its `node` binary copied into the folder Claude Code itself lives in
# (~/.local/bin for its installer, on Windows too). That folder is already on PATH, so this session, its hooks and
# new terminals find it. Only the binary: the plugin uses nothing else (no npm).
#
# Exit codes: 0 Node is there (already, or now), 1 couldn't install (it says why and what to do instead).
set -euo pipefail

MAJOR="${AGENTORB_NODE_MAJOR:-24}"
DIST="${AGENTORB_NODE_DIST:-https://nodejs.org/dist}"
have() { command -v "$1" >/dev/null 2>&1; }
fail() {
  echo "Couldn't install Node.js: $1"
  echo "Install it yourself from https://nodejs.org/en/download (Windows: winget install OpenJS.NodeJS.LTS; macOS: brew install node), open a new terminal, and run /agentorb:init again."
  exit 1
}

if have node; then
  current=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  if [ "${current:-0}" -ge 18 ] 2>/dev/null; then
    echo "Node.js $(node -v) is already installed."
    exit 0
  fi
fi

case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) fail "no Node.js build for this processor ($(uname -m))." ;;
esac
case "$(uname -s)" in
  Linux) plat=linux ext=tar.gz bin=node ;;
  Darwin) plat=darwin ext=tar.gz bin=node ;;
  MINGW* | MSYS* | CYGWIN*) plat=win ext=zip bin=node.exe ;;
  *) fail "this system ($(uname -s)) isn't one the script knows." ;;
esac
have curl || fail "curl isn't available."

# Where it goes: beside claude when that folder is writable (it's on PATH, since claude was found), else ~/.local/bin.
dir=""
if have claude; then
  dir=$(dirname "$(command -v claude)")
  [ -w "$dir" ] || dir=""
fi
[ -n "$dir" ] || dir="$HOME/.local/bin"
mkdir -p "$dir"

# The current LTS build for this system, and its checksum, from nodejs.org's list.
line=$(curl -fsSL "$DIST/latest-v$MAJOR.x/SHASUMS256.txt" | grep -E "  node-v[0-9.]+-$plat-$arch\.$ext\$" | head -n 1) || true
[ -n "$line" ] || fail "nodejs.org didn't list a build for $plat-$arch."
sum=${line%% *}
name=${line##* }
tmp=$(mktemp -d 2>/dev/null || mktemp -d -t agentorb-node)
trap 'rm -rf "$tmp"' EXIT

echo "Downloading $name from nodejs.org..."
curl -fsSL "$DIST/latest-v$MAJOR.x/$name" -o "$tmp/$name" || fail "the download didn't finish."
if have sha256sum; then got=$(sha256sum "$tmp/$name" | cut -d' ' -f1)
elif have shasum; then got=$(shasum -a 256 "$tmp/$name" | cut -d' ' -f1)
else fail "no way to check the download (sha256sum or shasum)."
fi
[ "$got" = "$sum" ] || fail "the download doesn't match nodejs.org's checksum."

folder=${name%.$ext}
if [ "$ext" = zip ]; then
  if have unzip; then unzip -q "$tmp/$name" -d "$tmp"
  elif [ -x /c/Windows/System32/tar.exe ]; then (cd "$tmp" && /c/Windows/System32/tar.exe -xf "$name")
  else powershell.exe -NoProfile -Command "Expand-Archive -LiteralPath '$(cygpath -w "$tmp/$name")' -DestinationPath '$(cygpath -w "$tmp")'" >/dev/null
  fi
  src="$tmp/$folder/$bin"
else
  tar -xzf "$tmp/$name" -C "$tmp"
  src="$tmp/$folder/bin/$bin"
fi
[ -f "$src" ] || fail "the download didn't contain $bin."
cp "$src" "$dir/$bin"
chmod +x "$dir/$bin" 2>/dev/null || true

version=$("$dir/$bin" -v 2>/dev/null) || fail "the installed node didn't run."
if have node && [ "$(node -v 2>/dev/null)" = "$version" ]; then
  echo "Installed Node.js $version at $dir/$bin."
else
  echo "Installed Node.js $version at $dir/$bin, but \`node\` here runs $(node -v 2>/dev/null || echo nothing): that folder isn't first on PATH."
  echo "Put it first (export PATH=\"$dir:\$PATH\" in your shell profile), open a new terminal, and run /agentorb:init again."
  exit 1
fi
