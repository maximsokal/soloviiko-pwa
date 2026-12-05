export function setupMediaSession({ title, artist, artwork, onPlay, onPause, onSeekBackward, onSeekForward, onSeekTo, onPrev, onNext }) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: title || 'Soloviiko',
    artist: artist || '',
    artwork: artwork || []
  });
  const handlers = {
    play: onPlay,
    pause: onPause,
    seekbackward: onSeekBackward,
    seekforward: onSeekForward,
    seekto: onSeekTo,
    previoustrack: onPrev,
    nexttrack: onNext
  };
  for (const [action, handler] of Object.entries(handlers)) {
    if (!handler) continue;
    try {
      navigator.mediaSession.setActionHandler(action, (details) => handler(details));
    } catch {
      // Action not supported by this browser.
    }
  }
}

export function updatePosition({ duration, position, rate }) {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  if (!duration || !Number.isFinite(duration) || position > duration) return;
  try {
    navigator.mediaSession.setPositionState({
      duration,
      playbackRate: rate || 1,
      position: Math.max(0, position)
    });
  } catch {
    // Ignore invalid intermediate states.
  }
}

export function setPlaybackState(state) {
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = state;
}

export function clearMediaSession() {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = null;
  navigator.mediaSession.playbackState = 'none';
}
