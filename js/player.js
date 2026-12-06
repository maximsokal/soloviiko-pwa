export class Player {
  constructor() {
    this.url = null;
    this.chapterFiles = null;
    this.segmentIndex = -1;
    this.segmentToken = 0;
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
    audio.addEventListener('ended', () => { if (active()) this._onEnded(); });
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
    this.chapterFiles = null;
    this.audio = this._createAudio();
    this.url = URL.createObjectURL(file);
    this.audio.src = this.url;
    this.audio.load();
    return this.generation;
  }

  loadChapters(files, chapters) {
    if (!Array.isArray(files) || !files.length || files.length !== chapters?.length) {
      throw new Error('Chapter audio files do not match the chapter list');
    }
    this.unload();
    this.chapters = chapters;
    this.chapterFiles = files;
    this.segmentIndex = -1;
    this.audio = this._createAudio();
    this._activateChapter(0, 0, false);
    return this.generation;
  }

  _activateChapter(index, localTime, autoplay) {
    const file = this.chapterFiles?.[index];
    if (!file) return;
    const generation = this.generation;
    const token = ++this.segmentToken;
    const audio = this.audio;
    audio.pause();
    if (this.url) URL.revokeObjectURL(this.url);
    const mediaFile = file.type === 'audio/mpeg' ? file : file.slice(0, file.size, 'audio/mpeg');
    this.url = URL.createObjectURL(mediaFile);
    this.segmentIndex = index;
    audio.src = this.url;
    audio.load();
    const applySeek = () => {
      if (generation !== this.generation || token !== this.segmentToken || audio !== this.audio) return;
      const chapter = this.chapters[index];
      const segmentDuration = Math.max(0, chapter.endSec - chapter.startSec);
      audio.currentTime = Math.min(Math.max(0, localTime), Math.max(0, segmentDuration - 0.05));
      if (autoplay) audio.play().catch((error) => this._emit('error', { error }));
    };
    if (audio.readyState >= 1) applySeek();
    else audio.addEventListener('loadedmetadata', applySeek, { once: true });
  }

  _onEnded() {
    if (!this.chapterFiles) {
      this._emit('ended');
      return;
    }
    const next = this.segmentIndex + 1;
    if (next < this.chapterFiles.length) this._activateChapter(next, 0, true);
    else this._emit('ended');
  }

  unload() {
    this.generation += 1;
    this.segmentToken += 1;
    this.cancelSleepTimer();
    this.audio.pause();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.chapterFiles = null;
    this.segmentIndex = -1;
    this.audio.removeAttribute('src');
    this.audio.load();
  }

  play() { return this.audio.play(); }
  pause() { this.audio.pause(); }

  seekTo(timeSec) {
    const duration = this.duration;
    const position = Math.min(Math.max(0, timeSec), duration ? duration - 0.1 : timeSec);
    if (!this.chapterFiles) {
      this.audio.currentTime = position;
      return;
    }
    const index = this.chapterIndexAt(position);
    if (index < 0) return;
    const localTime = Math.max(0, position - this.chapters[index].startSec);
    if (index !== this.segmentIndex) {
      this._activateChapter(index, localTime, !this.audio.paused);
    } else if (this.audio.readyState >= 1) {
      this.audio.currentTime = localTime;
    } else {
      const generation = this.generation;
      const token = this.segmentToken;
      const audio = this.audio;
      audio.addEventListener('loadedmetadata', () => {
        if (generation === this.generation && token === this.segmentToken && audio === this.audio) {
          audio.currentTime = localTime;
        }
      }, { once: true });
    }
  }

  seekBy(deltaSec) { this.seekTo(this.currentTime + deltaSec); }

  setRate(rate) { this.audio.playbackRate = Number(rate) || 1; }

  get currentTime() {
    if (this.chapterFiles && this.segmentIndex >= 0) {
      const chapter = this.chapters[this.segmentIndex];
      return Math.min(chapter.startSec + (this.audio.currentTime || 0), chapter.endSec);
    }
    return this.audio.currentTime || 0;
  }
  get duration() {
    if (this.chapterFiles && this.chapters.length) return this.chapters[this.chapters.length - 1].endSec;
    return Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
  }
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
