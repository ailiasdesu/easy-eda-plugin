// These functions run inside the EDA command space, never in the Node MCP process.
// Pass parameters as JSON data, not interpolated JavaScript identifiers.
export function editorScript(fn, data) {
  return 'return await (' + fn.toString() + ')(eda, JSON.parse(' + JSON.stringify(JSON.stringify(data)) + '));';
}

export async function inspectEditor(eda, { module, search, details }) {
  const query = search?.toLowerCase();
  const modules = {};
  let methodCount = 0;
  for (const key of Object.getOwnPropertyNames(eda).sort()) {
    if (!/^[a-z]+_/.test(key) || (module && key !== module)) continue;
    const names = new Set();
    for (let p = eda[key]; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      for (const name of Object.getOwnPropertyNames(p)) {
        if (name === 'constructor' || name.startsWith('_')) continue;
        if (typeof Object.getOwnPropertyDescriptor(p, name)?.value !== 'function') continue;
        if (!query || (key + '.' + name).toLowerCase().includes(query)) names.add(name);
      }
    }
    if (!query || names.size) modules[key] = (module || query || details) ? [...names].sort() : names.size;
    methodCount += names.size;
  }
  if (module && !Object.hasOwn(modules, module) && !Object.hasOwn(eda, module)) throw new Error('Module unavailable: ' + module);
  return { moduleCount: Object.keys(modules).length, methodCount, modules };
}

export async function context(eda, { budget }) {
  const version = await eda.sys_Environment.getEditorCurrentVersion();
  const warnings = [];
  // Headless 4.1.140 can stall either focus queries or tree queries independently.
  // Bound each read and cross-check the document UUID before joining results.
  async function read(query) {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(query),
        new Promise(resolve => { timer = setTimeout(resolve, budget); }),
      ]);
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  }
  const [current, focused, root, page, pcb, panel] = await Promise.all([
    read(() => eda.dmt_Project.getCurrentProjectInfo()),
    read(() => eda.dmt_SelectControl.getCurrentDocumentInfo()),
    read(() => eda.dmt_EditorControl?.getSplitScreenTree?.()),
    read(() => eda.dmt_Schematic?.getCurrentSchematicPageInfo?.()),
    read(() => eda.dmt_Pcb?.getCurrentPcbInfo?.()),
    read(() => eda.dmt_Panel?.getCurrentPanelInfo?.()),
  ]);
  const flatten = n => [...(n?.tabs || []), ...(n?.children || []).flatMap(flatten)];
  const tabs = flatten(root).filter(t => t.group !== 'start_blank');
  const candidates = [page, pcb, panel].filter(v => v?.uuid);
  const candidate = focused?.uuid ? candidates.find(v => v.uuid === focused.uuid)
    : candidates.length === 1 ? candidates[0] : undefined;
  const match = tabs.find(t => candidate && t.tabId?.split('@')[0] === candidate.uuid);
  const brief = v => v && ({ uuid: v.uuid, name: v.name, itemType: v.itemType });
  let document = focused?.uuid ? { ...brief(candidate), ...focused } : match ? {
    ...brief(candidate), parentProjectUuid: candidate.parentProjectUuid, documentType: match.documentType, tabId: match.tabId,
  } : null;
  let project = current;
  const unresolved = !document && (!root || tabs.length);
  if (unresolved || !project && (document || !root)) {
    const [header, boards, panels, board] = await Promise.all([
      unresolved && read(async () => {
        // Extract only the current document header. Never transmit design source.
        const source = await eda.sys_FileManager?.getDocumentSource?.();
        const line = source?.slice(0, 4096).split('\n', 1)[0];
        const [tag, data] = line?.split('||') || [];
        if (tag && JSON.parse(tag).type === 'DOCHEAD') return JSON.parse(data.replace(/\|\s*$/, ''));
      }),
      read(() => eda.dmt_Board.getAllBoardsInfo()),
      read(() => eda.dmt_Panel.getAllPanelsInfo()),
      read(() => eda.dmt_Board.getCurrentBoardInfo()),
    ]);
    const items = [...(boards || []), ...(panels || [])];
    if (header?.uuid) {
      const owner = items.find(b => b.uuid === header.uuid || b.pcb?.uuid === header.uuid ||
        b.schematic?.page?.some(p => p.uuid === header.uuid));
      const type = { SCH_PAGE: 1, PCB: 3, PANEL: 26 }[header.docType];
      const item = type === 1 ? owner?.schematic?.page?.find(p => p.uuid === header.uuid)
        : type === 3 ? owner?.pcb : type === 26 ? owner : null;
      document = { ...brief(item), uuid: header.uuid, documentType: type, sourceType: header.docType,
        parentProjectUuid: owner?.parentProjectUuid };
    }
    const parents = new Set(items.map(b => b.parentProjectUuid).filter(Boolean));
    const parent = document?.parentProjectUuid || board?.parentProjectUuid ||
      (parents.size === 1 ? [...parents][0] : undefined);
    if (!project && parent) {
      const info = await read(() => eda.dmt_Project.getProjectInfo(parent));
      project = { uuid: parent, friendlyName: info?.friendlyName, data: items.filter(b => b.parentProjectUuid === parent) };
    }
  }
  const parent = document?.parentProjectUuid;
  if (!document && unresolved) warnings.push('document: no response');
  if (!project && (parent || current === undefined && tabs.length)) warnings.push('project: no response');
  if (parent && project?.uuid && parent !== project.uuid) throw new Error('Project changed during context query');
  const entries = Array.isArray(project?.data) ? project.data : [];
  const boards = entries.filter(b => b.schematic || b.pcb || b.itemType === 'Board').map(b => ({
    ...brief(b), pcb: brief(b.pcb),
    schematic: b.schematic && { ...brief(b.schematic), page: b.schematic.page?.map(brief) },
  }));
  const panels = entries.filter(b => b.itemType === 'Panel').map(brief);
  return {
    version, document, warnings,
    project: project ? { uuid: project.uuid, name: project.name, friendlyName: project.friendlyName, boards, panels } : null,
  };
}

export async function openDocument(eda, { uuid, budget }) {
  const editor = eda.dmt_EditorControl;
  const deadline = Date.now() + budget;
  if (typeof eda.dmt_Project?.getReadyState === 'function') {
    const state = await eda.dmt_Project.getReadyState();
    if (state !== 'ready' && !await eda.dmt_Project.waitForReady(undefined, Math.max(1, budget - 1000)))
      throw new Error('Project not ready: ' + state + '. Check easyeda_session context before opening the document.');
  }
  const tabId = await editor.openDocument(uuid);
  if (!tabId) throw new Error('openDocument failed for ' + uuid);
  if (typeof editor.activateDocument === 'function' && !await editor.activateDocument(tabId))
    throw new Error('activateDocument failed for ' + tabId);
  if (typeof editor.waitForDocumentReady !== 'function') return { tabId, uuid, ready: null };
  if (!await editor.waitForDocumentReady(tabId, Math.max(1, deadline - Date.now()))) throw new Error('Document not ready: ' + tabId);
  return { tabId, uuid, ready: true };
}

export async function callMethods(eda, { calls, outputPath }) {
  // Resolve the whole batch before any side effects. Do not re-run completed items on failure.
  const targets = calls.map(({ module, method }) => {
    const target = Object.hasOwn(eda, module) && eda[module];
    let fn;
    for (let p = target; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      const descriptor = Object.getOwnPropertyDescriptor(p, method);
      if (descriptor) { fn = descriptor.value; break; }
    }
    if (typeof fn !== 'function' || method === 'constructor') throw new Error('Method unavailable: ' + module + '.' + method);
    return fn.bind(target);
  });
  const results = [];
  for (let i = 0; i < calls.length; i++) {
    const { module, method, args = [], expectTrue } = calls[i];
    try {
      const value = await targets[i](...args);
      if (expectTrue && value !== true) throw new Error('Expected true, received ' + String(value));
      if (outputPath) {
        if (typeof Blob === 'undefined' || !(value instanceof Blob) || value.size === 0) throw new Error('Expected a non-empty File/Blob');
        if ((value.type === 'application/zip' || /\.zip$/i.test(value.name || '')) && /\.(svg|png|pdf|csv|txt|step|stp)$/i.test(outputPath))
          throw new Error('Editor returned a ZIP archive. Choose a .zip output path.');
        if (await eda.sys_FileSystem.existsPathInFileSystem(outputPath)) throw new Error('Output already exists');
        if (!await eda.sys_FileSystem.saveFileToFileSystem(outputPath, value)) throw new Error('saveFileToFileSystem returned false');
        return { path: outputPath, bytes: value.size, type: value.type, name: value.name };
      }
      if (typeof Blob !== 'undefined' && value instanceof Blob) {
        results.push({ file: true, bytes: value.size, type: value.type, name: value.name, saved: false });
      } else {
        results.push(value === undefined ? { returnedUndefined: true } : value);
      }
    } catch (e) {
      return {
        failedAt: i, module, method, results,
        message: e?.message || e?.msg || (typeof e === 'string' ? e : JSON.stringify(e)),
      };
    }
  }
  return { results };
}
