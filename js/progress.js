import { clampToChapter } from './chapters.js';

export function clampPosition(positionSec, durationSec) {
  const max = Math.max(0, (durationSec || 0) - 0.25);
  if (!Number.isFinite(positionSec)) return 0;
  return Math.min(Math.max(0, positionSec), max);
}

export function shouldSave(lastSavedAt, now = Date.now(), intervalMs = 5000) {
  return now - lastSavedAt >= intervalMs;
}

export function pickLatest(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return (a.updatedAt || 0) >= (b.updatedAt || 0) ? a : b;
}

// Restores by chapterId, never by chapter index: after a reorder the same
// chapter is found even when its position changed.
export function resolveRestore(progressList, chapters, revision) {
  const sorted = [...(progressList || [])].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const progress of sorted) {
    const index = chapters.findIndex((chapter) => chapter.chapterId === progress.chapterId);
    if (index < 0) continue;
    return {
      chapterIndex: index,
      positionSec: clampToChapter(progress.positionSec, chapters[index]),
      revisionMatched: progress.revision === revision
    };
  }
  return null;
}
