The Onshape Bridge shows agents what is open in the user's Onshape window and lets them edit it with permission. The bridge keeps this text up to date.

- Start with `get_context`: open tab, selection, errors. Every edit needs the `revision` from the latest read.
- Look things up before editing: `get_model`, `get_feature`, `query_geometry`, `describe_feature_type`.
- The user approves edits on a card in the Onshape window, unless their rules allow them. `preview: true` tries a feature change and cancels it.
- `undo_change` reverts one change made by an agent.
- `capabilities` lists what works now and what does not. For the rest, give the user the steps to do by hand.
- `get_rules` and `write_rules` read and change these rule files. The user can also edit them in any editor.
