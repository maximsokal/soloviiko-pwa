const CHUNK = 4 * 1024 * 1024;
import { hashFile } from './hash.js';

// All Soloviiko PWA data lives under this OPFS root. GitHub Pages projects of
// the same user share one origin, so generic roots like "books" would collide.
export const APP_ROOT = 'soloviiko-pwa';
export const OPFS_LOCK = 'soloviiko-opfs';
const LEGACY_ROOTS = ['books', 'tmp'];

function reportMeasure(onMeasure, name, startedAt) {
  if (!onMeasure) return;
  try { onMeasure(name, performance.now() - startedAt); } catch { /* optional diagnostics */ }
}

function opfsRoot() {
  if (!navigator.storage || !navigator.storage.getDirectory) {
    throw new Error('OPFS не підтримується цим браузером');
  }
  return navigator.storage.getDirectory();
}

async function subdir(parent, name, create = false) {
  return parent.getDirectoryHandle(name, { create });
}

export async function appRoot(create = false) {
  return subdir(await opfsRoot(), APP_ROOT, create);
}

export async function booksRoot(create = false) {
  return subdir(await appRoot(create), 'books', create);
}

async function tmpRoot(create = false) {
  return subdir(await appRoot(create), 'tmp', create);
}

async function getPath(parts, create = false) {
  let dir = await appRoot(create);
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

async function isEmpty(dir) {
  for await (const _ of dir.entries()) return false;
  return true;
}

// Every mutation must run under a cross-window lock. Best-effort startup work
// can request ifAvailable and skip when another window owns the lock.
export async function withLock(name, callback, { ifAvailable = false } = {}) {
  if (!navigator.locks || !navigator.locks.request) {
    if (ifAvailable) return undefined;
    throw new Error('Web Locks API потрібен для безпечної зміни сховища');
  }
  let ran = false;
  let result;
  await navigator.locks.request(name, { ifAvailable }, async (lock) => {
    if (ifAvailable && !lock) return;
    ran = true;
    result = await callback(lock);
  });
  return ran ? result : undefined;
}

async function hashFileHandle(fileHandle, { signal } = {}) {
  return hashFile(await fileHandle.getFile(), { signal });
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

async function copyFile(sourceHandle, targetHandle, { signal } = {}) {
  const file = await sourceHandle.getFile();
  await writeChunked(targetHandle, file, { signal });
}

export async function readBookFile(bookId, revision, name = 'audio.m4b') {
  const dir = await getPath(['books', bookId, revision]);
  const handle = await dir.getFileHandle(name);
  return handle.getFile();
}

export async function readChapterFiles(bookId, revision, audioFiles) {
  if (!Array.isArray(audioFiles) || !audioFiles.length) throw new Error('Chapter audio list is invalid');
  const dir = await getPath(['books', bookId, revision]);
  const result = [];
  for (const item of audioFiles) {
    if (!item || typeof item.name !== 'string' || !/^\d{4,}\.mp3$/.test(item.name)) {
      throw new Error('Chapter audio path is invalid');
    }
    result.push(await (await dir.getFileHandle(item.name)).getFile());
  }
  return result;
}

export async function getRevisionMeta(bookId, revision) {
  try {
    const dir = await getPath(['books', bookId, revision]);
    return await readJson(dir, 'complete.json');
  } catch {
    return null;
  }
}

export function chapterSignature(chapters) {
  return (chapters || [])
    .map((chapter) => [
      chapter.chapterId,
      chapter.title,
      chapter.startSec ?? chapter.start,
      chapter.endSec ?? chapter.end
    ].join('|'))
    .join('\n');
}

// Identity is audio content AND the metadata that maps it to the listener:
// same audio with different chapters is a different revision, not a duplicate.
export function sameRevisionIdentity(existing, identity) {
  if (!identity) return true;
  return (existing.title || '') === (identity.title || '')
    && (existing.author || '') === (identity.author || '')
    && (existing.schema || '') === (identity.schema || '')
    && (existing.revision || '') === (identity.revision || '')
    && (existing.sourceMetadataSha256 || null) === (identity.sourceMetadataSha256 || null)
    && Number(existing.durationSec || 0) === Number(identity.durationSec || 0)
    && chapterSignature(existing.chapters) === chapterSignature(identity.chapters);
}

async function ensureSpace(bytes) {
  if (!navigator.storage || !navigator.storage.estimate) return;
  const estimate = await navigator.storage.estimate();
  const free = (estimate.quota || 0) - (estimate.usage || 0);
  if (estimate.quota && free < bytes * 1.1) {
    throw new Error(`Недостатньо місця: потрібно ${Math.ceil((bytes * 1.1) / 1024 / 1024)} МБ, вільно ${Math.floor(free / 1024 / 1024)} МБ`);
  }
}

// Publishes one revision by streaming straight into its final directory.
// complete.json is written last, so a crash leaves an incomplete directory that
// is never shown and is removed by cleanupIncomplete() under the same lock.
export async function publishBook({
  bookId, revision, audioFile, bookJson, meta, identity,
  trustedSha256, precomputedSha256, onChunk, onProgress, onPublished, onMeasure, signal
}) {
  return withLock(OPFS_LOCK, async () => {
    let existing = await getRevisionMeta(bookId, revision);
    if (existing) {
      let existingSha = existing.sha256 || null;
      if (!existingSha) {
        // Legacy revision from BOOK-PWA.0: hash it once to decide identity.
        const legacyAudio = await getPath(['books', bookId, revision]).then((dir) => dir.getFileHandle('audio.m4b')).catch(() => null);
        if (legacyAudio) existingSha = await hashFileHandle(legacyAudio);
      }
      const sameAudio = existingSha && precomputedSha256 && existingSha === precomputedSha256;
      if (sameAudio && sameRevisionIdentity(existing, identity)) {
        if (!existing.sha256 && existingSha) {
          existing = { ...existing, sha256: existingSha };
          await writeJson(await getPath(['books', bookId, revision]), 'complete.json', existing);
        }
        const reused = { ...existing, reused: true };
        if (onPublished) await onPublished(reused);
        return reused;
      }
      throw new Error(`Ревизія ${revision} вже імпортована з іншим вмістом`);
    }

    await ensureSpace(audioFile.size);
    const bookDir = await getPath(['books', bookId], true);
    const stale = await bookDir.getDirectoryHandle(revision).catch(() => null);
    if (stale) await bookDir.removeEntry(revision, { recursive: true });
    const revDir = await subdir(bookDir, revision, true);
    const hash = globalThis.sha256.create();
    try {
      const audioHandle = await revDir.getFileHandle('audio.m4b', { create: true });
      const writeStartedAt = performance.now();
      await writeChunked(audioHandle, audioFile, {
        onChunk: (chunk) => { hash.update(chunk); if (onChunk) onChunk(chunk); },
        onProgress,
        signal
      });
      reportMeasure(onMeasure, 'audioWriteMs', writeStartedAt);
      if (bookJson) await writeJson(revDir, 'book.json', bookJson);

      const written = await audioHandle.getFile();
      if (written.size !== audioFile.size) throw new Error('Розмір записаного файлу не збігається з джерелом');
      const writeSha = hash.hex();
      if (precomputedSha256 && writeSha !== precomputedSha256) {
        throw new Error('Файл змінився під час імпорту');
      }
      const readbackStartedAt = performance.now();
      const readSha = await hashFileHandle(audioHandle, { signal });
      reportMeasure(onMeasure, 'readbackHashMs', readbackStartedAt);
      if (readSha !== writeSha) throw new Error('Контрольна сума не збігається після запису');
      if (trustedSha256 && readSha !== trustedSha256) throw new Error('Контрольна сума не збігається з наданою Audiobook Maker');

      const complete = { ...meta, sha256: readSha };
      await writeJson(revDir, 'complete.json', complete);
      if (onPublished) await onPublished(complete);
      return complete;
    } catch (error) {
      await bookDir.removeEntry(revision, { recursive: true }).catch(() => {});
      if (await isEmpty(bookDir).catch(() => false)) {
        const books = await booksRoot().catch(() => null);
        if (books) await books.removeEntry(bookId, { recursive: true }).catch(() => {});
      }
      throw error;
    }
  });
}

export async function publishChapterBook({
  bookId, revision, chapterFiles, bookJson, meta, identity,
  onProgress, onPublished, onMeasure, signal
}) {
  return withLock(OPFS_LOCK, async () => {
    const existing = await getRevisionMeta(bookId, revision);
    if (existing) {
      const expected = chapterFiles.map((item) => ({
        name: item.name, size: item.file.size, sha256: item.sha256
      }));
      if (existing.audioKind === 'chapters'
        && sameRevisionIdentity(existing, identity)
        && JSON.stringify(existing.audioFiles) === JSON.stringify(expected)) {
        const revisionDir = await getPath(['books', bookId, revision]);
        let matches = true;
        for (const item of expected) {
          const handle = await revisionDir.getFileHandle(item.name).catch(() => null);
          if (!handle) { matches = false; break; }
          const file = await handle.getFile();
          if (file.size !== item.size || await hashFile(file, { signal }) !== item.sha256) {
            matches = false;
            break;
          }
        }
        if (matches) {
          const reused = { ...existing, reused: true };
          if (onPublished) await onPublished(reused);
          return reused;
        }
      }
      throw new Error(`Revision ${revision} is already imported with different content`);
    }

    const totalBytes = chapterFiles.reduce((sum, item) => sum + item.file.size, 0);
    await ensureSpace(totalBytes);
    const bookDir = await getPath(['books', bookId], true);
    const stale = await bookDir.getDirectoryHandle(revision).catch(() => null);
    if (stale) await bookDir.removeEntry(revision, { recursive: true });
    const revDir = await subdir(bookDir, revision, true);
    let completeWritten = false;
    let progressBytes = 0;
    try {
      const audioFiles = [];
      for (const item of chapterFiles) {
        if (signal?.aborted) throw new DOMException('Import cancelled', 'AbortError');
        const writeDigest = globalThis.sha256.create();
        const handle = await revDir.getFileHandle(item.name, { create: true });
        const writeStartedAt = performance.now();
        await writeChunked(handle, item.file, {
          signal,
          onChunk: (chunk) => writeDigest.update(chunk),
          onProgress: (done) => {
            if (onProgress) onProgress(progressBytes + done, totalBytes);
          }
        });
        reportMeasure(onMeasure, 'chapterWriteMs', writeStartedAt);
        const written = await handle.getFile();
        const writeSha = writeDigest.hex();
        if (written.size !== item.file.size || writeSha !== item.sha256) {
          throw new Error(`Chapter ${item.name} changed during import`);
        }
        const readbackStartedAt = performance.now();
        const readSha = await hashFile(written, { signal });
        reportMeasure(onMeasure, 'chapterReadbackHashMs', readbackStartedAt);
        if (readSha !== writeSha) throw new Error(`Chapter ${item.name} failed readback verification`);
        audioFiles.push({ name: item.name, size: written.size, sha256: readSha });
        progressBytes += item.file.size;
      }
      if (bookJson) await writeJson(revDir, 'book.json', bookJson);
      const complete = {
        ...meta,
        audioKind: 'chapters',
        audioFiles,
        size: totalBytes,
        complete: true
      };
      await writeJson(revDir, 'complete.json', complete);
      completeWritten = true;
      if (onPublished) await onPublished(complete);
      return complete;
    } catch (error) {
      if (!completeWritten) {
        await bookDir.removeEntry(revision, { recursive: true }).catch(() => {});
        if (await isEmpty(bookDir).catch(() => false)) {
          const books = await booksRoot().catch(() => null);
          if (books) await books.removeEntry(bookId, { recursive: true }).catch(() => {});
        }
      }
      throw error;
    }
  });
}

export async function listCompleteBooks() {
  let booksDir;
  try {
    booksDir = await booksRoot();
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

async function cleanupIncompleteUnlocked() {
  let books;
  try {
    books = await booksRoot();
  } catch {
    books = null;
  }
  if (books) {
    for await (const [bookId, bookHandle] of books.entries()) {
      if (bookHandle.kind !== 'directory') continue;
      let revisions = 0;
      for await (const [revision, revHandle] of bookHandle.entries()) {
        if (revHandle.kind !== 'directory') continue;
        revisions += 1;
        try {
          await readJson(revHandle, 'complete.json');
        } catch {
          await bookHandle.removeEntry(revision, { recursive: true }).catch(() => {});
          revisions -= 1;
        }
      }
      if (revisions === 0) await books.removeEntry(bookId, { recursive: true }).catch(() => {});
    }
  }
  const tmp = await tmpRoot().catch(() => null);
  if (tmp) {
    for await (const [name] of tmp.entries()) {
      await tmp.removeEntry(name, { recursive: true }).catch(() => {});
    }
  }
}

// Startup repair keeps the OPFS snapshot and IndexedDB catalog in one lock
// window. If another tab is publishing, it skips instead of reconciling a stale
// snapshot or deleting the active target.
export async function reconcileCatalog(reconcile) {
  if (typeof reconcile !== 'function') throw new TypeError('reconcile має бути функцією');
  return withLock(OPFS_LOCK, async () => {
    const complete = await listCompleteBooks();
    const result = await reconcile(complete);
    await cleanupIncompleteUnlocked();
    return result;
  }, { ifAvailable: true });
}

// Standalone startup cleanup also skips while another window owns the lock.
export async function cleanupIncomplete() {
  return withLock(OPFS_LOCK, cleanupIncompleteUnlocked, { ifAvailable: true });
}

async function sameLegacySidecar(sourceDir, targetDir, signal) {
  const source = await sourceDir.getFileHandle('book.json').catch(() => null);
  const target = await targetDir.getFileHandle('book.json').catch(() => null);
  if (Boolean(source) !== Boolean(target)) return false;
  if (!source) return true;
  const [sourceFile, targetFile] = await Promise.all([source.getFile(), target.getFile()]);
  if (sourceFile.size !== targetFile.size) return false;
  const [sourceSha, targetSha] = await Promise.all([
    hashFileHandle(source, { signal }),
    hashFileHandle(target, { signal })
  ]);
  return sourceSha === targetSha;
}

function isValidLegacyComplete(meta, bookId, revision, audioSize) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  if (meta.complete !== true || meta.bookId !== bookId || meta.revision !== revision) return false;
  if (typeof meta.title !== 'string' || !Array.isArray(meta.chapters)) return false;
  if (meta.author != null && typeof meta.author !== 'string') return false;
  if (meta.schema != null && typeof meta.schema !== 'string') return false;
  if (!Number.isSafeInteger(meta.size) || meta.size !== audioSize) return false;
  if (!Number.isFinite(meta.durationSec) || meta.durationSec <= 0) return false;
  const isSha256 = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
  if (meta.sha256 != null && !isSha256(meta.sha256)) return false;
  if (meta.sourceMetadataSha256 != null && !isSha256(meta.sourceMetadataSha256)) return false;
  return meta.chapters.every((chapter) => {
    if (!chapter || typeof chapter !== 'object' || Array.isArray(chapter)) return false;
    if (typeof chapter.title !== 'string') return false;
    if (chapter.chapterId != null && typeof chapter.chapterId !== 'string') return false;
    if (chapter.id != null && typeof chapter.id !== 'string') return false;
    const startSec = chapter.startSec ?? chapter.start;
    const endSec = chapter.endSec ?? chapter.end;
    return Number.isFinite(startSec)
      && Number.isFinite(endSec)
      && startSec >= 0
      && endSec > startSec
      && endSec <= meta.durationSec;
  });
}

// BOOK-PWA.0 stored books directly under the origin OPFS root. Migrate them
// once, copying file by file and writing complete.json last. A legacy revision
// is deleted only after its audio, metadata, and sidecar have been verified;
// conflicts and incomplete legacy revisions stay untouched.
export async function migrateLegacyRoot({ onStatus, signal } = {}) {
  return withLock(OPFS_LOCK, async () => {
    const root = await opfsRoot();
    const legacyBooks = await root.getDirectoryHandle(LEGACY_ROOTS[0]).catch(() => null);
    if (!legacyBooks) return { migrated: 0, conflicts: [] };
    if (onStatus) onStatus('Міграція сховища…');
    const books = await booksRoot(true);
    let migrated = 0;
    const conflicts = [];
    for await (const [bookId, bookHandle] of legacyBooks.entries()) {
      if (bookHandle.kind !== 'directory') continue;
      for await (const [revision, revHandle] of bookHandle.entries()) {
        if (revHandle.kind !== 'directory') continue;
        let complete;
        try {
          complete = await readJson(revHandle, 'complete.json');
        } catch {
          continue; // incomplete legacy import: leave it, cleanup never touches legacy
        }
        try {
          const existing = await getRevisionMeta(bookId, revision);
          const legacyAudio = await revHandle.getFileHandle('audio.m4b').catch(() => null);
          if (!legacyAudio) {
            conflicts.push(`${bookId}/${revision}: legacy audio is missing`);
            continue;
          }
          const legacyAudioFile = await legacyAudio.getFile();
          if (!isValidLegacyComplete(complete, bookId, revision, legacyAudioFile.size)) {
            conflicts.push(`${bookId}/${revision}: legacy completion metadata is invalid`);
            continue;
          }
          const sourceSha = await hashFileHandle(legacyAudio, { signal });
          if (complete.sha256 && complete.sha256.toLowerCase() !== sourceSha) {
            conflicts.push(`${bookId}/${revision}: legacy audio does not match its saved hash`);
            continue;
          }
          if (existing) {
            const targetRev = await getPath(['books', bookId, revision]);
            const targetAudio = await targetRev.getFileHandle('audio.m4b').catch(() => null);
            const targetAudioFile = targetAudio ? await targetAudio.getFile() : null;
            const targetSha = targetAudio ? await hashFileHandle(targetAudio, { signal }) : null;
            const targetMetaValid = Boolean(targetAudioFile)
              && isValidLegacyComplete(existing, bookId, revision, targetAudioFile.size);
            const identityMatches = sameRevisionIdentity(existing, complete);
            const sidecarMatches = await sameLegacySidecar(revHandle, targetRev, signal);
            const sourceStillMatches = await hashFileHandle(legacyAudio, { signal }) === sourceSha;
            if (targetMetaValid
              && targetSha === sourceSha
              && (!existing.sha256 || existing.sha256.toLowerCase() === targetSha)
              && identityMatches
              && sidecarMatches
              && sourceStillMatches) {
              if (!existing.sha256) {
                await writeJson(targetRev, 'complete.json', { ...existing, sha256: targetSha });
              }
              await bookHandle.removeEntry(revision, { recursive: true });
            } else {
              conflicts.push(`${bookId}/${revision}`);
            }
            continue;
          }
          const targetBook = await subdir(books, bookId, true);
          const stale = await targetBook.getDirectoryHandle(revision).catch(() => null);
          if (stale) await targetBook.removeEntry(revision, { recursive: true });
          const targetRev = await subdir(targetBook, revision, true);
          let published = false;
          try {
            for await (const [name, handle] of revHandle.entries()) {
              if (name === 'complete.json' || handle.kind !== 'file') continue;
              await copyFile(handle, await targetRev.getFileHandle(name, { create: true }), { signal });
            }
            const copiedAudio = await targetRev.getFileHandle('audio.m4b').catch(() => null);
            if (!copiedAudio) throw new Error('аудіо не скопійовано');
            const copiedSha = await hashFileHandle(copiedAudio, { signal });
            if (copiedSha !== sourceSha) throw new Error('хеш не збігається після копіювання');
            if (await hashFileHandle(legacyAudio, { signal }) !== sourceSha) {
              throw new Error('legacy audio changed during migration');
            }
            if (!await sameLegacySidecar(revHandle, targetRev, signal)) {
              throw new Error('book.json does not match after copying');
            }
            await writeJson(targetRev, 'complete.json', { ...complete, sha256: sourceSha });
            published = true;
            await bookHandle.removeEntry(revision, { recursive: true });
            migrated += 1;
          } catch (error) {
            if (!published) await targetBook.removeEntry(revision, { recursive: true }).catch(() => {});
            conflicts.push(`${bookId}/${revision}: ${error.message}`);
          }
        } catch (error) {
          conflicts.push(`${bookId}/${revision}: ${error.message}`);
        }
      }
      if (await isEmpty(bookHandle)) await legacyBooks.removeEntry(bookId, { recursive: true }).catch(() => {});
    }
    if (await isEmpty(legacyBooks)) await root.removeEntry(LEGACY_ROOTS[0]).catch(() => {});
    // Legacy tmp is intentionally left alone: an old-version window may still
    // be writing to it and has no Web Lock to coordinate with.
    return { migrated, conflicts };
  }, { ifAvailable: true });
}

async function removeBookDirectories(bookId, revisions, onRemoved) {
  return withLock(OPFS_LOCK, async () => {
    const books = await booksRoot();
    const bookDir = await books.getDirectoryHandle(bookId).catch(() => null);
    const removed = [];
    if (bookDir) {
      const wanted = revisions ? new Set(revisions) : null;
      for await (const [name, handle] of bookDir.entries()) {
        if (handle.kind !== 'directory' || (wanted && !wanted.has(name))) continue;
        await bookDir.removeEntry(name, { recursive: true });
        removed.push(name);
      }
    }
    const remaining = [];
    if (bookDir) {
      for await (const [name, handle] of bookDir.entries()) {
        if (handle.kind === 'directory') remaining.push(name);
      }
      if (await isEmpty(bookDir)) await books.removeEntry(bookId, { recursive: true }).catch(() => {});
    }
    if (onRemoved) await onRemoved({ removed, remaining });
    return remaining;
  });
}

export async function removeBook(bookId, revision, { onRemoved } = {}) {
  return removeBookDirectories(bookId, [revision], onRemoved);
}

export async function removeAllBookRevisions(bookId, { onRemoved } = {}) {
  return removeBookDirectories(bookId, null, onRemoved);
}
