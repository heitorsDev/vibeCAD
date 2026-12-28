# vibeCAD

Gives coding agents live context from Onshape, and tools to edit the model with approval. Read `SPEC.md` before changing behaviour.

## Commits and pushes

- Make granular commits: one logical change each, with its tests and docs. Never bundle unrelated changes.
- Push after every commit.
- Use `type: summary` in the imperative: `feat`, `fix`, `docs`, `test`, `chore`, `refactor`.
- Run the checks below before committing code. Do not commit a failing state.
- This repo belongs to the `heitorsDev` account. Its git identity and credentials are set in the local git config; do not change the global ones.

## Checks

```bash
cargo test
cargo build --release && python3 tests/mock_e2e.py   # real headless Chromium, mock Onshape page
python3 tests/gate_e2e.py                            # approvals and undo
python3 tests/session_e2e.py                         # sign-in survives restarts
python3 tests/terminal_e2e.py                        # terminal, inline box and style, with a fake agent (add a folder for screenshots)
python3 tests/tools_e2e.py                           # assembly, FeatureScript and tab tools, on a mock of Onshape
python3 tests/features_e2e.py                        # feature edits and undo, on a stand-in for Onshape's feature functions
python3 tests/sketch_e2e.py                          # edit_sketch, on a stand-in for Onshape's sketch functions
```

`./install.sh` installs the binary, launcher entry and Claude Code plugin. A running window keeps the old version until it is reopened.

## Rules

- **Context, not buttons.** No tool may click, type, open menus or fill in dialogs. Change the model by calling Onshape's own page functions with structured values, then verify by reading again. `render_view` and the pending assembly, FeatureScript and tab tools still send input, from `src/page_ui.js`, and are being converted: do not add to that.
- Never invent a function name. Use only functions seen in the live page.
- Only `src/adapter.js` (read-only context), `src/page.js` with `src/page_*.js` (tools) and `src/look.js` (colours and layout) may know Onshape's internals.
- Never open visible windows for tests, and never raise the window: it takes the user's focus and pointer. Use `VIBECAD_HEADLESS=1`.
- New tools start with `"pending": true` in `src/tools.json`, which keeps them from agents. Remove it only after the tool has run in real Onshape.
- Never guess: anything vibeCAD cannot read is reported as unknown.
- Never read cookies, tokens or sign-in pages.
- Test live changes only in the Onshape document `throwaway`.
- Never answer an agent's or Onshape's permission question for the user. Only `yolo` mode skips approvals, and only the user can turn it on, in the Activity panel.
