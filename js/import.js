import { parseM4b } from './m4b.js';
import { assignChapterIds, normalizeChapters, normalizeTitle } from './chapters.js';
import { validateBookJson } from './book-json.js';
import { publishBook, APP_ROOT } from './opfs.js';
import { hashFile } from './hash.js';

const SHA256 = /^[0-9a-f]{64}$/i;

function pick(files, test) {
  return Array.from(files).find(test) || null;
}

function reportMeasure(onMeasure, name, startedAt) {
  if (!onMeasure) return;
  try { onMeasure(name, performance.now() - startedAt); } catch { /* optional diagnostics */ }
}

// Only a top-level field that explicitly claims to hash the M4B itself may be
// used as a trusted checksum. Per-chapter MP3 hashes cannot be compared with
// the merged M4B.
export function trustedAudioSha256(bookJson) {
  if (!bookJson) return null;
  const target = String(bookJson.sha256_target || bookJson.hash_target || '').toLowerCase();
  const candidates = [
    ['audio_sha256', bookJson.audio_sha256],
    ['source_sha256', bookJson.source_sha256],
    ['sha256', bookJson.sha256]
  ];
  for (const [field, value] of candidates) {
    if (value == null) continue;
    if ((field === 'sha256' || field === 'source_sha256') && !/audio|m4b/.test(target)) continue;
    if (typeof value !== 'string' || !SHA256.test(value.trim())) {
      throw new Error(`book.json: невалідна контрольна сума ${field}`);
    }
    return value.trim().toLowerCase();
  }
  return null;
}

function chaptersFromBookJson(bookJson) {
  if (!bookJson || !bookJson.chapters.length) return null;
  const bounded = bookJson.chapters.filter((chapter) => chapter.startSec != null);
  if (!bounded.length) return null;
  if (bounded.length !== bookJson.chapters.length) {
    throw new Error('book.json: у частини глав немає часових меж');
  }
  return bookJson.chapters.map((chapter) => ({
    title: chapter.title,
    startSec: chapter.startSec,
    endSec: chapter.endSec,
    chapterId: chapter.chapterId
  }));
}

function sameChapterTitle(left, right) {
  const normalize = (value) => normalizeTitle(value).normalize('NFC').toLowerCase();
  return normalize(left) === normalize(right);
}

function sourceMetadataSha256(rawBookJson) {
  if (!rawBookJson) return null;
  const hash = globalThis.sha256.create();
  const add = (value) => {
    if (value == null) {
      hash.update('N;');
      return;
    }
    if (typeof value === 'string') {
      hash.update(`S${value.length}:`);
      hash.update(value);
    } else {
      const serialized = JSON.stringify(value);
      hash.update(`J${serialized.length}:`);
      hash.update(serialized);
    }
    hash.update('\0');
  };

  add('soloviiko-book-json-identity-v1');
  for (const field of ['schema', 'id', 'revision', 'title', 'author', 'creator', 'language', 'durationSec']) {
    add(rawBookJson[field]);
  }
  const chapters = Array.isArray(rawBookJson.chapters) ? rawBookJson.chapters : [];
  add(chapters.length);
  for (const chapter of chapters) {
    const entry = chapter || {};
    for (const field of ['id', 'title', 'text', 'startSec', 'start', 'endSec', 'end', 'audio', 'audio_sha256', 'audio_bytes', 'duration_ms', 'text_sha256']) {
      add(entry[field]);
    }
  }
  return hash.hex();
}

export async function importFiles(files, { onStatus, onProgress, onPublished, onMeasure, signal } = {}) {
  const audio = pick(files, (file) => /\.m4b$/i.test(file.name) || file.type === 'audio/mp4');
  if (!audio) throw new Error('Виберіть файл .m4b');
  const jsonFile = pick(files, (file) => /\.json$/i.test(file.name) || file.type === 'application/json');
  let rawBookJson = null;
  if (jsonFile) {
    try {
      rawBookJson = JSON.parse(await jsonFile.text());
    } catch {
      throw new Error('book.json: невалідний JSON');
    }
  }
  const bookJson = validateBookJson(rawBookJson);

  if (onStatus) onStatus('Читання метаданих…');
  const metadataStartedAt = performance.now();
  const parsed = await parseM4b(audio);
  reportMeasure(onMeasure, 'metadataParseMs', metadataStartedAt);
  const durationSec = parsed.durationSec || (bookJson && bookJson.durationSec) || 0;
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error('M4B: не вдалося визначити коректну тривалість');
  }

  if (bookJson && bookJson.durationSec && parsed.durationSec) {
    const tolerance = Math.max(2, parsed.durationSec * 0.02);
    if (Math.abs(bookJson.durationSec - parsed.durationSec) > tolerance) {
      throw new Error('book.json: тривалість не збігається з аудіофайлом');
    }
  }

  const title = (bookJson && bookJson.title) || parsed.title || audio.name.replace(/\.m4b$/i, '');
  const author = (bookJson && bookJson.author) || parsed.artist || '';

  let chapters = chaptersFromBookJson(bookJson);
  let keepExisting = Boolean(chapters);
  if (!chapters) {
    chapters = parsed.chapters;
    const sourceChapters = bookJson ? bookJson.chapters : [];
    const hasSourceIds = sourceChapters.some((chapter) => chapter.chapterId != null);
    if (hasSourceIds) {
      const matchesByOrder = sourceChapters.length === chapters.length
        && sourceChapters.every((chapter, index) => sameChapterTitle(chapter.title, chapters[index].title));
      if (!matchesByOrder) {
        throw new Error('book.json: глави з ID не відповідають главам аудіо');
      }
      chapters = chapters.map((chapter, index) => ({
        ...chapter,
        chapterId: bookJson.chapters[index].chapterId
      }));
      keepExisting = true;
    }
  }
  chapters = normalizeChapters(chapters, durationSec);
  if (!chapters.length) {
    chapters = [{ title: title || 'Книга', startSec: 0, endSec: Math.max(durationSec, 0.001) }];
  }
  chapters = assignChapterIds(chapters, { keepExisting });

  const trustedSha256 = trustedAudioSha256(rawBookJson);

  if (onStatus) onStatus('Обчислення SHA-256…');
  const prehashStartedAt = performance.now();
  const audioSha256 = await hashFile(audio, { onProgress, signal });
  reportMeasure(onMeasure, 'prehashMs', prehashStartedAt);
  if (trustedSha256 && audioSha256 !== trustedSha256) {
    throw new Error('Контрольна сума аудіо не збігається з book.json');
  }

  const bookId = (bookJson && bookJson.id) || audioSha256.slice(0, 32);
  const revision = (bookJson && bookJson.revision) || '0';
  const schema = (bookJson && bookJson.schema) || '';
  const metadataSha256 = sourceMetadataSha256(rawBookJson);
  const identity = { title, author, chapters, durationSec, schema, revision, sourceMetadataSha256: metadataSha256 };

  if (onStatus) onStatus('Запис у сховище…');
  const publishStartedAt = performance.now();
  let complete;
  try {
    complete = await publishBook({
      bookId,
      revision,
      audioFile: audio,
      bookJson: rawBookJson,
      identity,
      trustedSha256,
      precomputedSha256: audioSha256,
      meta: {
        bookId,
        revision,
        title,
        author,
        schema,
        sourceMetadataSha256: metadataSha256,
        chapters,
        durationSec,
        size: audio.size,
        importedAt: Date.now(),
        audioPath: `${APP_ROOT}/books/${bookId}/${revision}/audio.m4b`,
        complete: true
      },
      onProgress,
      onPublished,
      onMeasure,
      signal
    });
  } catch (error) {
    if (error && error.name === 'QuotaExceededError') {
      throw new Error('Недостатньо місця у сховищі браузера');
    }
    throw error;
  } finally {
    reportMeasure(onMeasure, 'publishTotalMs', publishStartedAt);
  }
  return { ...complete, bookId, revision, title, author, chapters, durationSec, size: audio.size };
}
