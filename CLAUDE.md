# Onshape Bridge

Gives coding agents live context from Onshape, and later editing tools. Read `SPEC.md` before changing behaviour.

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
python3 tests/copilot_e2e.py                         # side copilot, with a fake harness (add a folder for screenshots)
```

`./install.sh` installs the binary, launcher entry and Claude Code plugin. A running window keeps the old version until it is reopened.

## Rules

- Only `src/adapter.js` may know Onshape's internals. It is read-only.
- Never guess: anything the bridge cannot read is reported as unknown.
- Never read cookies, tokens or sign-in pages.
- Test live changes only in the Onshape document `throwaway`.
- The side copilot's agent gets the bridge's tools and no others. Never add a flag that skips permissions or approvals.
