export function normalizeTitle(title) {
  return String(title || '').replace(/\s+/g, ' ').trim();
}

function uniqueId(base, used) {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  const match = base.match(/^(.*)#(\d+)$/);
  const stem = match ? match[1] : base;
  let suffix = match ? Number(match[2]) + 1 : 2;
  let id = `${stem}#${suffix}`;
  while (used.has(id)) {
    suffix += 1;
    id = `${stem}#${suffix}`;
  }
  used.add(id);
  return id;
}

// Chapter ids survive reordering because they are derived from titles (or kept
// from the source), not from positions. Duplicate titles get an occurrence
// suffix (#2, #3...). Source ids are preserved verbatim when keepExisting is set.
export function assignChapterIds(chapters, { keepExisting = false } = {}) {
  const used = new Set();
  if (keepExisting) {
    for (const chapter of chapters) {
      if (chapter.chapterId == null) continue;
      const id = String(chapter.chapterId).trim();
      if (!id) throw new Error('chapterId не може бути порожнім');
      if (used.has(id)) throw new Error(`Повторюваний chapterId: ${id}`);
      used.add(id);
    }
  }
  const seen = new Map();
  return chapters.map((chapter, index) => {
    let chapterId;
    if (keepExisting && chapter.chapterId != null) {
      chapterId = String(chapter.chapterId).trim();
    } else {
      const base = normalizeTitle(chapter.title) || `Глава ${index + 1}`;
      const occurrence = (seen.get(base) || 0) + 1;
      seen.set(base, occurrence);
      chapterId = uniqueId(occurrence === 1 ? base : `${base}#${occurrence}`, used);
    }
    return { ...chapter, index, chapterId };
  });
}

// Validates monotonic, non-overlapping chapter bounds and fills missing ends.
// Duration 0/unknown skips the upper-bound checks (metadata is the authority).
export function normalizeChapters(chapters, durationSec = 0) {
  if (!Array.isArray(chapters)) throw new Error('Глави: очікується масив');
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  for (let index = 1; index < chapters.length; index += 1) {
    const previous = Number(chapters[index - 1]?.startSec);
    const current = Number(chapters[index]?.startSec);
    if (Number.isFinite(previous) && Number.isFinite(current) && current < previous) {
      throw new Error('Глави: порядок початків не монотонний');
    }
  }
  const result = [];
  for (let index = 0; index < chapters.length; index += 1) {
    const raw = chapters[index] || {};
    const start = raw.startSec;
    if (typeof start !== 'number' || !Number.isFinite(start) || start < 0) {
      throw new Error(`Глава ${index + 1}: невалідний початок`);
    }
    if (duration && start > duration) throw new Error(`Глава ${index + 1}: початок поза тривалістю`);
    const hasEnd = raw.endSec != null;
    let end;
    if (hasEnd) {
      end = raw.endSec;
      if (typeof end !== 'number' || !Number.isFinite(end) || end <= start) {
        throw new Error(`Глава ${index + 1}: невалідний кінець`);
      }
    } else if (index + 1 < chapters.length) {
      end = chapters[index + 1]?.startSec;
      if (typeof end !== 'number' || !Number.isFinite(end) || end <= start) {
        throw new Error(`Глава ${index + 1}: невалідна наступна межа`);
      }
    } else if (duration) {
      end = duration;
    } else {
      throw new Error(`Глава ${index + 1}: кінець невідомий без тривалості`);
    }
    if (duration && end > duration) throw new Error(`Глава ${index + 1}: кінець поза тривалістю`);
    if (index + 1 < chapters.length) {
      const nextStart = Number(chapters[index + 1]?.startSec);
      if (Number.isFinite(nextStart) && end > nextStart) throw new Error('Глави: межі перекриваються');
    }
    result.push({ ...raw, startSec: start, endSec: end });
  }
  return result;
}

export function chapterAt(timeSec, chapters) {
  if (!chapters.length) return -1;
  let low = 0;
  let high = chapters.length - 1;
  let found = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (chapters[mid].startSec <= timeSec) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

export function chapterById(chapterId, chapters) {
  return chapters.findIndex((chapter) => chapter.chapterId === chapterId);
}

export function clampToChapter(positionSec, chapter) {
  if (!chapter) return Math.max(0, positionSec);
  const max = Math.max(chapter.startSec, chapter.endSec - 0.25);
  return Math.min(Math.max(positionSec, chapter.startSec), max);
}
