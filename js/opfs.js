const CHUNK = 4 * 1024 * 1024;

function opfsRoot() {
  if (!navigator.storage || !navigator.storage.getDirectory) {
    throw new Error('OPFS не підтримується цим браузером');
  }
  return navigator.storage.getDirectory();
}

async function subdir(parent, name, create = false) {
  return parent.getDirectoryHandle(name, { create });
}

async function getPath(parts, create = false) {
  let dir = await opfsRoot();
  for (const part of parts) dir = await subdir(dir, part, create);
  return dir;
}

async function readJson(dir, name) {
  const handle = await dir.getFileHandle(name);
  const file = await handle.getFile();
  return JSON.parse(await file.text());
}

async function writeJson(dir, name, value) {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(JSON.stringify(value));
  await writable.close();
}

// Writes a File to OPFS in fixed-size chunks. onChunk receives each chunk so the
// caller can update an incremental hash without holding the whole file in memory.
export async function writeChunked(fileHandle, file, { onChunk, onProgress, signal } = {}) {
  const writable = await fileHandle.createWritable();
  try {
    for (let offset = 0; offset < file.size; offset += CHUNK) {
      if (signal && signal.aborted) throw new DOMException('Імпорт скасовано', 'AbortError');
      const end = Math.min(offset + CHUNK, file.size);
      const buffer = await file.slice(offset, end).arrayBuffer();
      if (onChunk) onChunk(new Uint8Array(buffer));
      await writable.write(buffer);
      if (onProgress) onProgress(end, file.size);
    }
    await writable.close();
  } catch (error) {
    try { await writable.abort(); } catch { /* already closed */ }
    throw error;
  }
}

export async function readBookFile(bookId, revision, name = 'audio.m4b') {
  const dir = await getPath(['books', bookId, revision]);
  const handle = await dir.getFileHandle(name);
  return handle.getFile();
}

export async function getRevisionMeta(bookId, revision) {
  try {
    const dir = await getPath(['books', bookId, revision]);
    return await readJson(dir, 'complete.json');
  } catch {
    return null;
  }
}

export async function publishBook({ bookId, revision, audioFile, bookJson, meta, onChunk, onProgress, signal }) {
  const root = await opfsRoot();
  const tmpRoot = await subdir(root, 'tmp', true);
  const tmpName = crypto.randomUUID();
  const tmp = await subdir(tmpRoot, tmpName, true);
  try {
    const audioHandle = await tmp.getFileHandle('audio.m4b', { create: true });
    await writeChunked(audioHandle, audioFile, { onChunk, onProgress, signal });
    if (bookJson) await writeJson(tmp, 'book.json', bookJson);
    await writeJson(tmp, 'complete.json', meta);

    const booksDir = await subdir(root, 'books', true);
    const bookDir = await subdir(booksDir, bookId, true);
    const existing = await bookDir.getDirectoryHandle(revision).catch(() => null);
    if (existing) throw new Error(`Ревизія ${revision} вже імпортована`);
    if (typeof tmp.move === 'function') {
      await tmp.move(bookDir, revision);
    } else {
      await copyDir(tmp, await subdir(bookDir, revision, true));
      await tmpRoot.removeEntry(tmpName, { recursive: true });
    }
    return { audioPath: `books/${bookId}/${revision}/audio.m4b` };
  } catch (error) {
    await tmpRoot.removeEntry(tmpName, { recursive: true }).catch(() => {});
    throw error;
  }
}

async function copyDir(source, target) {
  for await (const [name, handle] of source.entries()) {
    if (handle.kind === 'file') {
      const file = await handle.getFile();
      const targetHandle = await target.getFileHandle(name, { create: true });
      const writable = await targetHandle.createWritable();
      await writable.write(file);
      await writable.close();
    } else {
      await copyDir(handle, await target.getDirectoryHandle(name, { create: true }));
    }
  }
}

export async function listCompleteBooks() {
  const root = await opfsRoot();
  let booksDir;
  try {
    booksDir = await subdir(root, 'books');
  } catch {
    return [];
  }
  const result = [];
  for await (const [bookId, bookHandle] of booksDir.entries()) {
    if (bookHandle.kind !== 'directory') continue;
    for await (const [revision, revHandle] of bookHandle.entries()) {
      if (revHandle.kind !== 'directory') continue;
      try {
        const meta = await readJson(revHandle, 'complete.json');
        result.push({ ...meta, bookId, revision, complete: true });
      } catch {
        // A revision without a complete marker is not published.
      }
    }
  }
  return result;
}

export async function cleanupTmp() {
  const root = await opfsRoot();
  let tmpRoot;
  try {
    tmpRoot = await subdir(root, 'tmp');
  } catch {
    return;
  }
  for await (const [name] of tmpRoot.entries()) {
    await tmpRoot.removeEntry(name, { recursive: true }).catch(() => {});
  }
}

export async function removeBook(bookId, revision) {
  const root = await opfsRoot();
  const booksDir = await subdir(root, 'books');
  const bookDir = await booksDir.getDirectoryHandle(bookId);
  await bookDir.removeEntry(revision, { recursive: true });
  const remaining = [];
  for await (const [name] of bookDir.entries()) remaining.push(name);
  if (remaining.length === 0) await booksDir.removeEntry(bookId, { recursive: true });
}
