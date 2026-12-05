import * as db from './db.js';
import * as opfs from './opfs.js';
import { importFiles } from './import.js';
import { parseM4b } from './m4b.js';
import { Player } from './player.js';
import { assignChapterIds, chapterAt, clampToChapter } from './chapters.js';
import { shouldSave, resolveRestore, clampPosition } from './progress.js';
import { setupMediaSession, updatePosition, setPlaybackState, clearMediaSession } from './media-session.js';

const $ = (selector) => document.querySelector(selector);

const ui = {
  library: $('#library-view'),
  player: $('#player-view'),
  fileInput: $('#file-input'),
  directInput: $('#direct-input'),
  directBtn: $('#direct-btn'),
  installBtn: $('#install-btn'),
  storage: $('#storage-info'),
  importStatus: $('#import-status'),
  bookList: $('#book-list'),
  empty: $('#empty'),
  back: $('#back-btn'),
  title: $('#book-title'),
  author: $('#book-author'),
  seek: $('#seek'),
  pos: $('#pos'),
  dur: $('#dur'),
  play: $('#play'),
  back15: $('#back15'),
  fwd30: $('#fwd30'),
  chapterPrev: $('#chapter-prev'),
  chapterNext: $('#chapter-next'),
  rate: $('#rate'),
  sleep: $('#sleep'),
  sleepStatus: $('#sleep-status'),
  chapters: $('#chapter-list'),
  theme: $('#theme-toggle'),
  toast: $('#toast')
};

const state = {
  books: [],
  current: null,
  chapters: [],
  chapterIndex: -1,
  lastSaved: 0,
  lastPositionState: 0,
  directFile: null
};

const player = new Player();
let installPrompt = null;

function fmt(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function toast(message, error = false) {
  ui.toast.textContent = message;
  ui.toast.className = error ? 'error show' : 'show';
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { ui.toast.className = ''; }, error ? 6000 : 3000);
}

async function reconcile() {
  if (!navigator.storage || !navigator.storage.getDirectory) return;
  const complete = await opfs.listCompleteBooks();
  await db.reconcileOpfs(complete);
  await opfs.cleanupTmp();
}

async function refreshLibrary() {
  const books = (await db.listBooks()).filter((book) => book.complete !== false);
  books.sort((a, b) => (b.importedAt || 0) - (a.importedAt || 0));
  state.books = books;
  ui.bookList.replaceChildren();
  ui.empty.hidden = books.length > 0;
  for (const book of books) {
    const li = document.createElement('li');
    const info = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = book.title;
    const meta = document.createElement('div');
    meta.className = 'meta';
    const chapterCount = (book.chapters || []).length;
    meta.textContent = `${book.author || 'Без автора'} · ${chapterCount} глав · ${fmt(book.durationSec)} · ревізія ${book.revision}`;
    info.append(title, meta);
    const actions = document.createElement('div');
    const open = document.createElement('button');
    open.className = 'btn';
    open.type = 'button';
    open.textContent = 'Відкрити';
    open.addEventListener('click', () => openBook(book).catch((error) => toast(error.message, true)));
    const remove = document.createElement('button');
    remove.className = 'btn';
    remove.type = 'button';
    remove.textContent = 'Видалити';
    remove.addEventListener('click', () => removeBook(book).catch((error) => toast(error.message, true)));
    actions.append(open, remove);
    li.append(info, actions);
    ui.bookList.append(li);
  }
}

async function updateStorageInfo() {
  if (!navigator.storage || !navigator.storage.estimate) {
    ui.storage.textContent = 'Storage Manager API недоступний';
    return;
  }
  const estimate = await navigator.storage.estimate();
  const used = ((estimate.usage || 0) / 1024 / 1024).toFixed(1);
  const quota = ((estimate.quota || 0) / 1024 / 1024).toFixed(0);
  const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
  ui.storage.textContent = `Використано ${used} МБ із ${quota} МБ${persisted ? ' · постійне сховище' : ''}`;
}

async function removeBook(book) {
  if (!confirm(`Видалити «${book.title}»? Прогрес буде втрачено.`)) return;
  await opfs.removeBook(book.bookId, book.revision);
  await db.deleteBook(book.bookId, book.revision);
  await db.deleteProgressForBook(book.bookId);
  await db.deleteHandle(book.bookId);
  await refreshLibrary();
  await updateStorageInfo();
}

async function openBook(book) {
  const file = await opfs.readBookFile(book.bookId, book.revision);
  state.current = book;
  state.chapters = book.chapters || [];
  state.chapterIndex = -1;
  state.lastSaved = 0;
  player.load(file, state.chapters);
  showPlayer();
  ui.title.textContent = book.title;
  ui.author.textContent = book.author || '';
  renderChapters();
  const progressList = await db.listProgressForBook(book.bookId);
  const restore = resolveRestore(progressList, state.chapters, book.revision);
  if (restore) {
    player.audio.addEventListener('loadedmetadata', () => {
      player.seekTo(restore.positionSec);
      toast(`Продовжено з ${fmt(restore.positionSec)}`);
    }, { once: true });
  }
  setupMediaSession({
    title: book.title,
    artist: book.author,
    onPlay: () => player.play(),
    onPause: () => player.pause(),
    onSeekBackward: (details) => player.seekBy(-(details?.seekOffset || 15)),
    onSeekForward: (details) => player.seekBy(details?.seekOffset || 30),
    onSeekTo: (details) => player.seekTo(details.seekTime),
    onPrev: () => goChapter(-1),
    onNext: () => goChapter(1)
  });
}

async function playDirect(file, handle) {
  const parsed = await parseM4b(file);
  const chapters = assignChapterIds(parsed.chapters);
  const bookId = `direct:${file.name}:${file.size}`;
  const book = {
    bookId, revision: '0', title: parsed.title || file.name.replace(/\.m4b$/i, ''),
    author: parsed.artist || '', chapters, durationSec: parsed.durationSec, direct: true
  };
  state.current = book;
  state.directFile = file;
  state.chapters = chapters;
  state.chapterIndex = -1;
  player.load(file, chapters);
  showPlayer();
  ui.title.textContent = book.title;
  ui.author.textContent = book.author || '';
  renderChapters();
  if (handle) await db.putHandle(bookId, handle);
  const progressList = await db.listProgressForBook(bookId);
  const restore = resolveRestore(progressList, chapters, '0');
  if (restore) {
    player.audio.addEventListener('loadedmetadata', () => player.seekTo(restore.positionSec), { once: true });
  }
  setupMediaSession({
    title: book.title,
    artist: book.author,
    onPlay: () => player.play(),
    onPause: () => player.pause(),
    onSeekBackward: () => player.seekBy(-15),
    onSeekForward: () => player.seekBy(30),
    onSeekTo: (details) => player.seekTo(details.seekTime),
    onPrev: () => goChapter(-1),
    onNext: () => goChapter(1)
  });
}

function showPlayer() {
  ui.library.hidden = true;
  ui.player.hidden = false;
}

function showLibrary() {
  player.unload();
  clearMediaSession();
  state.current = null;
  state.chapters = [];
  ui.player.hidden = true;
  ui.library.hidden = false;
  refreshLibrary().catch(() => {});
  updateStorageInfo().catch(() => {});
}

function renderChapters() {
  ui.chapters.replaceChildren();
  state.chapters.forEach((chapter, index) => {
    const li = document.createElement('li');
    li.dataset.index = String(index);
    const title = document.createElement('span');
    title.textContent = `${index + 1}. ${chapter.title}`;
    const duration = document.createElement('span');
    duration.className = 'd';
    duration.textContent = fmt(chapter.endSec - chapter.startSec);
    li.append(title, duration);
    li.addEventListener('click', () => {
      player.seekTo(chapter.startSec);
      if (player.paused) player.play().catch(() => {});
    });
    ui.chapters.append(li);
  });
}

function highlightChapter(index) {
  if (index === state.chapterIndex) return;
  state.chapterIndex = index;
  for (const li of ui.chapters.children) {
    li.classList.toggle('active', Number(li.dataset.index) === index);
  }
}

function goChapter(delta) {
  const current = state.chapterIndex < 0 ? chapterAt(player.currentTime, state.chapters) : state.chapterIndex;
  const next = Math.min(Math.max(current + delta, 0), state.chapters.length - 1);
  if (next >= 0) player.seekTo(state.chapters[next].startSec);
}

async function saveProgress(force = false) {
  if (!state.current) return;
  const now = Date.now();
  if (!force && !shouldSave(state.lastSaved, now)) return;
  state.lastSaved = now;
  const index = chapterAt(player.currentTime, state.chapters);
  const chapter = state.chapters[index];
  if (!chapter) return;
  await db.putProgress({
    bookId: state.current.bookId,
    revision: state.current.revision,
    chapterId: chapter.chapterId,
    chapterIndex: index,
    positionSec: player.currentTime,
    durationSec: player.duration,
    updatedAt: now
  });
}

function onTime() {
  const duration = player.duration;
  const position = player.currentTime;
  ui.pos.textContent = fmt(position);
  ui.dur.textContent = fmt(duration);
  if (document.activeElement !== ui.seek && duration) {
    ui.seek.value = String((position / duration) * 100);
  }
  highlightChapter(chapterAt(position, state.chapters));
  saveProgress().catch(() => {});
  const now = Date.now();
  if (now - state.lastPositionState > 1000) {
    state.lastPositionState = now;
    updatePosition({ duration, position, rate: player.rate });
  }
}

function bindUi() {
  ui.fileInput.addEventListener('change', async () => {
    const files = ui.fileInput.files;
    if (!files || !files.length) return;
    ui.importStatus.textContent = 'Імпорт…';
    try {
      const meta = await importFiles(files, {
        onStatus: (text) => { ui.importStatus.textContent = text; },
        onProgress: (done, total) => { ui.importStatus.textContent = `Запис ${Math.round((done / total) * 100)}%`; }
      });
      await db.putBook(meta);
      ui.importStatus.textContent = `Імпортовано: ${meta.title}`;
      ui.fileInput.value = '';
      await refreshLibrary();
      await updateStorageInfo();
    } catch (error) {
      ui.importStatus.textContent = '';
      toast(error.message, true);
    }
  });

  ui.directBtn.addEventListener('click', async () => {
    try {
      if (window.showOpenFilePicker) {
        const [handle] = await window.showOpenFilePicker({
          types: [{ description: 'M4B', accept: { 'audio/mp4': ['.m4b'] } }]
        });
        if (!handle) return;
        if (handle.requestPermission) {
          const permission = await handle.requestPermission({ mode: 'read' });
          if (permission !== 'granted') throw new Error('Доступ до файлу не надано');
        }
        await playDirect(await handle.getFile(), handle);
      } else {
        ui.directInput.click();
      }
    } catch (error) {
      if (error.name !== 'AbortError') toast(error.message, true);
    }
  });

  ui.directInput.addEventListener('change', async () => {
    const file = ui.directInput.files[0];
    if (!file) return;
    try {
      await playDirect(file, null);
    } catch (error) {
      toast(error.message, true);
    }
  });

  ui.back.addEventListener('click', showLibrary);
  ui.play.addEventListener('click', () => {
    if (player.paused) player.play().catch((error) => toast(error.message, true));
    else player.pause();
  });
  ui.back15.addEventListener('click', () => player.seekBy(-15));
  ui.fwd30.addEventListener('click', () => player.seekBy(30));
  ui.chapterPrev.addEventListener('click', () => goChapter(-1));
  ui.chapterNext.addEventListener('click', () => goChapter(1));
  ui.seek.addEventListener('input', () => {
    if (player.duration) player.seekTo((Number(ui.seek.value) / 100) * player.duration);
  });
  ui.rate.addEventListener('change', () => {
    player.setRate(ui.rate.value);
    db.setSetting('rate', ui.rate.value).catch(() => {});
  });
  ui.sleep.addEventListener('change', () => {
    const minutes = Number(ui.sleep.value);
    if (!minutes) {
      player.cancelSleepTimer();
      ui.sleepStatus.textContent = '';
      return;
    }
    player.startSleepTimer(minutes, () => toast('Таймер сну: відтворення зупинено'));
  });
  ui.theme.addEventListener('click', async () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    await db.setSetting('theme', next);
  });
  ui.installBtn.addEventListener('click', async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    ui.installBtn.hidden = true;
  });

  player.on('time', onTime);
  player.on('state', () => {
    ui.play.textContent = player.paused ? '▶' : '⏸';
    setPlaybackState(player.paused ? 'paused' : 'playing');
    if (player.paused) saveProgress(true).catch(() => {});
  });
  player.on('sleep', ({ remainingSec }) => {
    ui.sleepStatus.textContent = remainingSec ? `Залишилось ${fmt(remainingSec)}` : '';
  });
  player.on('ended', () => saveProgress(true).catch(() => {}));
  player.on('loaded', () => {
    ui.dur.textContent = fmt(player.duration);
    updatePosition({ duration: player.duration, position: player.currentTime, rate: player.rate });
  });
  player.on('error', () => toast('Не вдалося відтворити файл', true));

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installPrompt = event;
    ui.installBtn.hidden = false;
  });
  window.addEventListener('pagehide', () => { saveProgress(true).catch(() => {}); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveProgress(true).catch(() => {});
  });
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.register('./sw.js');
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) {
          toast('Доступне оновлення. Перезапустіть застосунок.');
        }
      });
    });
  } catch (error) {
    console.warn('SW registration failed', error);
  }
}

async function init() {
  applyTheme(await db.getSetting('theme', 'dark'));
  const rate = await db.getSetting('rate', '1');
  ui.rate.value = rate;
  player.setRate(rate);
  bindUi();
  try {
    await reconcile();
  } catch (error) {
    toast(`Сховище недоступне: ${error.message}`, true);
  }
  await refreshLibrary().catch(() => {});
  await updateStorageInfo().catch(() => {});
  registerServiceWorker();
  if (new URLSearchParams(location.search).has('test')) {
    window.__soloviiko = { player, state, db, opfs };
  }
}

init();
