<img src="assets/logo.svg" alt="vibeCAD" width="320">

Onshape for you and your coding agent. The agent sees the live model as data and changes it through tools you approve.

- An Onshape window with a real Claude Code or Codex terminal beside it
- Live context: what is open and selected, features, parts and geometry
- Edits ask first, are checked afterwards, and are logged

## Install

**Linux** (x86-64, with Chromium or Chrome):

```bash
gh release download --repo heitorsDev/vibeCAD --pattern install.sh --output - | bash
```

It adds the program, a launcher entry and the Claude Code plugin. Run it again to update. While this repository is private, it needs a signed-in `gh`. In a copy of the source code, `./install.sh` builds with Rust instead.

**Windows** (10 or 11, with Chrome or Edge): download `vibecad-windows-x86_64.exe` from the latest release and open it. The file is not signed, so Windows may warn the first time. The terminal beside Onshape gives agents the tools by itself. To use them elsewhere, name the file `vibecad.exe`, put it in a folder on your PATH, and add the plugin in this repository to Claude Code.

Then open vibeCAD from the launcher or run `vibecad start`.
What works and what does not yet is in [SPEC.md](SPEC.md).

vibeCAD is not made or endorsed by Onshape or PTC.
