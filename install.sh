#!/usr/bin/env bash
# Installs the binary, an app launcher entry and the Claude Code plugin for this user.
set -euo pipefail
cd "$(dirname "$0")"
cargo install --quiet --path . --root "$HOME/.local" --force
icons="$HOME/.local/share/icons/hicolor/scalable/apps"
mkdir -p "$HOME/.local/share/applications" "$icons"
cp assets/icon.svg "$icons/vibecad.svg"
cat > "$HOME/.local/share/applications/vibecad.desktop" <<D
[Desktop Entry]
Type=Application
Name=vibeCAD
Comment=Onshape with live context for coding agents
Exec=$HOME/.local/bin/vibecad start
Icon=vibecad
Categories=Graphics;Engineering;
D
# The plugin runs from its own copy, so work in this folder never changes the installed one.
copy="$HOME/.local/share/vibecad-plugin"
mkdir -p "$copy"
rm -rf "$copy/.claude-plugin" "$copy/plugin"
cp -r .claude-plugin plugin "$copy/"
claude plugin marketplace add "$copy" 2>/dev/null || claude plugin marketplace update vibecad
claude plugin install vibecad@vibecad --scope user

# Left over from the old name. Settings and the sign-in move when vibeCAD first starts.
rm -f "$HOME/.local/share/applications/onshape-bridge.desktop" "$HOME/.local/bin/onshape-bridge"
if grep -q '"onshape-bridge@' "$HOME/.claude/plugins/installed_plugins.json" 2>/dev/null; then
  claude plugin uninstall onshape-bridge@onshape-bridge --scope user || true
  claude plugin marketplace remove onshape-bridge || true
fi
