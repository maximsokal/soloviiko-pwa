// Validates the optional book.json sidecar produced by Audiobook Maker.
// It is untrusted input: ids become OPFS path segments and revision strings
// become directory names, so both are restricted here.
const REVISION = /^[A-Za-z0-9._-]{1,64}$/;
const BOOK_ID = /^[0-9a-f]{32}$/i;
const SCHEMA = 'soloviiko.audiobook.v1';
const SHA256 = /^[0-9a-f]{64}$/i;

function str(value, label, { required = false, max = 4096 } = {}) {
  if (value == null) {
    if (required) throw new Error(`book.json: ${label} обов'язкове`);
    return undefined;
  }
  if (typeof value !== 'string') throw new Error(`book.json: ${label} має бути рядком`);
  const text = value.trim();
  if (!text) {
    if (required) throw new Error(`book.json: ${label} не може бути порожнім`);
    return undefined;
  }
  if (text.length > max) throw new Error(`book.json: ${label} задовге`);
  return text;
}

export function validateBookJson(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('book.json: очікується об’єкт');

  let id;
  if (raw.id != null) {
    id = str(raw.id, 'id', { required: true, max: 64 });
    if (!BOOK_ID.test(id)) throw new Error('book.json: id має бути 32-символьним hex');
    id = id.toLowerCase();
  }

  let revision;
  if (raw.revision != null) {
    revision = str(raw.revision, 'revision', { required: true, max: 64 });
    if (!REVISION.test(revision) || revision === '.' || revision === '..') {
      throw new Error('book.json: невалідна revision');
    }
  }

  const schema = raw.schema == null ? undefined : str(raw.schema, 'schema', { required: true, max: 200 });
  if (schema && schema !== SCHEMA) throw new Error(`book.json: невідома schema ${schema}`);
  if (schema === SCHEMA) {
    if (!id) throw new Error('book.json: id обов’язкове для soloviiko.audiobook.v1');
    if (!revision || !/^\d+$/.test(revision) || Number(revision) < 1) {
      throw new Error('book.json: revision має бути додатним цілим рядком');
    }
  }

  let durationSec;
  if (raw.durationSec != null) {
    if (typeof raw.durationSec !== 'number') throw new Error('book.json: durationSec має бути числом');
    durationSec = raw.durationSec;
  }
  if (durationSec !== undefined && (!Number.isFinite(durationSec) || durationSec <= 0)) {
    throw new Error('book.json: невалідна durationSec');
  }
  if (raw.partial != null && typeof raw.partial !== 'boolean') {
    throw new Error('book.json: partial має бути логічним значенням');
  }

  const chapters = [];
  if (raw.chapters != null) {
    if (!Array.isArray(raw.chapters)) throw new Error('book.json: chapters має бути масивом');
    if (raw.chapters.length > 10000) throw new Error('book.json: забагато глав');
    const ids = new Set();
    let previousStart = -1;
    let previousEnd = -1;
    let boundedCount = 0;
    for (const [index, entry] of raw.chapters.entries()) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`book.json: глава ${index + 1} має бути об’єктом`);
      const title = str(entry.title, `глава ${index + 1}: title`) || '';
      let text;
      if (entry.text != null) {
        if (typeof entry.text !== 'string' || entry.text.length > 10_000_000) {
          throw new Error(`book.json: глава ${index + 1}: невалідний text`);
        }
        text = entry.text;
      }
      const chapterId = entry.id == null ? undefined : str(entry.id, `глава ${index + 1}: id`, { required: true, max: 200 });
      if (schema === SCHEMA && !chapterId) throw new Error(`book.json: глава ${index + 1}: id обов’язкове`);
      if (chapterId != null) {
        if (ids.has(chapterId)) throw new Error(`book.json: повторюваний id глави: ${chapterId}`);
        ids.add(chapterId);
      }

      if (schema === SCHEMA && !title) throw new Error(`book.json: глава ${index + 1}: title обов’язкове`);
      if (entry.audio != null) str(entry.audio, `глава ${index + 1}: audio`, { required: true, max: 4096 });
      for (const hashField of ['audio_sha256', 'text_sha256']) {
        if (entry[hashField] != null && (typeof entry[hashField] !== 'string' || !SHA256.test(entry[hashField]))) {
          throw new Error(`book.json: глава ${index + 1}: невалідна ${hashField}`);
        }
      }
      for (const numberField of ['audio_bytes', 'duration_ms']) {
        if (entry[numberField] != null && (!Number.isSafeInteger(entry[numberField]) || entry[numberField] <= 0)) {
          throw new Error(`book.json: глава ${index + 1}: невалідне ${numberField}`);
        }
      }

      const startRaw = entry.startSec ?? entry.start;
      const endRaw = entry.endSec ?? entry.end;
      let startSec;
      let endSec;
      const hasStart = startRaw != null;
      const hasEnd = endRaw != null;
      if (hasStart !== hasEnd) throw new Error(`book.json: глава ${index + 1}: часові межі мають бути задані парою`);
      if (hasStart) {
        if (typeof startRaw !== 'number' || !Number.isFinite(startRaw) || startRaw < 0) {
          throw new Error(`book.json: глава ${index + 1}: невалідний початок`);
        }
        if (typeof endRaw !== 'number' || !Number.isFinite(endRaw) || endRaw <= startRaw) {
          throw new Error(`book.json: глава ${index + 1}: невалідний кінець`);
        }
        startSec = startRaw;
        endSec = endRaw;
        if (startSec < previousStart) throw new Error('book.json: глави не впорядковані за початком');
        if (startSec < previousEnd) throw new Error('book.json: часові межі глав перекриваються');
        if (durationSec !== undefined && (startSec > durationSec || endSec > durationSec)) {
          throw new Error(`book.json: межі глави ${index + 1} поза тривалістю`);
        }
        previousStart = startSec;
        previousEnd = endSec;
        boundedCount += 1;
      }
      chapters.push({ title, text, chapterId, startSec, endSec });
    }
    if (boundedCount > 0 && boundedCount !== chapters.length) {
      throw new Error('book.json: часові межі мають бути для кожної глави або жодної');
    }
    if (schema === SCHEMA && chapters.length === 0) throw new Error('book.json: немає глав');
  }

  return {
    title: str(raw.title, 'title'),
    author: str(raw.author, 'author') || str(raw.creator, 'creator'),
    language: str(raw.language, 'language', { max: 35 }),
    schema,
    id,
    revision,
    durationSec,
    chapters
  };
}
