import { readFile, writeFile, rename, unlink, lstat } from 'node:fs/promises';
import { dirname, extname, join, relative, isAbsolute, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

// Only restore omissions reported by the native validator. Never reserialize a
// whole record: a document can contain high precision coordinates and tombstones.
function record(line) {
  const sep = line.indexOf('||');
  if (sep < 0) return;
  const h = JSON.parse(line.slice(0, sep).replace(/^\uFEFF/, ''));
  const payload = line.slice(sep + 2).replace(/\|?\s*$/, '');
  return { ...h, data: payload ? JSON.parse(payload) : null };
}

function display(lines, index, id) {
  const [prefix, name, layer, ...tail] = JSON.parse(id);
  if (prefix !== 'PRIMITIVE' || layer !== 0 || tail.length ||
      !['DRC', 'PROHIBITEDREGION', 'PARTITION'].includes(name)) return;
  // Layer 0 is a separate display group. The global PARTITION switch can
  // legitimately be false while this group's switch is true.
  const all = JSON.stringify(['PRIMITIVE', 'ALL', 0]);
  for (let i = index - 1; i >= 0; i--) {
    const r = record(lines[i]);
    if (r?.type === 'DOCHEAD') break;
    if (r?.type !== 'PRIMITIVE') continue;
    if (r.id === all) return r.data?.display;
  }
}

export function restoreFields(text, diagnostics) {
  const lines = text.split('\n');
  const edits = [];
  for (const p of diagnostics) {
    if (p.severity !== 'error') continue;
    if (p.code !== 'SCHEMA_REQUIRED' || !Number.isInteger(p.fileLine) || !p.docUuid) return;
    const i = p.fileLine - 1, line = lines[i], r = line && record(line);
    if (!r?.data || r.type !== p.type || r.id !== p.id || Object.hasOwn(r.data, p.field)) return;
    let head;
    for (let n = i - 1; n >= 0; n--) {
      if (!lines[n].includes('DOCHEAD')) continue;
      const row = record(lines[n]);
      if (row?.type === 'DOCHEAD') { head = row.data; break; }
    }
    if (head?.uuid !== p.docUuid || head.docType !== p.docType) return;
    let value;
    switch ([p.docType, r.type, p.field].join('.')) {
      case 'PANEL.CANVAS.desc': value = ''; break;
      case 'PCB.PREFERENCE.preferenceConfig': value = 'user'; break;
      case 'SCH_PAGE.TEXT.strikeout': value = null; break;
      case 'PCB.PRIMITIVE.display':
        value = display(lines, i, r.id);
        if (typeof value !== 'boolean') return;
        break;
      default: return;
    }
    const end = line.lastIndexOf('}');
    if (end < 0 || Array.isArray(r.data) || typeof r.data !== 'object') return;
    const comma = Object.keys(r.data).length ? ',' : '';
    lines[i] = line.slice(0, end) + comma + JSON.stringify(p.field) + ':' + JSON.stringify(value) + line.slice(end);
    edits.push({ fileLine: p.fileLine, field: p.field, value });
  }
  if (edits.length) return { text: lines.join('\n'), edits };
}

export async function repairFile(file, first, check, backend, signal) {
  const ext = extname(file);
  if (!['.epcb2', '.esch2', '.epan2'].includes(ext.toLowerCase())) return;
  const before = await readFile(file);
  const text = before.toString('utf8');
  if (!before.equals(Buffer.from(text))) return;
  const patch = restoreFields(text, first.problems || []);
  if (!patch || patch.edits.length !== first.summary?.error) return;
  const tmp = join(dirname(file), '.easyeda-' + randomUUID() + ext + '.tmp');
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1) return;
  await writeFile(tmp, patch.text, { flag: 'wx', mode: info.mode });
  try {
    const candidate = await check(tmp);
    if (candidate.ok !== true || candidate.summary?.error !== 0) return;
    const health = await backend.health(signal);
    if (health.connected) {
      for (const session of await backend.list(signal)) {
        if (!session.path) continue;
        const rel = relative(dirname(session.path), file);
        if (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
          throw new Error('请先关闭正在同步的工程，再修复源文件。');
      }
    }
    const now = await lstat(file);
    if (!now.isFile() || now.ino !== info.ino || !(await readFile(file)).equals(before))
      throw new Error('源文件已变更，取消修复。');
    signal?.throwIfAborted();
    await rename(tmp, file);
    return patch.edits;
  } finally {
    await unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
}
