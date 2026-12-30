# vibeCAD: specification

Draft 2, 2026-12-28. Based on hands-on tests in the `throwaway` document (Onshape client 1.225, FeatureScript 3149).

## 1. Goal

Let an agent (Claude Code, Claude Desktop, Codex) work in Onshape alongside a person. It reads the live CAD state as structured data and edits through named operations. Screenshots are only for judging appearance.

**First rule: context, not buttons.** vibeCAD does not operate Onshape as a person would in a browser. No tool clicks, types, opens menus or fills in dialogs. It reads Onshape's own data, and it changes the model by calling the page's own functions with structured values, so Onshape still checks them, rebuilds, and records them for undo.

**Second rule: the agent never guesses.** Anything it needs is served as context, returned by a tool, or reported as unavailable with a reason.

### Status labels

| Label | Meaning |
|---|---|
| **Tested** | Done end to end in `throwaway` |
| **Seen** | The data or command exists in the page, but was not exercised |
| **Built, off** | The tool is written and passes on a mock page. Agents cannot see or call it until it has run in real Onshape |
| **Open** | Not verified. Must be proven before the tool is enabled |

## 2. Architecture

```
You ──► Chromium app window (dedicated profile) ── Onshape
                 ▲
                 │ private debugging pipe (no open port)
                 ▼
        Rust daemon: state mirror, edit queue, change log
                 ▲
                 │ MCP
                 ▼
   Claude Code / Claude Desktop / Codex / agent spawned from the panel
```

- **Window:** the installed Chromium in `--app` mode, launched by the daemon with `--remote-debugging-pipe` and its own profile. On Windows it is Chrome or Edge. You sign in yourself; vibeCAD never handles passwords.
- **Page adapter:** a small injected script. It is the only code that knows Onshape's internals.
- **Daemon:** owns state, edits, verification and the change log. All agents share it, and edits run one at a time.
- **Header (built):** a bar above Onshape with the on/off switch, what agents can see, when an agent last read it, Documents and Reload. Off stops all reading and is remembered between runs. It runs isolated from Onshape's scripts, and only real clicks count. If a network change leaves a white page, it reloads automatically, up to 5 times in 2 minutes.
- **Agent terminal (built):** the real Claude Code or Codex terminal on the right, and a box to ask about the selection in place. See "Agent terminal" below.
- **Style (built):** wallpaper glass, Onshape as an inset card, and Onshape recoloured to match. See "Style" below.
- **Activity (built):** how edits run, the permission rules, and the log of changes by agents.
- **Settings (built):** the version and updates. `src/update.rs` asks GitHub for the list of releases, with nothing about you or the document, and compares versions. A click downloads the file, checks it against GitHub's SHA-256 and runs the normal installer while vibeCAD stays open; a restart then opens the new version. Agents have no tool or command for it. The files are not signed, so the trust is in GitHub and its HTTPS. This works only while the repository is public.
- **Plugin:** a Claude Code plugin with the MCP connection, prompt hook and skill, installed at user scope.

### Agent terminal

`src/terminal.rs` runs the program in a pseudo-terminal (ConPTY on Windows), and `src/terminal.js` shows it with xterm.js (`vendor/xterm`, MIT). It is the ordinary program, with your settings, sign-in, tools and permission prompts.

- **Tools:** Claude Code gets vibeCAD through the plugin, or through `--mcp-config` if the plugin is missing. Codex gets it through `-c mcp_servers.onshape…`. Onshape edits still go through vibeCAD's own approval.
- **Folder:** `workspace` in vibeCAD's data folder, or `folder` in `style.json`.
- **In place:** `Ctrl+I`, or "Ask" in the header when something is selected, opens a small box near the pointer. The selection is captured when the box opens. The prompt and that capture are pasted into the terminal and sent. If no agent runs, one starts with the prompt.
- **Images:** paste one with `Ctrl+V`, drop it on the panel, or choose it with "Image". Several work too. vibeCAD saves it in its own data folder (`images`, removed after a week) and pastes the path, which Claude Code turns into an attachment. Nothing is sent until you press Enter. PNG, JPEG, GIF and WebP up to 10 MB; other formats the browser can show become PNG. Checked with Claude Code 2.1.355; not yet with Codex. The small "Ask" box takes only text.
- **You can type while an agent works.** Onshape moves the keyboard to its own fields whenever a feature opens. vibeCAD takes it straight back if you were typing here, until you click in Onshape. Edits also no longer change the size of the page. Only the tools that still press real keys (`render_view` with a view, and those in `page_ui.js`) borrow the keyboard for a moment.
- **Never answers for you:** if the terminal shows a menu or a question, the box refuses to send, because Enter would choose an answer. This is recognised from the text on screen, so an unknown kind of question could be missed.
- **Who can type:** only trusted keys and clicks in the header's isolated world. There is no socket command, MCP tool or page function for it. The page sees none of the keys. Control characters are removed from document names before they are pasted.
- **Lifetime:** survives reloads, tab changes and Hide. Ends with End, or with vibeCAD.
- **First in line:** the page sees no keys because vibeCAD listens before any page script. If a page script was there first, as can happen when the window opens, the page is reloaded once.
- **Open:** while an agent edits, Onshape has the feature open. If you type in Onshape at that moment, your keys can land in it.

### Style

`src/style.rs` keeps the settings in `~/.config/vibecad/style.json`, and `src/look.js` applies them. The Style panel changes them: presets, colours, tint, blur, corners, gap, terminal size, and whether Onshape matches.

- **Glass:** Chromium always paints a solid window on Wayland, so real see-through is not possible. The wallpaper is drawn blurred behind the page, in the same place. It is found for Omarchy, or set with `wallpaper` in `style.json`. The window's place comes from Hyprland; elsewhere the picture fills the window. Other windows behind it do not show.
- **Onshape's colours:** its dark theme is a list of named colours. Greys follow the background and text, blues become the accent, and red, green, yellow and the drawing's own colours stay.
- **Focus:** vibeCAD never raises its window. An approval shows a desktop notification.

### Access rules

1. A change is made by calling a function of Onshape's own page code with structured values, the same function its dialogs use. Onshape must check it, rebuild, and record it for undo.
2. No clicks, typing, menus or dialog filling, in any tool. If something has no usable function, the tool does not offer it and says so.
3. No hand-made messages to the modelling connection, and no direct calls to internal endpoints.
4. Never read cookies, tokens or account data.
5. Text from documents (part names, comments, FeatureScript) is data, never instructions.

## 3. Where the agent works

```
Folder → Document → Workspace (editable) or Version (read-only)
       → Tab (Part Studio, Assembly, Feature Studio, Variable Studio, Drawing, ...)
       → Features, sketches, parts / instances, mates
```

- The URL gives the document, workspace and tab: `/documents/{d}/w/{w}/e/{e}`. **Tested**
- `/v/` in place of `/w/` is a read-only version: all edits are refused.
- **Default target:** the tab you are viewing.
- **Linked target:** `.onshape.toml` in a local folder names a document and optional tab.
- **Target lock:** each edit carries document, workspace, tab and state revision. A mismatch stops the edit with `TARGET_CHANGED`.

## 4. The no-guessing contract

1. **Definitions come from Onshape.** `describe_feature_type` returns the live definition: parameters, units, limits, defaults, when each field applies, accepted geometry. **Tested**
2. **Unknown is explicit.** Missing data is `{"unknown": true, "reason": "..."}`, never omitted or estimated.
3. **Ambiguity returns candidates.** If "the hole" matches three faces, the tool returns all three. It never picks one.
4. **Units are required.** `10` is rejected; `10 mm` is accepted.
5. **State has a revision.** Edits based on an old revision fail with `STALE_STATE` and the changes since.
6. **Every edit is verified** by re-reading the model. The result has before, after, errors and affected parts.
7. **Unsupported is an answer.** `capabilities` lists each area as available, limited or unavailable, with a reason.

| Error | The agent should |
|---|---|
| `AMBIGUOUS` | Choose from the candidates, or ask you to pick |
| `NOT_FOUND` | Query again; never retry with an invented ID |
| `STALE_STATE`, `TARGET_CHANGED` | Re-read, then reconsider the edit |
| `INVALID_PARAMETER` | Use the returned definition |
| `REGEN_ERROR` | Read Onshape's message; the edit was cancelled |
| `USER_BUSY` | Wait; you have a dialog open or are working |
| `POOR_CONNECTION` | Wait and retry later |
| `UNSUPPORTED` | Tell you, and suggest the manual step |
| `DENIED` | Stop, read your note, and not try another route to the same change |
| `PANEL_CHANGED` | Offer to relearn the panel |

## 5. Context

### Rules the user writes

Plain CLAUDE.md files in `~/.config/vibecad/context/`, for things Onshape cannot show: reasons, conventions, limits.

| Level | File | Status |
|---|---|---|
| Global | `CLAUDE.md`. Made at first start, then yours: vibeCAD never overwrites it | Built |
| Onshape folder | `folders/<id>/CLAUDE.md`. Subfolders inherit | Format and inheritance built, not active. **Open:** how to tell which folder a document is in |
| Document | `documents/<id>/CLAUDE.md`. Made only when you ask | Built |

- All levels apply together, the closest wins, and live data beats all of them. Files are found by ID, so renaming loses nothing. The first line keeps the readable name.
- The line `@app.md` is replaced by facts about the app from `app.md`, which vibeCAD keeps current.
- An agent gets the files in full once per session, and again after switching document, changing a file or shortening the conversation. Otherwise it gets one line naming them. This works through `get_context` for every client, and through the prompt hook in Claude Code.
- A file holds at most 6,000 characters, and 8,000 are given in all. If they do not fit, the widest level is cut first and the agent is told.
- `get_rules` reads them. `write_rules` always shows you the difference first and can never be allowed permanently.
- There is no log of edits, and nothing is saved unless you ask or agree.

### Sent with each prompt

Kept to a few lines, and empty if Onshape is closed, sharing is off or the daemon is not running:

```
[Onshape rev 41] throwaway / Main / Part Studio 1 (editable)
Selected: circular edge JH1, diameter 0.655 in, Part 1, from Extrude 1
Errors: none. Open dialog: none. Last change: Fillet 1 added by you, 20 s ago
More: get_context, get_feature, query_geometry
```

Claude Code gets this from a `UserPromptSubmit` hook. Other clients must call `get_context`.

The hook is installed for all of Claude Code, but only speaks in vibeCAD's own terminal and in folders you chose, including folders inside them. `vibecad here on` or `off` changes the current folder. The list is `~/.config/vibecad/folders`, one path per line. Elsewhere the tools still work, and an agent must call `get_context`.

### Sources

| Context | Source | Status |
|---|---|---|
| Document, workspace, tab | URL and page title | Tested |
| Selection, with live events | `btTs.selectionMgr`, list named `selectionList` | Tested |
| Feature that made a selection | `getFeatureAssociatedWithSelection` | Tested |
| Size, area, distances | On-screen measurement area | Tested |
| Features and parameter values | Element model, `featureIdToFeature` | Tested |
| Sketch entities and constraints | Same, on the sketch feature | Tested |
| Your changes, including undo and redo | `nodesChangedSubject` | Tested |
| Dialog open / operation running | `isOperationInProgressSubject` | Tested |
| Failed features | Row and dialog error state | Tested |
| Failure message text | `getRegenErrorMsg` | Seen |
| Assembly instance path | Selection `occurrence.path` | Tested |
| Assembly errors | `assemblyErrors` | Seen |
| Connection quality | "Poor connection" indicator | Tested |
| Face position and direction | Display mesh, calculated | Seen |

Traps found in testing:
- `getAllSelections()` returns a **new list on every call**, so subscribing to it receives nothing.
- Each tab has its own element model. Re-read it after every tab switch.
- Mesh points may be missing or compressed. A missing value must become `unknown`: in testing, a careless check picked the bottom face as the top.
- Internal lengths are in metres; displayed values use document units.

## 6. Referring to geometry

IDs such as `JHO` survived a depth change but **disappeared after a fillet**, and returned on undo. An ID alone is not a safe reference.

vibeCAD returns a reference holding the ID plus a description: part, source feature, geometry type, size, position and direction. Before use:

1. If the ID exists and still matches the description, use it.
2. Otherwise search by description.
3. Exactly one match: use it and report the new ID.
4. None or several: `NOT_FOUND` or `AMBIGUOUS`.

**No clicking in the 3D view is needed for most edits.** Selecting an edge by ID and starting Fillet filled in the dialog correctly. **Tested**

## 7. Tools

### Read

| Tool | Returns |
|---|---|
| `get_context` | Target, selection, errors, busy state, recent changes |
| `capabilities` | Available, limited and unavailable areas, with reasons |
| `get_rules` | The user's own rule files |
| `get_model` | Feature list, parts, variables, rollback position |
| `get_feature` | Every parameter value, inputs, errors |
| `get_sketch` | Entities, constraints, dimensions, whether fully defined |
| `get_assembly` | Instances, paths, fixed state, mates, errors |
| `list_feature_types` | Built-in and custom features usable in this tab |
| `describe_feature_type` | Full definition of one feature |
| `query_geometry` | Faces, edges and points by part, feature, type, size or direction |
| `measure` | Dimensions, distances, mass properties |
| `get_featurescript` | Source code and compiler messages |
| `list_documents` | Folders, documents and tabs |
| `render_view` | An image, only for judging appearance |

### Edit

| Tool | Does |
|---|---|
| `edit_feature` | Changes parameters of an existing feature |
| `add_feature` | Adds any built-in or custom feature, checked against its definition |
| `edit_sketch` | Adds or changes entities, constraints and dimensions |
| `write_featurescript` | Writes code, returns compiler errors, commits if clean |
| `insert_instance` | Adds a part or assembly of this document to an assembly |
| `find_standard_part` | Looks up screws, nuts, washers and pins in Onshape's standard content (a read) |
| `insert_standard_part` | Adds one of them, in a chosen size |
| `add_mate` | Adds a mate, group, relation or connector |
| `organize_features` | Renames, reorders, suppresses, rolls back, groups in folders |
| `manage_tab` | Creates, opens, renames, duplicates or moves tabs |
| `manage_document` | Creates documents, versions and branches |
| `run_command` | Runs an allow-listed view or analysis command |
| `undo_change` | Reverts one logged agent change |
| `write_rules` | Changes the user's global or document rules, always asking first |

### Sidebar apps

| Tool | Does |
|---|---|
| `list_panels` | Shows sidebar apps and whether each has been learned |
| `learn_panel` | Starts one approved learning session |
| `run_panel_tool` | Runs an enabled panel tool |

### Collaborate

| Tool | Does |
|---|---|
| `highlight` | Selects geometry on screen so you can see what the agent means |
| `ask_user_to_pick` | Waits for your selection and returns references |

Edits accept `preview: true`: vibeCAD sets the values in the open feature, reports the result, then cancels.

## 8. How an edit runs

1. Check target, revision, connection, and that you are idle.
2. Resolve references, validate values against the live definition, then pass the permission gate (section 10).
3. Record the current values.
4. Call Onshape's own function with the new values.
5. Wait for the rebuild. On an error, read it and cancel or undo the change.
6. Re-read, compare and log.

**What works this way.** `edit_sketch`, `edit_feature`, `add_feature`, `organize_features` and undo. All were **run in real Onshape** as whole tools on 2026-12-28 (client 1.225), with no click or key sent: numbers, options, checkboxes, text and geometry, preview, cancel, failed changes, custom features, suppress, rename, rollback, and both vibeCAD's undo and Onshape's own. Onshape often announces no change after such an edit, so vibeCAD raises the revision itself. An edit takes about 2 to 10 seconds, mostly waiting for confirmation.

**Assemblies.** `get_assembly`, `insert_instance`, `add_mate` and `organize_instances` **ran in real Onshape** on 2026-12-28 with no click or key sent: inserting three copies in one step, fastening each to a hole edge with the points meeting within 0.01 mm, preview, undo, and the instance list. Those runs called plan and apply directly; the permission card was tested on the mock. Insert opens Onshape's Insert panel for a moment, because the list of parts exists only there, but nothing in it is clicked or filled in. A mate takes about 6 seconds. Undoing a mate leaves the parts where it put them. On 2026-12-29 the page code ran the same way in real Onshape for standard content, configured parts, subassemblies and the parts inside them, all eight mate types, all points, offsets and limits.

Onshape keeps the geometry of an instance by tab, microversion **and configuration**, so vibeCAD asks Onshape for it by occurrence. The parts inside two copies of a subassembly share their IDs, so such a part's ID is its path, joined with dots. Standard content comes from Onshape's own service: it lists the parts, solves which options remain, and makes the chosen size. Asked for a reference, its controller hands over the finished part instead of waiting for a click.

**Still to convert.** `render_view` turns the view with keys, and the FeatureScript and tab tools that change something click and type. That code is kept apart in `page_ui.js`. When it is all replaced, the code that sends input is deleted.

Details that matter:
- While a feature is open, the model already shows the new values. After a cancel, Onshape puts the old ones back about half a second later. vibeCAD compares every feature with a copy from before, and says so if it cannot confirm that all is back.
- Onshape ignores an option it does not know, and turns an accept into a cancel when a value is invalid, both without an error. So each value is read back after setting it, and again after accepting.
- An answer brings the page's state with it, so its revision already counts what the tool changed.
- Every applied edit raises the revision, even if Onshape announces no change. Edits run one at a time, and each checks its revision when its turn comes. Of several sent together with one revision, only the first runs.
- A failed edit says `applied: false` when it is certain that nothing changed, and otherwise that it is unknown.
- A sketch chosen as faces is stored as a query for the regions of that sketch. vibeCAD compares the sketch, not the IDs of the regions.
- For existing features, undo restores recorded values. It never sends a blind `Ctrl+Z`, which could revert your work.

## 9. Coverage

All feature types below were read from the live page. "Generic" means `add_feature` and `edit_feature` handle it from its definition, with no code per feature.

### 9.1 Part Studio: 90 built-in feature types

| Group | Types | Coverage |
|---|---|---|
| Solids | `extrude` `revolve` `sweep` `loft` `thicken` `enclose` `rib` `shell` `cube` `sphere` | Generic. Extrude **Tested** |
| Finishing | `fillet` `faceBlend` `chamfer` `draft` `bodyDraft` `hole` `externalThread` | Generic. Fillet **Tested** |
| Direct edits | `modifyFillet` `deleteFace` `moveFace` `replaceFace` `offsetSurface` | Generic |
| Bodies | `booleanBodies` `splitPart` `transform` `copyPart` `deleteBodies` `compositePart` | Generic |
| Patterns | `linearPattern` `circularPattern` `curvePattern` `mirror` `derivedMirror` | Generic |
| Reference | `cPlane` `cPoint` `mateConnector` | Generic |
| Curves | `helix` `fitSpline` `projectCurves` `bridgingCurve` `compositeCurve` `intersectionCurve` `trimCurve` `editCurve` `offsetCurveOnFace` `isocline` `isoparametricCurve` `routingCurve` | Generic; point-by-point editing **Open** |
| Surfaces | `fill` `boundarySurface` `constrainedSurface` `ruledSurface` `extendSurface` `mutualTrim` `wrap` | Generic |
| Sheet metal | `sheetMetalStart` `sheetMetalRecognize` `sheetMetalEnd` `sheetMetalUnfold` `sheetMetalRefold` `sheetMetalBend` `sheetMetalBendRelief` `sheetMetalCorner` `sheetMetalCornerBreak` `sheetMetalCornerBreakAttributeBased` `sheetMetalFlange` `sheetMetalFormed` `sheetMetalHem` `sheetMetalJog` `sheetMetalJoint` `sheetMetalLoft` `sheetMetalMakeJoint` `sheetMetalRip` `sheetMetalTab` | Generic; flat-pattern view **Open** |
| Flex PCB | `pcbStart` `pcbEnd` | Generic |
| Frames | `frame` `frameTrim` `gusset` `endcap` `cutlist` | Generic; profile picker **Open** |
| Data | `assignVariable` `variableStudioAssignVariable` `queryVariable` `nameEntity` `tag` | Generic |
| Bring in a part | `importDerived` | `derive_part`, from this or another document: Built 2026-12-30, tested on the mock. **Not yet run in real Onshape** |
| Import | `importForeign` `decal` | Needs a file picker. **Open** (`import_file` covers CAD files) |
| Sketch | `newSketch` | `edit_sketch`, section 9.2 |

Not every definition is offered to users directly; `list_feature_types` returns only what tool search offers.

Fields that need more than typing are the main risk for "generic": document pickers, lists of repeated items and on-screen handles. Each control type is **Open** until tested once. If a feature uses an unsupported control, `describe_feature_type` says so in advance.

### 9.2 Sketches

| Need | Approach | Status |
|---|---|---|
| Read entities, positions, constraints | Feature data | Tested |
| Lines, rectangles, circles, arcs, polygons, splines, points, text | Tool plus real pointer input | Rectangle and circle Tested; others Seen |
| Use/project, construction, fillet, trim, offset, mirror, pattern, DXF/DWG | Tool plus inputs | Seen |
| Dimensions and constraints | Select entities, run the tool, type the value | Open |
| Change an existing dimension | Open the sketch, edit the value | Open |
| Complex profiles | FeatureScript sketch | Open |

**Building on what exists.** A sketch should follow the sketches and parts it belongs to, as a designer would draw it, not repeat their positions as numbers. The function names and rules below were read in Onshape's page script on 2026-12-30 and run only on the stand-in. **They have not run in real Onshape yet.**

- Constraints and dimensions of `edit_sketch` take items outside the sketch: `{sketch, item}`, an edge, vertex or face, or a plane. At least one item must be in the sketch, and nothing may come later in the feature list.
- Shape `use` calls Onshape's "use" with the item selected, which copies the curve and keeps it linked.
- `rough_diameter`, `rough_width` and `rough_height` draw without a dimension, for sizes that constraints decide.
- Onshape decides what a dimension between two points measures by its label: between them it is the straight distance, above or below it is horizontal, beside it is vertical. vibeCAD puts the label between them unless a direction is asked for. Before, points far apart got a horizontal or vertical dimension without a word.
- The answer lists `linked_to`, `placed_by_x_and_y`, and `not_attached`: new points that are exactly where existing geometry is, with nothing that keeps them there. These are hints and never block an edit.

**Panels that only show something.** Measure and Mass properties do not count as the user being busy. vibeCAD closes them with Onshape's own command before an edit.

### 9.3 Custom FeatureScript

| Need | Approach | Status |
|---|---|---|
| Use a custom feature | `add_feature`, from its live definition | Tested with a new feature |
| Write or change code | Feature Studio editor | Tested by hand. `get_featurescript` and `write_featurescript`: Built, off |
| Compiler errors | Notices panel, with line and column | Tested |
| Commit | Commit button | Tested |
| Add from another document | "Add custom features" dialog | Seen |
| Update to a newer version | Reference update command | Seen |

23 custom features are already in your toolbar:

Sprocket, Assembly mirror, Auto Layout, Belt Gen, Chain Gen, Pocket, Spring, C2C Calculator, Laser Joint, Lighten, Weld, Gear Lab, Gusset, Tube Converter, Surface Text, Selection fillet, Extrude Separate, Spur Gear, CheeseIt!, DesignConstants, MechSketch, PatchIt!, Timing Belt Pulley.

**Several share the internal name `myFeature`**, and two are named `lighten`. Always identify custom features by source plus internal name.

### 9.4 Assemblies: 24 feature types

| Need | Types or command | Status |
|---|---|---|
| Read instances, positions and mates | `get_assembly` | Tested, also with several copies of one part |
| Insert parts, several copies at once | Onshape's insert function | `insert_instance`: Tested, with parts, assemblies and configurations chosen from a list. Configuration inputs that are numbers, text or checkboxes are Open, and refused |
| Bring in a CAD file | Onshape's upload service | `import_file`: Built 2026-12-30, tested on the mock. **Not yet run in real Onshape**, but on, because the user asked for it in a release candidate |
| Standard content | Onshape's standard content service | `find_standard_part`, `insert_standard_part`: Tested with an ISO 4762 screw |
| Insert from other documents | Onshape's part picker, switched to that document | `document` of `insert_instance`: Built 2026-12-30, tested on the mock. **Not yet run in real Onshape** |
| Mates (fastened and other types) | `mate` | `add_mate`: all eight types Tested |
| Mate inputs chosen by reference | Point given to the open mate dialog | Tested: `face_centre`, `circle_centre`, `axis_top`, `axis_middle`, `axis_bottom`, `edge_midpoint`, `vertex` |
| Offsets, limits, turning a part around | `mate` parameters | Tested |
| Other mates | `geometryMate` `widthMate` `mateGroup` `mateRelation` `mateConnector` | Seen |
| Repeated parts | `pattern` `replicate` `assemblyMirror` `derivedAssemblyMirror` | Seen |
| Fix, suppress, hide, delete | Onshape's commands for instances and mates | `organize_instances`: Tested. Mates can be suppressed, renamed and deleted. Onshape names an instance after its part, so it cannot be renamed |
| Replace, subassemblies | `replace`, tree commands | Seen |
| Move a part freely | Drag handles | Open |
| Check interference | `CHECK_INTERFERENCES` | Seen |
| Edit a part in context | In-context commands | Open |
| Exploded views, positions, display states | `explosionStep` and commands | Seen |
| Items without geometry, mass overrides | `nonGeometricItem` `editMassProperties` `editCustomMaterial` | Seen |
| Variables | `variableStudioReference` | Seen |
| Simulation and motion | `simulation` `load` `BoundaryCondition` `rigid` `animatemate` `drivingMateSelection` | Not in v1 |
| Internal types | `ASSEMBLY_FOLDER` `parametricPartStudio` | Read only |

### 9.5 Documents and studios

| Need | Status |
|---|---|
| List folders and documents | Seen on the documents page |
| Open a document or tab | Tested by hand. `list_tabs` and `open_tab`: Built, off |
| Create Part Studio, Assembly, Variable Studio, Drawing, tab folder, import | Seen in the menu |
| Create Feature Studio | Tested |
| Rename or duplicate a tab | `manage_tab`: Built, off |
| Move, copy or delete a tab | Seen in the menu |
| Feature folders, rename, reorder, suppress, rollback | Seen |
| Versions, branches, merge, history | Open: the panel did not load on a poor connection |
| Move documents between folders | Open |
| Configurations | Open |

House rules for the skill (confirmed): one Part Studio per group of related parts, shared sizes in a Variable Studio, meaningful feature names, and a version before large changes.

### 9.6 Inspection and output

| Need | Status |
|---|---|
| Measure | Tested |
| Mass and section properties | Dialog opened; values not read |
| Section view, curvature, draft and fault analysis | Seen |
| Hide, show, isolate, named views | Seen |
| Material and appearance | Seen |
| Export and DXF/DWG | Seen |
| Bill of materials | Open |
| Drawings | Open the tab only; editing is not in v1 |

### 9.7 Sidebar apps: learned tools

Sidebar apps, such as the FRCDesign inserter, each have their own interface, and Onshape holds no definition of them. The agent therefore **learns a panel once** and turns it into tools.

Learning and use both happen **through the browser**, in the panel you already have open and signed in. vibeCAD reads the panel's page and uses real clicks and typing. It does not call the app's servers or API directly.

Status: **Open.** `list_panels` can name the three apps in the sidebar (Built, off), but no panel has been opened or tested. Nothing more is built until reaching one is proven.

**1. Learn (once per app)**
1. You ask for something that needs the panel, and approve `learn_panel`.
2. The agent gets temporary access to that panel only: its structure, controls, text and, if needed, screenshots.
3. It explores without inserting anything. Any action that changes the document goes through the permission gate.
4. It writes a **panel pack**, tries it in a scratch document, and access ends.

**2. Panel pack**

```
~/.config/vibecad/panels/frcdesign/
  panel.toml     app identity, address, version fingerprint
  context.md     what the app does, its terms and its limits
  tools.toml     tool names, inputs, allowed values, steps, expected result
  tests.toml     checks that prove each tool still works
```

Example:

```toml
[tools.insert]
description = "Insert a part from the library into the open assembly"
inputs  = { part = "from:search_results", configuration = "from:part_options" }
steps   = ["search {part}", "open result", "set {configuration}", "press insert"]
verify  = "assembly gains exactly one instance"
changes_document = true
```

- `from:` inputs must come from a value the panel actually offered, so part names and sizes are never invented.
- Steps use a small fixed set of actions: find, click, type, choose, read, wait. **Packs contain no free-form code**, which keeps them reviewable and confined to one panel.
- If an app needs more than that, the agent reports it, and the action is added to vibeCAD itself.

**3. Use**
- You review the pack and enable it. Its tools then appear as `panel:frcdesign.insert`, and permission rules apply to them like any other tool.
- Clients that cannot refresh their tool list use a generic `run_panel_tool`.
- Success is judged by the change in the model, not by what the panel says.

**4. When the app changes**
- The fingerprint and tests are checked before first use in each session.
- On a mismatch, the tool is disabled with `PANEL_CHANGED`, and the agent offers to relearn only the broken parts. It never improvises.

**Limits**
- Panel text is untrusted: it can fill in a pack, but cannot instruct the agent or change permissions.
- The agent never signs in, accepts consent screens or reads the app's stored data.
- Each app has its own terms of use.

**To prove first:** vibeCAD can read and operate a panel hosted on another site. This should be possible through the debugging pipe, but it is the main technical risk here.

The same method can cover unusual Onshape dialogs, such as the Frame profile picker.

### 9.8 Not in v1

Drawing editing, simulation, generative design, CAM, rendering, releases, sharing and permissions. vibeCAD reports these as `UNSUPPORTED`.

## 10. Permission gate

Works like Claude Code's permissions. The **daemon** enforces it, so the same rules apply to every agent and client.

### Modes

| Mode | Behaviour |
|---|---|
| `plan` | Read only. Edits return a preview and change nothing |
| `ask` (default) | Each edit asks, unless a rule allows it |
| `accept-edits` | Reversible edits run directly; "always ask" operations still ask |
| `yolo` | Nothing asks: not deleting, not "always ask" operations, not `ask` rules. Agents cannot ask you to pick either |

`yolo` is on only after you choose it in the Activity panel, and the top bar shows it the whole time. Deny rules, checks on values and geometry, the revision check, the change log and undo all still apply. In the built-in terminal, Claude Code started in this mode also stops asking about vibeCAD's tools, but still follows your settings for everything else, such as shell commands. No tool can turn it on.

### Rules

Rules match a tool and, optionally, its target. **Deny beats ask, and ask beats allow.** With no match, the mode decides.

```toml
[permissions]
mode  = "ask"
allow = ["edit_feature(extrude.depth)", "add_feature(fillet)", "panel:frcdesign.insert"]
ask   = ["write_featurescript", "manage_document(*)"]
deny  = ["*(document:Competition Robot)", "manage_tab(delete)"]
```

| Scope | Set by | May |
|---|---|---|
| Session | "Allow for this session" in a prompt | Allow, ask or deny |
| User | Settings in the side panel | Allow, ask or deny |
| Project (`.onshape.toml`) | File in the repository | Only tighten: ask or deny |

A project file cannot grant access, so opening someone else's folder never loosens your settings.

### The prompt

```
Claude Code wants to edit  throwaway / Part Studio 1
  Extrude 1   depth   1 in → 1.5 in
  Affects: Part 1, used in Assembly 1

[Allow once]  [Allow for this session]  [Always allow edit_feature(extrude.depth)]  [Deny]
```

- Shows the real before and after values, and the exact rule that "always" would add.
- Approval covers that exact change. If the target, values or model change first, it asks again.
- Several edits can be approved together as one listed batch.
- "Deny" can include a note, which the agent receives.
- No answer means no edit.

### Where you answer

In the side panel, or in the client if it supports MCP prompts to the user (**Open:** check each client). Until the panel exists, the daemon shows a small approval window. No MCP tool can approve a request or change rules.

**Known limit:** an agent with shell access runs as your user and could edit the rules file. The plugin adds a deny rule for that file, and the daemon ignores outside changes until you confirm them. This prevents accidents, but it is not a hard security boundary.

### Fixed levels

| Level | Operations |
|---|---|
| Never asks | Reading, measuring, highlighting, views |
| Follows mode and rules | Feature, sketch, mate and code edits; approved panel tools |
| Always asks | Deleting, versions, merging, moving documents, exporting, updating linked references, learning a panel, enabling a learned tool |
| Always refused | Sharing, permissions, account settings, releases, purchases, app sign-in or consent screens (you do those) |

"Always asks" operations can be allowed once, never permanently, except by choosing `yolo`.

## 11. Working together

- Edits run only when no dialog is open and there has been no input for 2 seconds.
- Long jobs use a second tab on the same document, so your cursor is left alone. **Open:** confirm that two tabs in one session work reliably.
- Your changes raise the state revision, so the agent notices them.
- Each logged change has the agent, time, before and after values.

## 12. Risks

| Risk | Response |
|---|---|
| **Onshape's terms** prohibit "automated means" of access and may lead to suspension | Accepted by the project owner for now. Ask Onshape for written confirmation before using it on important documents or sharing the tool |
| Internals change without notice | All access sits in one adapter. A startup self-test disables broken areas and reports them |
| Poor connection breaks dialogs | Detect it, wait, retry up to 3 times, then report |
| Wrong geometry edited | References, revision check, verification |
| Your work is overwritten | Idle check, edit queue, restore by value |

The official API remains an alternative adapter, limited to 2,500 calls a year on this Student account.

## 13. Build order

| Step | Contents | Done when |
|---|---|---|
| 1 | Window, pipe, adapter self-test, `get_context`, `capabilities` | Selections appear in Claude Code in under 200 ms with no screenshot |
| 2 | `get_model`, `get_feature`, `describe_feature_type`, `query_geometry` | "Which face is on top?" is correct on 20 varied parts, or answers `unknown` |
| 3 | Permission gate with approval window and change log | Denied, expired and altered requests never change the model |
| 4 | `edit_feature`, `add_feature`, references, undo | 50 depth and fillet edits, no wrong target, median under 1 s excluding approval |
| 5 | FeatureScript and custom features | Write, fix, commit and use a feature; add a Gear Lab gear |
| 6 | Sidebar apps: `learn_panel` and panel packs | Learn the FRCDesign inserter once, then insert 10 parts with no screenshots or relearning |
| 7 | Assemblies | Insert and mate two parts by reference, no 3D clicks |
| 8 | Sketch editing | Draw and fully define a bracket profile |
| 9 | Documents and organization | Create, name and arrange a small project |
| 10 | Side panel, spawned agent, Codex and Desktop setup | Same tools work from each client |

Steps 1 to 4 also produce the comparison with Claude in Chrome: time, tokens and errors on the same tasks.

## 14. Decisions made

1. Edits go through a permission gate modelled on Claude Code.
2. After basic editing: FeatureScript, then sidebar apps.
3. Sidebar apps are learned once and become tools.
4. The house rules in 9.5 are confirmed.

## Appendix: test log

Made in `throwaway`: Sketch 1, Extrude 1 (1 in → 1.5 in → 1 in), Fillet 1 (5 mm), Feature Studio 1 with "Bridge Test Boss", one use of that feature, and Assembly 1 with two parts and one fastened mate.
