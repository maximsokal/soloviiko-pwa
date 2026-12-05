export class Player {
  constructor() {
    this.audio = new Audio();
    this.audio.preload = 'metadata';
    this.url = null;
    this.chapters = [];
    this._sleepTimer = null;
    this._sleepInterval = null;
    this._listeners = new Map();
    this.audio.addEventListener('timeupdate', () => this._emit('time'));
    this.audio.addEventListener('play', () => this._emit('state'));
    this.audio.addEventListener('pause', () => this._emit('state'));
    this.audio.addEventListener('ended', () => this._emit('ended'));
    this.audio.addEventListener('loadedmetadata', () => this._emit('loaded'));
    this.audio.addEventListener('error', () => this._emit('error', { error: this.audio.error }));
  }

  on(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(handler);
    return () => this._listeners.get(type).delete(handler);
  }

  _emit(type, detail) {
    for (const handler of this._listeners.get(type) || []) handler(detail);
  }

  load(file, chapters) {
    this.unload();
    this.chapters = chapters || [];
    this.url = URL.createObjectURL(file);
    this.audio.src = this.url;
    this.audio.load();
  }

  unload() {
    this.cancelSleepTimer();
    this.audio.pause();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.audio.removeAttribute('src');
    this.audio.load();
  }

  play() { return this.audio.play(); }
  pause() { this.audio.pause(); }

  seekTo(timeSec) {
    const duration = this.duration;
    this.audio.currentTime = Math.min(Math.max(0, timeSec), duration ? duration - 0.1 : timeSec);
  }

  seekBy(deltaSec) { this.seekTo(this.currentTime + deltaSec); }

  setRate(rate) { this.audio.playbackRate = Number(rate) || 1; }

  get currentTime() { return this.audio.currentTime || 0; }
  get duration() { return Number.isFinite(this.audio.duration) ? this.audio.duration : 0; }
  get paused() { return this.audio.paused; }
  get rate() { return this.audio.playbackRate; }

  chapterIndexAt(timeSec) {
    if (!this.chapters.length) return -1;
    let index = 0;
    for (let i = 0; i < this.chapters.length; i += 1) {
      if (this.chapters[i].startSec <= timeSec) index = i;
      else break;
    }
    return index;
  }

  startSleepTimer(minutes, onExpire) {
    this.cancelSleepTimer();
    if (!minutes) return;
    const expiresAt = Date.now() + minutes * 60000;
    this._sleepTimer = setTimeout(() => {
      this.pause();
      this.cancelSleepTimer();
      if (onExpire) onExpire();
    }, minutes * 60000);
    this._sleepInterval = setInterval(() => {
      this._emit('sleep', { remainingSec: Math.max(0, Math.round((expiresAt - Date.now()) / 1000)) });
    }, 1000);
    this._emit('sleep', { remainingSec: minutes * 60 });
  }

  cancelSleepTimer() {
    if (this._sleepTimer) clearTimeout(this._sleepTimer);
    if (this._sleepInterval) clearInterval(this._sleepInterval);
    this._sleepTimer = null;
    this._sleepInterval = null;
  }
}
