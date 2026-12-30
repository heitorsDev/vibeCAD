  // ---- bringing a file into the document (part of page.js, which shares its helpers) ----
  // Onshape's own upload service does the work: it uploads the file and turns it into tabs. Its options are the ones
  // Onshape's import dialog starts with. Read in the page script of client 1.225.
  let picked = null;
  /// vibeCAD puts the approved file in here. The page never learns its folder: vibeCAD adds that to the question itself.
  const fileInput = () => { picked = document.createElement("input"); picked.type = "file"; return picked; };
  const uploader = () => attempt(() => btTs.injector.UploadService) ?? stop("UNAVAILABLE", "Onshape's import has not loaded yet");
  const elements = () => attempt(() => btTs.injector.ElementService.getCurrentElementCollection().map((e) => e)) ?? stop("UNAVAILABLE", "The tabs of this document have not loaded yet");
  const documentIds = () => location.pathname.match(/^\/documents\/([^/]+)\/w\/([^/]+)/).slice(1);
  const extension = (name) => name.split(".").at(-1).toLowerCase();

  plans.import_file = ({ file, flatten = false }) => {
    checkFree();
    if (typeof flatten !== "boolean") stop("INVALID_PARAMETER", "flatten must be true or false");
    const formats = uploader().importFormats ?? stop("UNAVAILABLE", "Onshape has not loaded its list of file formats yet. Try again in a few seconds.");
    if (!(extension(file.name) in formats)) stop("UNSUPPORTED", `Onshape cannot turn .${extension(file.name)} files into parts here`);
    const size = file.size < 1e6 ? `${Math.max(1, Math.round(file.size / 1e3))} kB` : `${(file.size / 1e6).toFixed(1)} MB`;
    return { ...where(), subjects: ["import"], always_ask: true, changes: [{ what: "Upload a file from this computer to Onshape", from: "", to: `${file.name} (${size})${flatten ? ", as one Part Studio" : ""}` }] };
  };
  edits.import_file = async (a) => {
    plans.import_file(a);
    if (a.preview) stop("UNSUPPORTED", "Importing has no preview");
    const service = uploader(), file = picked?.files?.[0], want = a.file;
    picked = null;
    if (!file || file.name !== want.name || file.size !== want.size || Math.abs(file.lastModified - want.modified) > 1) stop("STALE_STATE", "The file changed after it was approved. Nothing was uploaded.");
    if (typeof service.uploadFilesWithImportOptions !== "function") stop("BRIDGE_ERROR", "Onshape's import has changed");
    const [documentId, workspaceId] = documentIds();
    const id = (e) => e.attributes.elementId, had = new Set(elements().map(id));
    const failed = () => Object.keys(service.failedUploadsById ?? {}), begun = () => Object.keys(service.uploadsById ?? {}), old = new Set([...failed(), ...begun()]);
    touch();
    service.uploadFilesWithImportOptions([file], { documentId, workspaceId, documentName: place().document, insideDocument: true, uploadType: 1, // a tab of this document
      processingOptions: { flattenAssemblies: a.flatten === true, splitAssemblies: false, splitAssembliesIntoElements: false, yAxisIsUp: attempt(() => service.TranslationOptionsService.shouldSetYAxisUp(file)) === true, specifyUnits: false, unit: "",
        allowFaultyParts: true, createComposite: false, joinAdjacentSurfaces: false, onePartPerDoc: false, importWithinDocument: true, importAppearances: true, specifyMaterialData: false, importMaterialDensity: false } });
    const kind = (e) => (attempt(() => e.isPartStudio()) === true ? "Part Studio" : attempt(() => e.isAssembly()) === true ? "Assembly" : "file");
    const fresh = () => elements().filter((e) => !had.has(id(e))).map((e) => ({ id: id(e), name: e.attributes.name, type: kind(e) }));
    let started = false, last = "", since = Date.now();
    const done = await until(() => {
      started ||= begun().some((k) => !old.has(k)) || fresh().length > 0;
      if (failed().some((k) => !old.has(k))) return "failed";
      const now = JSON.stringify(fresh());
      if (now !== last) { last = now; since = Date.now(); }
      // An assembly file becomes several tabs, one after another.
      return fresh().some((t) => t.type !== "file") && Date.now() - since > 2500 ? "ready" : null;
    }, 45000, 250);
    if (done === "failed") stop("REGEN_ERROR", `Onshape could not upload ${file.name}. The user can see why in Onshape's notifications.`);
    if (!done && !started) stop("BRIDGE_ERROR", `Onshape did not start uploading ${file.name}`);
    return { applied: true, file: file.name, tabs: fresh(), undo_note: "The user can delete the new tabs in Onshape.",
      ...(done ? { next: "In an assembly use insert_instance, in a Part Studio derive_part, with the name or ID of the new tab as tab." }
        : { still_working: "Onshape has not finished turning the file into parts. Large files take minutes. Do not import it again. insert_instance and derive_part find the parts once they are there. If they never come, Onshape's notifications say why." }) };
  };
