#!/usr/bin/env bash
# Installs the binary, an app launcher entry and the Claude Code plugin for this user.
set -euo pipefail
cd "$(dirname "$0")"
cargo install --quiet --path . --root "$HOME/.local" --force
mkdir -p "$HOME/.local/share/applications"
cat > "$HOME/.local/share/applications/onshape-bridge.desktop" <<D
[Desktop Entry]
Type=Application
Name=Onshape Bridge
Comment=Onshape with live context for coding agents
Exec=$HOME/.local/bin/onshape-bridge start
Categories=Graphics;Engineering;
D
claude plugin marketplace add "$PWD" 2>/dev/null || claude plugin marketplace update onshape-bridge
claude plugin install onshape-bridge@onshape-bridge --scope user
