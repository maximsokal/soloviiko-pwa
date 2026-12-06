import * as db from './db.js';
import * as opfs from './opfs.js';
import { importFiles } from './import.js';
import { parseM4b } from './m4b.js';
import { Player } from './player.js';
import { assignChapterIds, chapterAt, normalizeChapters } from './chapters.js';
import { shouldSave, resolveRestore, makeProgressRecord } from './progress.js';
import { hashFile } from './hash.js';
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
  directList: $('#direct-list'),
  directHeading: $('#direct-heading'),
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
  directBooks: [],
  current: null,
  chapters: [],
  chapterIndex: -1,
  lastSaved: 0,
  lastPositionState: 0,
  directFile: null,
  loadToken: 0
};

const player = new Player();
let installPrompt = null;
let persistenceAsked = false;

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
  const migration = await opfs.migrateLegacyRoot({ onStatus: (text) => { ui.importStatus.textContent = text; } });
  if (migration && migration.conflicts.length) {
    toast(`Міграція сховища: ${migration.conflicts.length} конфлікт(ів) залишено без змін`, true);
  }
  ui.importStatus.textContent = '';
  await opfs.reconcileCatalog((complete) => db.reconcileOpfs(complete));
}

function bookMetaText(book) {
  const chapterCount = (book.chapters || []).length;
  const revision = book.direct ? 'прямий доступ' : `ревізія ${book.revision}`;
  return `${book.author || 'Без автора'} · ${chapterCount} глав · ${fmt(book.durationSec)} · ${revision}`;
}

function button(text, onClick) {
  const node = document.createElement('button');
  node.className = 'btn';
  node.type = 'button';
  node.textContent = text;
  node.addEventListener('click', () => onClick().catch((error) => toast(error.message, true)));
  return node;
}

function listItem(book, actions) {
  const li = document.createElement('li');
  const info = document.createElement('div');
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = book.title;
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = bookMetaText(book);
  info.append(title, meta);
  const controls = document.createElement('div');
  controls.append(...actions);
  li.append(info, controls);
  return li;
}

async function refreshLibrary() {
  const all = (await db.listBooks()).filter((book) => book.complete !== false);
  all.sort((a, b) => (b.importedAt || 0) - (a.importedAt || 0));
  state.books = all.filter((book) => !book.direct);
  state.directBooks = all.filter((book) => book.direct);

  ui.bookList.replaceChildren();
  for (const book of state.books) {
    ui.bookList.append(listItem(book, [
      button('Відкрити', () => openBook(book)),
      button('Видалити ревізію', () => removeRevision(book)),
      button('Видалити книгу повністю', () => removeBookCompletely(book))
    ]));
  }
  ui.directList.replaceChildren();
  for (const book of state.directBooks) {
    ui.directList.append(listItem(book, [
      button('Відкрити', () => openDirect(book)),
      button('Видалити', () => removeBookCompletely(book))
    ]));
  }
  ui.directHeading.hidden = state.directBooks.length === 0;
  ui.empty.hidden = all.length > 0;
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
  ui.storage.textContent = `Використано ${used} МіБ із ${quota} МіБ${persisted ? ' · постійне сховище' : ''}`;
}

// Asked once, in a user-visible context (after a successful import). A refusal
// never blocks importing or playback; it only changes the warning text.
async function ensurePersistence() {
  if (persistenceAsked || !navigator.storage || !navigator.storage.persist) return;
  persistenceAsked = true;
  try {
    if (await navigator.storage.persisted()) return;
    const granted = await navigator.storage.persist();
    toast(
      granted
        ? 'Сховище захищене від автоматичного очищення'
        : 'Браузер не надав постійне сховище: дані можуть бути очищені. Ручне очищення даних сайту все одно видалить їх.',
      !granted
    );
  } catch {
    // Persistence is best effort.
  }
}

async function removeRevision(book) {
  if (!confirm(`Видалити ревізію ${book.revision} книги «${book.title}»? Інші ревізії, прогрес і доступ до файлу залишаться.`)) return;
  await opfs.removeBook(book.bookId, book.revision, {
    onRemoved: async () => {
      await db.deleteBook(book.bookId, book.revision);
      await db.deleteProgressForRevision(book.bookId, book.revision);
      const remaining = (await db.listBooks()).filter((entry) => entry.bookId === book.bookId);
      if (!remaining.length) {
        await db.deleteProgressForBook(book.bookId);
        await db.deleteHandle(book.bookId);
      }
    }
  });
  if (state.current && state.current.bookId === book.bookId && state.current.revision === book.revision) showLibrary();
  await refreshLibrary();
  await updateStorageInfo();
}

async function removeBookCompletely(book) {
  const label = book.direct ? `доступ до файлу «${book.title}»` : `всі ревізії книги «${book.title}», прогрес і доступ до файлу`;
  if (!confirm(`Видалити повністю: ${label}?`)) return;
  if (book.direct) {
    await db.deleteBook(book.bookId, book.revision);
    await db.deleteProgressForBook(book.bookId);
    await db.deleteHandle(book.bookId);
  } else {
    await opfs.removeAllBookRevisions(book.bookId, {
      onRemoved: async () => {
        const entries = (await db.listBooks()).filter((entry) => entry.bookId === book.bookId && !entry.direct);
        for (const entry of entries) await db.deleteBook(book.bookId, entry.revision);
        await db.deleteProgressForBook(book.bookId);
        await db.deleteHandle(book.bookId);
      }
    });
  }
  if (state.current && state.current.bookId === book.bookId) showLibrary();
  await refreshLibrary();
  await updateStorageInfo();
}

function applyRestore(restore, token, generation) {
  if (!restore || token !== state.loadToken || generation !== player.generation) return;
  player.seekTo(restore.positionSec);
  if (!restore.revisionMatched) toast('Позицію відновлено з іншої ревізії; зміст або озвучення могли змінитися.', true);
  else if (restore.mode === 'fraction') toast('Позицію відновлено за часткою глави');
  else if (restore.mode === 'absolute') toast('Позицію відновлено за абсолютним часом зі старого запису');
  else toast(`Продовжено з ${fmt(restore.positionSec)}`);
}

function scheduleRestore(restore, token, generation) {
  if (!restore) return;
  const audio = player.audio;
  const apply = () => applyRestore(restore, token, generation);
  if (audio.readyState >= 1) apply();
  else audio.addEventListener('loadedmetadata', apply, { once: true });
}

async function openBook(book) {
  const token = ++state.loadToken;
  const chapterFiles = book.audioKind === 'chapters'
    ? await opfs.readChapterFiles(book.bookId, book.revision, book.audioFiles)
    : null;
  const file = chapterFiles ? null : await opfs.readBookFile(book.bookId, book.revision);
  if (token !== state.loadToken) return;
  const chapters = book.chapters || [];
  // Read progress before loading audio: loadedmetadata can fire while the
  // IndexedDB read is still pending, and a late listener would miss it.
  const progressList = await db.listProgressForBook(book.bookId);
  if (token !== state.loadToken) return;
  const restore = resolveRestore(progressList, chapters, book.revision);
  state.current = book;
  state.chapters = chapters;
  state.chapterIndex = -1;
  state.lastSaved = 0;
  const generation = chapterFiles
    ? player.loadChapters(chapterFiles, chapters)
    : player.load(file, chapters);
  showPlayer();
  ui.title.textContent = book.title;
  ui.author.textContent = book.author || '';
  renderChapters();
  scheduleRestore(restore, token, generation);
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

async function playDirect(file, handle, { expectedBookId, loadToken } = {}) {
  const token = loadToken ?? ++state.loadToken;
  ui.importStatus.textContent = 'Перевірка файлу…';
  try {
    const parsed = await parseM4b(file);
    if (token !== state.loadToken) return;
    const sha256 = await hashFile(file);
    if (token !== state.loadToken) return;
    const bookId = `direct:${sha256}`;
    if (expectedBookId && expectedBookId !== bookId) {
      toast('Файл змінено: відкрито як іншу книгу. Прогрес попередньої книги збережено.', true);
    }
    let chapters = normalizeChapters(parsed.chapters, parsed.durationSec);
    if (!chapters.length) chapters = [{ title: parsed.title || file.name, startSec: 0, endSec: Math.max(parsed.durationSec, 0.001) }];
    chapters = assignChapterIds(chapters);
    const book = {
      bookId,
      revision: '0',
      title: parsed.title || file.name.replace(/\.m4b$/i, ''),
      author: parsed.artist || '',
      chapters,
      durationSec: parsed.durationSec,
      size: file.size,
      sha256,
      direct: true,
      complete: true,
      importedAt: Date.now()
    };
    const progressList = await db.listProgressForBook(bookId);
    if (token !== state.loadToken) return;
    const restore = resolveRestore(progressList, chapters, '0');
    state.current = book;
    state.directFile = file;
    state.chapters = chapters;
    state.chapterIndex = -1;
    state.lastSaved = 0;
    const generation = player.load(file, chapters);
    showPlayer();
    ui.title.textContent = book.title;
    ui.author.textContent = book.author || '';
    renderChapters();
    await db.putBook(book);
    if (token !== state.loadToken) return;
    if (handle) await db.putHandle(bookId, handle);
    if (token !== state.loadToken) return;
    scheduleRestore(restore, token, generation);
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
  } finally {
    if (token === state.loadToken) ui.importStatus.textContent = '';
  }
}

async function openDirect(book) {
  const token = ++state.loadToken;
  const record = await db.getHandle(book.bookId);
  if (token !== state.loadToken) return;
  if (!record || !record.handle) {
    toast('Файл недоступний: виберіть книгу повторно. Прогрес збережено.', true);
    return;
  }
  const handle = record.handle;
  let permission = handle.queryPermission ? await handle.queryPermission({ mode: 'read' }) : 'granted';
  if (token !== state.loadToken) return;
  if (permission !== 'granted' && handle.requestPermission) {
    permission = await handle.requestPermission({ mode: 'read' });
  }
  if (token !== state.loadToken) return;
  if (permission !== 'granted') {
    toast('Немає дозволу на файл. Прогрес збережено.', true);
    return;
  }
  try {
    const file = await handle.getFile();
    if (token !== state.loadToken) return;
    await playDirect(file, handle, { expectedBookId: book.bookId, loadToken: token });
  } catch {
    toast('Файл переміщено, змінено або видалено. Прогрес збережено; виберіть книгу повторно.', true);
  }
}

function showPlayer() {
  ui.library.hidden = true;
  ui.player.hidden = false;
}

function showLibrary() {
  state.loadToken += 1;
  player.unload();
  clearMediaSession();
  state.current = null;
  state.chapters = [];
  state.chapterIndex = -1;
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
  await db.putProgress(makeProgressRecord({
    bookId: state.current.bookId,
    revision: state.current.revision,
    chapter,
    chapterIndex: index,
    positionSec: player.currentTime,
    bookDurationSec: player.duration,
    now
  }));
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
        onProgress: (done, total) => { ui.importStatus.textContent = `Запис ${Math.round((done / total) * 100)}%`; },
        onMeasure: (name, durationMs) => {
          if (typeof window.__soloviiko?.onMeasure === 'function') window.__soloviiko.onMeasure(name, durationMs);
        },
        onPublished: (book) => db.putBook(book)
      });
      ui.importStatus.textContent = `Імпортовано: ${meta.title}`;
      ui.fileInput.value = '';
      await refreshLibrary();
      await updateStorageInfo();
      await ensurePersistence();
    } catch (error) {
      ui.importStatus.textContent = '';
      toast(error.message, true);
    }
  });

  ui.directBtn.addEventListener('click', async () => {
    const token = ++state.loadToken;
    try {
      if (window.showOpenFilePicker) {
        const [handle] = await window.showOpenFilePicker({
          types: [{ description: 'M4B', accept: { 'audio/mp4': ['.m4b'] } }]
        });
        if (token !== state.loadToken) return;
        if (!handle) return;
        if (handle.requestPermission) {
          const permission = await handle.requestPermission({ mode: 'read' });
          if (token !== state.loadToken) return;
          if (permission !== 'granted') throw new Error('Доступ до файлу не надано');
        }
        const file = await handle.getFile();
        if (token === state.loadToken) await playDirect(file, handle, { loadToken: token });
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
      await playDirect(file, null, { loadToken: ++state.loadToken });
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
    window.__soloviiko = { player, state, db, opfs, importFiles, hashFile };
  }
}

init();
