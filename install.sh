#!/usr/bin/env bash
# Installs vibeCAD on Linux for this user: the program, an app launcher entry and the Claude Code plugin.
#
#   install.sh [vX.Y.Z]
#
# On its own it downloads the latest release, or the one you name. Inside an unpacked release it
# installs that one, and inside the source code it builds first. Running it again updates.
set -euo pipefail

REPO="heitorsDev/vibeCAD"
PACKAGE="vibecad-linux-x86_64.tar.gz"

fail() { echo "vibeCAD: $*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

# download <version or nothing> <folder>
download() {
  local version="$1" to="$2"
  [ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ] || fail "releases are only made for 64-bit Intel/AMD Linux"
  # While the repository is private, only a signed-in gh can see its releases.
  if has gh && gh auth status >/dev/null 2>&1; then
    gh release download ${version:+"${version}"} --repo "${REPO}" --pattern "${PACKAGE}" --pattern SHA256SUMS --dir "${to}" \
      || fail "the release could not be downloaded"
  else
    local from="https://github.com/${REPO}/releases/latest/download"
    [ -z "${version}" ] || from="https://github.com/${REPO}/releases/download/${version}"
    for file in "${PACKAGE}" SHA256SUMS; do
      curl -fsSL "${from}/${file}" -o "${to}/${file}" \
        || fail "cannot download ${from}/${file}. If the repository is private, sign in with 'gh auth login' first"
    done
  fi
  (cd "${to}" && grep " \*\?${PACKAGE}\$" SHA256SUMS | sha256sum --check --quiet) || fail "the download is damaged"
  tar -xzf "${to}/${PACKAGE}" -C "${to}"
}

install_plugin() {
  # The plugin runs from its own copy, so work in the source folder never changes the installed one.
  local from="$1" copy="$HOME/.local/share/vibecad-plugin"
  mkdir -p "$copy"
  rm -rf "$copy/.claude-plugin" "$copy/plugin"
  cp -r "$from/.claude-plugin" "$from/plugin" "$copy/"
  if ! has claude; then
    echo "Claude Code was not found, so its plugin was not added. Run this again after installing it."
    return
  fi
  claude plugin marketplace add "$copy" 2>/dev/null || claude plugin marketplace update vibecad
  claude plugin install vibecad@vibecad --scope user
  claude plugin update vibecad@vibecad --scope user || true

  # Left over from the old name. Settings and the sign-in move when vibeCAD first starts.
  if grep -q '"onshape-bridge@' "$HOME/.claude/plugins/installed_plugins.json" 2>/dev/null; then
    claude plugin uninstall onshape-bridge@onshape-bridge --scope user || true
    claude plugin marketplace remove onshape-bridge || true
  fi
}

# Everything is in functions, so a download of this script that stops halfway runs nothing.
main() {
  local from="" script="${BASH_SOURCE[0]:-}"
  if [ -f "${script}" ]; then from="$(cd "$(dirname "${script}")" && pwd)"; fi

  if [ -n "${from}" ] && [ -f "${from}/Cargo.toml" ]; then
    cargo install --quiet --path "${from}" --root "$HOME/.local" --force
  else
    if [ -z "${from}" ] || [ ! -f "${from}/vibecad" ] || [ ! -d "${from}/plugin" ]; then
      work="$(mktemp -d)"
      trap 'rm -rf "${work}"' EXIT
      download "${1:-}" "${work}"
      from="${work}/vibecad"
    fi
    install -Dm755 "${from}/vibecad" "$HOME/.local/bin/vibecad"
  fi

  local icons="$HOME/.local/share/icons/hicolor/scalable/apps"
  mkdir -p "$HOME/.local/share/applications" "$icons"
  cp "${from}/assets/icon.svg" "$icons/vibecad.svg"
  cat > "$HOME/.local/share/applications/vibecad.desktop" <<D
[Desktop Entry]
Type=Application
Name=vibeCAD
Comment=Onshape with live context for coding agents
Exec=$HOME/.local/bin/vibecad start
Icon=vibecad
Categories=Graphics;Engineering;
D
  rm -f "$HOME/.local/share/applications/onshape-bridge.desktop" "$HOME/.local/bin/onshape-bridge"
  install_plugin "${from}"

  has chromium || has chromium-browser || has google-chrome-stable || has google-chrome \
    || echo "vibeCAD needs Chromium or Chrome, and neither was found. Install one before starting it."
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) echo "Add $HOME/.local/bin to your PATH, so that agents find vibecad." ;;
  esac
  echo "vibeCAD is installed. Open it from the launcher, or run: vibecad start"
}

main "$@"
