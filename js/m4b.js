const decoder = new TextDecoder('utf-8');

function fourcc(view, offset) {
  return String.fromCharCode(
    view.getUint8(offset), view.getUint8(offset + 1),
    view.getUint8(offset + 2), view.getUint8(offset + 3)
  );
}

function* boxes(view, start, end) {
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset);
    const type = fourcc(view, offset + 4);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) return;
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) return;
    yield { type, start: offset + header, end: offset + size };
    offset += size;
  }
}

// Reads one top-level box (moov) without touching mdat. The whole moov is
// capped so a malicious file cannot force a huge allocation.
export async function readTopLevelBox(file, wanted, maxSize = 32 * 1024 * 1024) {
  let offset = 0;
  while (offset + 8 <= file.size) {
    const head = new DataView(await file.slice(offset, offset + 16).arrayBuffer());
    let size = head.byteLength >= 8 ? head.getUint32(0) : 0;
    if (head.byteLength < 8) return null;
    const type = fourcc(head, 4);
    let header = 8;
    if (size === 1) {
      if (head.byteLength < 16) return null;
      size = Number(head.getBigUint64(8));
      header = 16;
    } else if (size === 0) {
      size = file.size - offset;
    }
    if (size < header) return null;
    if (type === wanted) {
      if (size > maxSize) throw new Error(`${wanted} завеликий: ${size} байт`);
      return new Uint8Array(await file.slice(offset + header, offset + size).arrayBuffer());
    }
    offset += size;
  }
  return null;
}

function parseChpl(view, box, durationSec) {
  let offset = box.start;
  const end = box.end;
  if (offset + 9 > end) return [];
  const version = view.getUint8(offset);
  if (version > 1) return [];
  offset += 4; // version + flags
  offset += 4; // reserved
  const count = view.getUint8(offset++);
  const chapters = [];
  for (let i = 0; i < count && offset + 9 <= end; i += 1) {
    const start = Number(view.getBigUint64(offset));
    offset += 8;
    const length = view.getUint8(offset++);
    if (offset + length > end) break;
    const title = decoder.decode(new Uint8Array(view.buffer, view.byteOffset + offset, length)).trim();
    offset += length;
    chapters.push({ title, startSec: start / 1e7 });
  }
  return chapters.map((chapter, index) => ({
    ...chapter,
    endSec: index + 1 < chapters.length ? chapters[index + 1].startSec : durationSec
  }));
}

function parseIlst(view, box) {
  const meta = {};
  for (const item of boxes(view, box.start, box.end)) {
    const key = item.type;
    if (key !== '©nam' && key !== '©ART' && key !== '©alb') continue;
    for (const data of boxes(view, item.start, item.end)) {
      if (data.type !== 'data' || data.start + 8 > data.end) continue;
      const text = decoder.decode(new Uint8Array(view.buffer, view.byteOffset + data.start + 8, data.end - data.start - 8)).trim();
      if (key === '©nam') meta.title = text;
      else if (key === '©ART') meta.artist = text;
      else meta.album = text;
    }
  }
  return meta;
}

function parseMvhd(view, box) {
  const version = view.getUint8(box.start);
  if (version === 0) {
    const timescale = view.getUint32(box.start + 12);
    const duration = view.getUint32(box.start + 16);
    return timescale ? duration / timescale : 0;
  }
  const timescale = view.getUint32(box.start + 20);
  const duration = Number(view.getBigUint64(box.start + 24));
  return timescale ? duration / timescale : 0;
}

export async function parseM4b(file) {
  const moov = await readTopLevelBox(file, 'moov');
  if (!moov) throw new Error('M4B: не знайдено moov');
  const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
  let durationSec = 0;
  let chapters = [];
  const meta = {};
  for (const box of boxes(view, 0, view.byteLength)) {
    if (box.type === 'mvhd') durationSec = parseMvhd(view, box);
    if (box.type !== 'udta') continue;
    for (const child of boxes(view, box.start, box.end)) {
      if (child.type === 'chpl') chapters = parseChpl(view, child, durationSec);
      if (child.type === 'meta') {
        for (const inner of boxes(view, child.start + 4, child.end)) {
          if (inner.type === 'ilst') Object.assign(meta, parseIlst(view, inner));
        }
      }
    }
  }
  chapters = chapters.map((chapter, index) => ({
    ...chapter,
    endSec: index + 1 < chapters.length ? chapters[index + 1].startSec : (chapter.endSec || durationSec)
  }));
  return { durationSec, chapters, title: meta.title || '', artist: meta.artist || '' };
}
