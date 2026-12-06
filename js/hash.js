const CHUNK = 4 * 1024 * 1024;

// Streaming SHA-256 over a File/Blob: memory stays bounded to CHUNK even for a
// multi-hour audiobook. crypto.subtle.digest has no streaming input, so the
// vetted js-sha256 implementation is used instead of a hand-written algorithm.
export async function hashFile(file, { onProgress, signal } = {}) {
  if (!globalThis.sha256) throw new Error('SHA-256 бібліотека не завантажена');
  const hash = globalThis.sha256.create();
  for (let offset = 0; offset < file.size; offset += CHUNK) {
    if (signal && signal.aborted) throw new DOMException('Імпорт скасовано', 'AbortError');
    const end = Math.min(offset + CHUNK, file.size);
    hash.update(new Uint8Array(await file.slice(offset, end).arrayBuffer()));
    if (onProgress) onProgress(end, file.size);
  }
  return hash.hex();
}
