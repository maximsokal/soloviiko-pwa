const DB_NAME = 'soloviiko-pwa';
const DB_VERSION = 1;
let dbPromise = null;

export function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('progress')) {
          const store = db.createObjectStore('progress', { keyPath: 'key' });
          store.createIndex('byBook', 'bookId');
        }
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('handles')) db.createObjectStore('handles', { keyPath: 'bookId' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return dbPromise;
}

async function request(storeName, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result;
    try {
      result = fn(store);
    } catch (error) {
      tx.abort();
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(result && typeof result === 'object' && '__value' in result ? result.__value : result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Транзакція скасована'));
  });
}

function wrap(requestObject) {
  const holder = { __value: undefined };
  requestObject.onsuccess = () => { holder.__value = requestObject.result; };
  return holder;
}

export function bookKey(bookId, revision) {
  return `${bookId}:${revision}`;
}

export function putBook(book) {
  return request('books', 'readwrite', (store) => store.put({ ...book, key: bookKey(book.bookId, book.revision) }));
}

export function getBook(bookId, revision) {
  return request('books', 'readonly', (store) => wrap(store.get(bookKey(bookId, revision))));
}

export function listBooks() {
  return request('books', 'readonly', (store) => wrap(store.getAll()));
}

export function deleteBook(bookId, revision) {
  return request('books', 'readwrite', (store) => store.delete(bookKey(bookId, revision)));
}

export function putProgress(progress) {
  const record = { ...progress, key: `${progress.bookId}:${progress.revision}:${progress.chapterId}` };
  return request('progress', 'readwrite', (store) => store.put(record));
}

export function getProgress(bookId, revision, chapterId) {
  return request('progress', 'readonly', (store) => wrap(store.get(`${bookId}:${revision}:${chapterId}`)));
}

export function listProgressForBook(bookId) {
  return request('progress', 'readonly', (store) => wrap(store.index('byBook').getAll(bookId)));
}

export function deleteProgressForRevision(bookId, revision) {
  return request('progress', 'readwrite', (store) => {
    const index = store.index('byBook');
    const cursorRequest = index.openCursor(bookId);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      if (cursor.value.revision === revision) cursor.delete();
      cursor.continue();
    };
  });
}

export function deleteProgressForBook(bookId) {
  return request('progress', 'readwrite', (store) => {
    const index = store.index('byBook');
    const cursorRequest = index.openCursor(bookId);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
  });
}

export function getSetting(key, fallback = null) {
  return request('settings', 'readonly', (store) => wrap(store.get(key))).then((row) => (row ? row.value : fallback));
}

export function setSetting(key, value) {
  return request('settings', 'readwrite', (store) => store.put({ key, value }));
}

export function putHandle(bookId, handle) {
  return request('handles', 'readwrite', (store) => store.put({ bookId, handle }));
}

export function getHandle(bookId) {
  return request('handles', 'readonly', (store) => wrap(store.get(bookId)));
}

export function deleteHandle(bookId) {
  return request('handles', 'readwrite', (store) => store.delete(bookId));
}

// Reconciles the OPFS book directories with the IndexedDB catalog.
// completeBooks: metadata read from every complete.json (see opfs.listCompleteBooks).
export async function reconcileOpfs(completeBooks) {
  const all = await listBooks();
  const catalog = all.filter((book) => !book.direct);
  const byKey = new Map(catalog.map((book) => [book.key, book]));
  const completeKeys = new Set(completeBooks.map((book) => bookKey(book.bookId, book.revision)));
  const added = [];
  const incomplete = [];
  for (const book of completeBooks) {
    const key = bookKey(book.bookId, book.revision);
    if (!byKey.has(key)) {
      await putBook({ ...book, complete: true });
      added.push(key);
    } else if (!byKey.get(key).complete) {
      await putBook({ ...byKey.get(key), complete: true });
    }
  }
  for (const book of catalog) {
    if (!completeKeys.has(book.key)) {
      await putBook({ ...book, complete: false });
      incomplete.push(book.key);
    }
  }
  return { added, incomplete };
}
