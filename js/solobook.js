const EOCD = 0x06054b50;
const ZIP64_EOCD = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const ZIP64_EXTRA = 0x0001;
const MAX_ENTRIES = 20000;
const MAX_CENTRAL_BYTES = 64 * 1024 * 1024;
const READ_CHUNK = 4 * 1024 * 1024;

function safeNumber(value, label) {
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`.solobook: invalid ${label}`);
  return number;
}

function getU64(view, offset, label) {
  if (typeof view.getBigUint64 !== 'function') throw new Error('.solobook: ZIP64 is not supported');
  return safeNumber(view.getBigUint64(offset, true), label);
}

async function readBytes(file, offset, length) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
    || offset < 0 || length < 0 || offset > file.size || length > file.size - offset) {
    throw new Error('.solobook: archive range is outside the file');
  }
  return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
}

function findEndRecord(bytes, absoluteOffset) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = bytes.length - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) !== EOCD) continue;
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + 22 + commentLength === bytes.length) {
      return { view, offset, absoluteOffset: absoluteOffset + offset };
    }
  }
  throw new Error('.solobook: ZIP end record is missing');
}

function zip64Values(extra, needs) {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  for (let offset = 0; offset + 4 <= extra.length;) {
    const id = view.getUint16(offset, true);
    const length = view.getUint16(offset + 2, true);
    const start = offset + 4;
    const end = start + length;
    if (end > extra.length) throw new Error('.solobook: invalid ZIP extra field');
    if (id === ZIP64_EXTRA) {
      let cursor = start;
      const values = {};
      for (const [key, required] of needs) {
        if (!required) continue;
        const width = key === 'diskNumber' ? 4 : 8;
        if (cursor + width > end) throw new Error('.solobook: truncated ZIP64 extra field');
        values[key] = width === 4
          ? view.getUint32(cursor, true)
          : getU64(view, cursor, `ZIP64 ${key}`);
        cursor += width;
      }
      return values;
    }
    offset = end;
  }
  if (needs.some(([, required]) => required)) throw new Error('.solobook: required ZIP64 extra field is missing');
  return {};
}

function validateName(name) {
  if (!name || name.startsWith('/') || name.startsWith('\\') || name.includes('\\')
    || name.includes('\0') || /^[A-Za-z]:/.test(name)
    || name.split('/').some((part) => part === '.' || part === '..')) {
    throw new Error('.solobook: unsafe archive path');
  }
}

function crcTable() {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

const CRC_TABLE = crcTable();

export async function verifyStoredCrc(blob, expected, { signal, onChunk, onProgress } = {}) {
  let crc = 0xffffffff;
  for (let offset = 0; offset < blob.size; offset += READ_CHUNK) {
    if (signal?.aborted) throw new DOMException('Import cancelled', 'AbortError');
    const bytes = new Uint8Array(await blob.slice(offset, Math.min(offset + READ_CHUNK, blob.size)).arrayBuffer());
    if (onChunk) onChunk(bytes);
    for (const byte of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
    if (onProgress) onProgress(Math.min(offset + READ_CHUNK, blob.size), blob.size);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  if (crc !== expected) throw new Error('.solobook: CRC check failed');
}

export async function openStoredSolobook(file) {
  if (!file || !Number.isSafeInteger(file.size) || file.size < 22) {
    throw new Error('.solobook: file is too small');
  }
  const tailSize = Math.min(file.size, 22 + 0xffff);
  const tailOffset = file.size - tailSize;
  const tail = await readBytes(file, tailOffset, tailSize);
  const end = findEndRecord(tail, tailOffset);
  const endView = end.view;
  let entryCount = endView.getUint16(end.offset + 10, true);
  let centralSize = endView.getUint32(end.offset + 12, true);
  let centralOffset = endView.getUint32(end.offset + 16, true);
  const disk = endView.getUint16(end.offset + 4, true);
  const centralDisk = endView.getUint16(end.offset + 6, true);
  const diskEntries = endView.getUint16(end.offset + 8, true);
  if (disk !== 0 || centralDisk !== 0 || diskEntries !== entryCount) {
    throw new Error('.solobook: split ZIP archives are not supported');
  }

  const zip64Required = entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff;
  if (zip64Required) {
    const locatorOffset = end.absoluteOffset - 20;
    const locator = await readBytes(file, locatorOffset, 20);
    const locatorView = new DataView(locator.buffer, locator.byteOffset, locator.byteLength);
    if (locatorView.getUint32(0, true) !== ZIP64_LOCATOR || locatorView.getUint32(4, true) !== 0
      || locatorView.getUint32(16, true) !== 1) {
      throw new Error('.solobook: ZIP64 locator is invalid');
    }
    const zip64Offset = getU64(locatorView, 8, 'ZIP64 end offset');
    if (zip64Offset > locatorOffset - 56) throw new Error('.solobook: ZIP64 end record overlaps its locator');
    const record = await readBytes(file, zip64Offset, 56);
    const recordView = new DataView(record.buffer, record.byteOffset, record.byteLength);
    const recordLength = getU64(recordView, 4, 'ZIP64 record length');
    if (recordView.getUint32(0, true) !== ZIP64_EOCD || recordLength < 44
      || recordLength > locatorOffset - zip64Offset - 12) {
      throw new Error('.solobook: ZIP64 end record is invalid');
    }
    if (recordView.getUint32(16, true) !== 0 || recordView.getUint32(20, true) !== 0) {
      throw new Error('.solobook: split ZIP64 archives are not supported');
    }
    const entriesOnDisk = getU64(recordView, 24, 'ZIP64 disk entry count');
    entryCount = getU64(recordView, 32, 'ZIP64 entry count');
    if (entriesOnDisk !== entryCount) throw new Error('.solobook: ZIP64 entry counts disagree');
    centralSize = getU64(recordView, 40, 'ZIP64 central directory size');
    centralOffset = getU64(recordView, 48, 'ZIP64 central directory offset');
  }

  if (entryCount < 1 || entryCount > MAX_ENTRIES || centralSize > MAX_CENTRAL_BYTES
    || centralOffset > file.size || centralSize > file.size - centralOffset) {
    throw new Error('.solobook: central directory is too large or invalid');
  }
  const bytes = await readBytes(file, centralOffset, centralSize);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = new Map();
  let cursor = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== CENTRAL) {
      throw new Error('.solobook: central directory entry is invalid');
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc32 = view.getUint32(cursor + 16, true);
    let compressedSize = view.getUint32(cursor + 20, true);
    let uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    let localOffset = view.getUint32(cursor + 42, true);
    const endOffset = cursor + 46 + nameLength + extraLength + commentLength;
    if (endOffset > bytes.length) throw new Error('.solobook: truncated central directory entry');
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    let name;
    try {
      name = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes);
    } catch {
      throw new Error('.solobook: archive paths must be UTF-8');
    }
    validateName(name);
    const extraStart = cursor + 46 + nameLength;
    const extra = bytes.subarray(extraStart, extraStart + extraLength);
    const needs = [
      ['uncompressedSize', uncompressedSize === 0xffffffff],
      ['compressedSize', compressedSize === 0xffffffff],
      ['localOffset', localOffset === 0xffffffff],
      ['diskNumber', view.getUint16(cursor + 34, true) === 0xffff]
    ];
    const wide = zip64Values(extra, needs);
    if (uncompressedSize === 0xffffffff) uncompressedSize = wide.uncompressedSize;
    if (compressedSize === 0xffffffff) compressedSize = wide.compressedSize;
    if (localOffset === 0xffffffff) localOffset = wide.localOffset;
    if (wide.diskNumber != null && wide.diskNumber !== 0) throw new Error('.solobook: split ZIP entry');
    if (entries.has(name)) throw new Error('.solobook: duplicate archive path');
    entries.set(name, { name, flags, method, crc32, compressedSize, uncompressedSize, localOffset });
    cursor = endOffset;
  }
  if (cursor !== bytes.length) throw new Error('.solobook: unexpected central directory data');

  async function get(name, { verify = true, signal, type = '' } = {}) {
    const entry = entries.get(name);
    if (!entry) return null;
    if ((entry.flags & 1) !== 0 || entry.method !== 0
      || entry.compressedSize !== entry.uncompressedSize) {
      throw new Error(`.solobook: ${name} must be an unencrypted stored entry`);
    }
    if (entry.localOffset > centralOffset - 30) {
      throw new Error(`.solobook: ${name} local header is outside the data section`);
    }
    const header = await readBytes(file, entry.localOffset, 30);
    const localView = new DataView(header.buffer, header.byteOffset, header.byteLength);
    if (localView.getUint32(0, true) !== LOCAL
      || localView.getUint16(6, true) !== entry.flags
      || localView.getUint16(8, true) !== entry.method) {
      throw new Error(`.solobook: ${name} local header disagrees with the directory`);
    }
    const localNameLength = localView.getUint16(26, true);
    const localExtraLength = localView.getUint16(28, true);
    const localNameBytes = await readBytes(file, entry.localOffset + 30, localNameLength);
    let localName;
    try { localName = new TextDecoder('utf-8', { fatal: true }).decode(localNameBytes); }
    catch { throw new Error('.solobook: local path is not UTF-8'); }
    if (localName !== name) throw new Error(`.solobook: ${name} local path disagrees with the directory`);
    const dataOffsetInEntry = 30 + localNameLength + localExtraLength;
    if (dataOffsetInEntry > centralOffset - entry.localOffset) {
      throw new Error(`.solobook: ${name} data overlaps the central directory`);
    }
    const dataOffset = entry.localOffset + dataOffsetInEntry;
    if (entry.compressedSize > centralOffset - dataOffset) {
      throw new Error(`.solobook: ${name} data overlaps the central directory`);
    }
    const blob = file.slice(dataOffset, dataOffset + entry.uncompressedSize, type);
    if (verify) await verifyStoredCrc(blob, entry.crc32, { signal });
    return { blob, size: entry.uncompressedSize, crc32: entry.crc32 };
  }

  return { entries, get };
}
