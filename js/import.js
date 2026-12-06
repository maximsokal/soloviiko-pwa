import { parseM4b } from './m4b.js';
import { assignChapterIds, normalizeChapters, normalizeTitle } from './chapters.js';
import { validateBookJson } from './book-json.js';
import { publishBook, publishChapterBook, APP_ROOT } from './opfs.js';
import { hashFile } from './hash.js';
import { openStoredSolobook, verifyStoredCrc } from './solobook.js';

const SHA256 = /^[0-9a-f]{64}$/i;

function pick(files, test) {
  return Array.from(files).find(test) || null;
}

function namedBlob(blob, name, type) {
  try {
    Object.defineProperty(blob, 'name', { value: name });
    return blob;
  } catch {
    return new File([blob], name, { type });
  }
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
  const options = { onStatus, onProgress, onPublished, onMeasure, signal };
  const solobook = pick(files, (file) => /\.solobook$/i.test(file.name));
  if (solobook) return importSolobook(solobook, options);
  return importAudioFiles(files, options);
}

async function importSolobook(file, options) {
  const { onStatus, onProgress, onPublished, onMeasure, signal } = options;
  const archive = await openStoredSolobook(file);
  const manifestEntry = await archive.get('book.json', { signal, type: 'application/json' });
  if (!manifestEntry || manifestEntry.size <= 0 || manifestEntry.size > 64 * 1024 * 1024) {
    throw new Error('.solobook: book.json is missing or too large');
  }
  let rawBookJson;
  try {
    rawBookJson = JSON.parse(await manifestEntry.blob.text());
  } catch {
    throw new Error('.solobook: book.json is invalid JSON');
  }
  const bookJson = validateBookJson(rawBookJson);
  if (!bookJson || bookJson.schema !== 'soloviiko.audiobook.v1') {
    throw new Error('.solobook: supported book.json is required');
  }
  const fallbackInfo = archive.entries.get('assets/book/audio.m4b');
  if (!fallbackInfo || fallbackInfo.method !== 0
    || fallbackInfo.compressedSize !== fallbackInfo.uncompressedSize
    || fallbackInfo.uncompressedSize <= 0) {
    throw new Error('.solobook: stored M4B fallback is required');
  }
  const fallbackArchiveEntry = await archive.get('assets/book/audio.m4b', {
    signal, type: 'audio/mp4', verify: false
  });
  let parsedFallback;
  try {
    parsedFallback = await parseM4b(fallbackArchiveEntry.blob);
  } catch {
    throw new Error('.solobook: M4B fallback is invalid');
  }
  const sourceChapters = bookJson.chapters;
  const sourceHasBounds = sourceChapters.every((chapter) => chapter.startSec != null && chapter.endSec != null);
  const parsedChapters = parsedFallback.chapters || [];
  const fallbackChaptersMatch = parsedChapters.length === 0
    ? sourceHasBounds
    : parsedChapters.length === sourceChapters.length
      && sourceChapters.every((chapter, index) => sameChapterTitle(chapter.title, parsedChapters[index].title));
  if (!fallbackChaptersMatch) throw new Error('.solobook: M4B chapter metadata does not match book.json');
  if (bookJson.durationSec && parsedFallback.durationSec) {
    const tolerance = Math.max(2, parsedFallback.durationSec * 0.02);
    if (Math.abs(bookJson.durationSec - parsedFallback.durationSec) > tolerance) {
      throw new Error('.solobook: M4B duration does not match book.json');
    }
  }

  let chapterFiles = [];
  let chapters = [];
  let durationSec = parsedFallback.durationSec || bookJson.durationSec || 0;
  const supportsMp3 = typeof Audio === 'function' && new Audio().canPlayType('audio/mpeg') !== '';
  let chapterAssetsValid = supportsMp3 && !rawBookJson.partial && rawBookJson.chapters.length > 0;
  const seenPaths = new Set();
  const hashStartedAt = performance.now();
  if (chapterAssetsValid) {
    try {
      let progressBase = 0;
      const totalBytes = rawBookJson.chapters.reduce((sum, chapter) => sum + (chapter.audio_bytes || 0), 0);
      for (const [index, sourceChapter] of rawBookJson.chapters.entries()) {
        if (signal?.aborted) throw new DOMException('Import cancelled', 'AbortError');
        const path = sourceChapter.audio;
        if (typeof path !== 'string' || !/^assets\/book\/audio\/[0-9A-Za-z._-]+\.mp3$/.test(path)
          || seenPaths.has(path) || !sourceChapter.audio_sha256
          || !Number.isSafeInteger(sourceChapter.audio_bytes) || sourceChapter.audio_bytes <= 0
          || !Number.isSafeInteger(sourceChapter.duration_ms) || sourceChapter.duration_ms <= 0) {
          throw new Error('chapter audio metadata is incomplete');
        }
        seenPaths.add(path);
        const entry = await archive.get(path, { signal, type: 'audio/mpeg', verify: false });
        if (!entry || entry.size !== sourceChapter.audio_bytes) throw new Error(`chapter audio is missing: ${path}`);
        const audioFile = entry.blob;
        const chapterDigest = globalThis.sha256.create();
        await verifyStoredCrc(audioFile, entry.crc32, {
          signal,
          onChunk: (chunk) => chapterDigest.update(chunk),
          onProgress: (done) => onProgress?.(progressBase + done, totalBytes)
        });
        const digest = chapterDigest.hex();
        if (digest !== sourceChapter.audio_sha256.toLowerCase()) throw new Error(`chapter audio hash differs: ${path}`);
        progressBase += audioFile.size;
        chapterFiles.push({
          name: `${String(index + 1).padStart(4, '0')}.mp3`,
          file: audioFile,
          sha256: digest
        });
      }
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      chapterAssetsValid = false;
      chapterFiles = [];
      chapters = [];
    }
  }
  reportMeasure(onMeasure, 'solobookChapterHashMs', hashStartedAt);

  if (chapterAssetsValid && chapterFiles.length === rawBookJson.chapters.length) {
    const timeline = sourceHasBounds ? sourceChapters : parsedChapters;
    chapters = timeline.map((chapter, index) => ({
      title: sourceChapters[index].title,
      chapterId: sourceChapters[index].chapterId,
      startSec: chapter.startSec,
      endSec: chapter.endSec
    }));
    chapters = assignChapterIds(normalizeChapters(chapters, durationSec), { keepExisting: true });
    const title = bookJson.title || file.name.replace(/\.solobook$/i, '');
    const author = bookJson.author || '';
    const sourceMetadata = sourceMetadataSha256(rawBookJson);
    const identity = {
      title, author, chapters, durationSec,
      schema: bookJson.schema,
      revision: bookJson.revision,
      sourceMetadataSha256: sourceMetadata
    };
    if (onStatus) onStatus('Writing chapter audio to browser storage…');
    const publishStartedAt = performance.now();
    try {
      const complete = await publishChapterBook({
        bookId: bookJson.id,
        revision: bookJson.revision,
        chapterFiles,
        bookJson: rawBookJson,
        identity,
        meta: {
          bookId: bookJson.id,
          revision: bookJson.revision,
          title,
          author,
          schema: bookJson.schema,
          sourceMetadataSha256: sourceMetadata,
          chapters,
          durationSec,
          importedAt: Date.now(),
          complete: true
        },
        onProgress,
        onPublished,
        onMeasure,
        signal
      });
      return { ...complete, bookId: bookJson.id, revision: bookJson.revision, title, author, chapters, durationSec };
    } catch (error) {
      if (error?.name === 'QuotaExceededError') throw new Error('Not enough browser storage space');
      throw error;
    } finally {
      reportMeasure(onMeasure, 'publishChapterTotalMs', publishStartedAt);
    }
  }

  const fallback = await archive.get('assets/book/audio.m4b', { signal, type: 'audio/mp4' });
  if (!fallback || fallback.size <= 0) {
    throw new Error('.solobook: chapter MP3s are invalid and the M4B fallback is missing');
  }
  const fallbackFile = namedBlob(fallback.blob, 'fallback.m4b', 'audio/mp4');
  const manifestFile = namedBlob(manifestEntry.blob, 'book.json', 'application/json');
  if (onStatus) onStatus('Using the M4B fallback…');
  return importAudioFiles([fallbackFile, manifestFile], options);
}

async function importAudioFiles(files, { onStatus, onProgress, onPublished, onMeasure, signal } = {}) {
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
