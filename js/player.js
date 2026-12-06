export class Player {
  constructor() {
    this.url = null;
    this.chapters = [];
    this._sleepTimer = null;
    this._sleepInterval = null;
    this._listeners = new Map();
    this.generation = 0;
    this.audio = this._createAudio();
  }

  _createAudio() {
    const audio = new Audio();
    const generation = this.generation;
    audio.preload = 'metadata';
    const active = () => this.audio === audio && this.generation === generation;
    audio.addEventListener('timeupdate', () => { if (active()) this._emit('time'); });
    audio.addEventListener('play', () => { if (active()) this._emit('state'); });
    audio.addEventListener('pause', () => { if (active()) this._emit('state'); });
    audio.addEventListener('ended', () => { if (active()) this._emit('ended'); });
    audio.addEventListener('loadedmetadata', () => { if (active()) this._emit('loaded'); });
    audio.addEventListener('error', () => {
      if (active()) this._emit('error', { error: audio.error });
    });
    return audio;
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
    this.audio = this._createAudio();
    this.url = URL.createObjectURL(file);
    this.audio.src = this.url;
    this.audio.load();
    return this.generation;
  }

  unload() {
    this.generation += 1;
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
