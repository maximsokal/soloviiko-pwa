export function normalizeTitle(title) {
  return String(title || '').replace(/\s+/g, ' ').trim();
}

// Chapter ids survive reordering because they are derived from titles, not from
// positions. Duplicate titles get an occurrence suffix (#2, #3...).
export function assignChapterIds(chapters) {
  const seen = new Map();
  return chapters.map((chapter, index) => {
    const base = normalizeTitle(chapter.title) || `Глава ${index + 1}`;
    const occurrence = (seen.get(base) || 0) + 1;
    seen.set(base, occurrence);
    return { ...chapter, index, chapterId: occurrence === 1 ? base : `${base}#${occurrence}` };
  });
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
