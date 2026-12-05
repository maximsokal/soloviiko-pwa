import { parseM4b } from './m4b.js';
import { assignChapterIds } from './chapters.js';
import { publishBook, getRevisionMeta } from './opfs.js';

const CHUNK = 4 * 1024 * 1024;
const hasher = globalThis.sha256;

async function hashFile(file, onProgress) {
  if (!hasher) throw new Error('SHA-256 бібліотека не завантажена');
  const hash = hasher.create();
  for (let offset = 0; offset < file.size; offset += CHUNK) {
    const end = Math.min(offset + CHUNK, file.size);
    hash.update(new Uint8Array(await file.slice(offset, end).arrayBuffer()));
    if (onProgress) onProgress(end, file.size);
  }
  return hash.hex();
}

function pick(files, test) {
  return Array.from(files).find(test) || null;
}

function validBookId(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value) ? value.toLowerCase() : null;
}

export async function importFiles(files, { onStatus, onProgress, signal } = {}) {
  const audio = pick(files, (file) => /\.m4b$/i.test(file.name) || file.type === 'audio/mp4');
  if (!audio) throw new Error('Виберіть файл .m4b');
  const jsonFile = pick(files, (file) => /\.json$/i.test(file.name) || file.type === 'application/json');
  let bookJson = null;
  if (jsonFile) {
    try {
      bookJson = JSON.parse(await jsonFile.text());
    } catch {
      throw new Error('book.json: невалідний JSON');
    }
  }

  if (onStatus) onStatus('Читання метаданих…');
  const parsed = await parseM4b(audio);

  const title = (bookJson && bookJson.title) || parsed.title || audio.name.replace(/\.m4b$/i, '');
  const author = (bookJson && (bookJson.author || bookJson.creator)) || parsed.artist || '';
  let chapters = parsed.chapters;
  if (bookJson && Array.isArray(bookJson.chapters)) {
    const withBounds = bookJson.chapters.filter((chapter) => Number.isFinite(chapter.startSec ?? chapter.start));
    if (withBounds.length) {
      chapters = withBounds.map((chapter) => ({
        title: chapter.title || '',
        startSec: Number(chapter.startSec ?? chapter.start),
        endSec: Number(chapter.endSec ?? chapter.end)
      }));
    }
  }
  chapters = assignChapterIds(chapters);

  if (navigator.storage && navigator.storage.estimate) {
    const estimate = await navigator.storage.estimate();
    const free = (estimate.quota || 0) - (estimate.usage || 0);
    if (estimate.quota && free < audio.size * 1.1) {
      throw new Error(`Недостатньо місця: потрібно ${Math.ceil((audio.size * 1.1) / 1024 / 1024)} МБ, вільно ${Math.floor(free / 1024 / 1024)} МБ`);
    }
  }

  let bookId = validBookId(bookJson && bookJson.id);
  let precomputed = null;
  if (!bookId) {
    if (onStatus) onStatus('Обчислення SHA-256…');
    precomputed = await hashFile(audio, onProgress);
    bookId = precomputed.slice(0, 32);
  }
  const revision = bookJson && bookJson.revision != null ? String(bookJson.revision) : '0';
  const existing = await getRevisionMeta(bookId, revision);
  if (existing) {
    if (existing.size === audio.size) return existing;
    throw new Error(`Ревизія ${revision} вже імпортована з іншим вмістом`);
  }
  const audioPath = `books/${bookId}/${revision}/audio.m4b`;
  const hash = hasher.create();
  if (onStatus) onStatus('Запис у сховище…');
  try {
    await publishBook({
      bookId,
      revision,
      audioFile: audio,
      bookJson,
      meta: {
        bookId, revision, title, author, chapters, durationSec: parsed.durationSec,
        size: audio.size, importedAt: Date.now(), audioPath, complete: true
      },
      onChunk: (chunk) => hash.update(chunk),
      onProgress,
      signal
    });
  } catch (error) {
    if (error && error.name === 'QuotaExceededError') {
      throw new Error('Недостатньо місця у сховищі браузера');
    }
    throw error;
  }
  const sha256 = precomputed || hash.hex();
  const meta = {
    bookId, revision, title, author, chapters, durationSec: parsed.durationSec,
    size: audio.size, sha256, importedAt: Date.now(), audioPath, complete: true
  };
  if (!precomputed && bookId !== sha256.slice(0, 32) && !validBookId(bookJson && bookJson.id)) {
    // Unreachable: bookId was derived from this hash. Kept as a consistency guard.
    throw new Error('bookId не відповідає SHA-256');
  }
  return meta;
}
