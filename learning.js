(() => {
  const storageKey = "moya-volna:feedback:v1";
  const month = 30 * 24 * 60 * 60 * 1000;
  let history = [];
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || "[]");
    if (Array.isArray(saved)) history = saved;
  } catch {
    // Continue with feedback from this session if storage is unavailable.
  }

  let pending = new Map();
  let active;
  let player;
  let sessionId;
  let sessionNumber = 0;

  function record(value) {
    history = [...history, { uri: active.uri, artists: active.artists, genres: active.genres, session: sessionId, value, time: Date.now() }]
      .filter((entry) => Date.now() - entry.time < 3 * month)
      .slice(-300);
    try {
      localStorage.setItem(storageKey, JSON.stringify(history));
    } catch {
      // The current Spotify session can still use the signal.
    }
    active.recorded = true;
  }

  function finish(skipped = false) {
    if (skipped && active && !active.recorded && (active.heard > 0 || (active.position <= 500 && active.wasPlaying))) {
      const isEarly = active.heard <= Math.min(12000, active.duration * 0.18);
      const nearEnd = active.position >= active.duration * 0.9;
      if (isEarly && !nearEnd && !active.uncertain) {
        record(active.heard <= 5000 ? -1 : -0.55);
      }
    }
    active = undefined;
  }

  function start(uri) {
    finish();
    const track = pending.get(uri);
    pending.delete(uri);
    active = track ? {
      ...track, time: performance.now(), heard: 0, position: 0,
      wasPlaying: player.isPlaying()
    } : undefined;
  }

  function sample() {
    if (!active || active.recorded || player.data?.item?.uri !== active.uri) return;
    const time = performance.now();
    const position = player.getProgress();
    const playing = player.isPlaying();
    if (!Number.isFinite(position)) return;
    const advance = position - active.position;
    const elapsed = time - active.time;
    const continuous = advance >= 0 && advance <= elapsed + 550 && elapsed <= 2500;
    if (active.wasPlaying && continuous) {
      active.heard += Math.min(advance, elapsed);
    } else if (advance < -550 || advance > elapsed + 550 || elapsed > 2500) {
      active.uncertain = true;
    }
    active.position = position;
    active.time = time;
    active.wasPlaying = playing;

    const threshold = Math.min(90000, active.duration * 0.65);
    if (active.heard >= threshold) record(1);
  }

  globalThis.moyaVolnaLearning = {
    startSession() {
      finish();
      pending.clear();
      sessionId = Date.now() + ":" + ++sessionNumber;
    },
    endSession() {
      finish();
      pending.clear();
      sessionId = undefined;
    },
    finishCurrent(reason) {
      sample();
      finish(reason === "skip");
    },
    prepare(first, rest) {
      pending = new Map([first, ...rest]
        .filter((track) => track.duration_ms > 0)
        .map((track) => [track.uri, {
          uri: track.uri,
          duration: track.duration_ms,
          artists: (track.artists || []).map((artist) => artist.id).filter(Boolean),
          genres: track.waveGenres || []
        }]));
    },
    confirm(uri) {
      if (pending.has(uri) && player?.data?.item?.uri === uri) start(uri);
    },
    cancel(uris) {
      for (const uri of uris) pending.delete(uri);
    },
    profile() {
      const artists = new Map();
      const genres = new Map();
      const skipped = new Set();
      const latest = new Map();
      for (const entry of history) {
        const age = Date.now() - entry.time;
        if (age < 0 || age > 3 * month || !Array.isArray(entry.artists)) continue;
        const track = latest.get(entry.uri) || { positive: null, skip: null, sessions: new Set() };
        if (entry.value > 0) {
          track.positive = entry;
          track.skip = null;
          track.sessions.clear();
        } else if (entry.value < 0 && age < month) {
          track.skip = entry;
          if (entry.session) track.sessions.add(entry.session);
        }
        latest.set(entry.uri, track);
      }
      for (const [uri, track] of latest) {
        const currentSkip = sessionId && track.skip?.session === sessionId;
        const repeatedSkip = track.sessions.size >= 2;
        const entry = currentSkip || repeatedSkip ? track.skip : track.positive;
        if (!entry) continue;
        if (entry === track.skip) skipped.add(uri);
        const value = entry.value * 0.5 ** ((Date.now() - entry.time) / month);
        entry.artists.forEach((id, rank) => {
          artists.set(id, (artists.get(id) || 0) + value / (1 + rank));
        });
        if (Array.isArray(entry.genres)) {
          for (const genre of entry.genres) {
            genres.set(genre, (genres.get(genre) || 0) + value / Math.sqrt(entry.genres.length));
          }
        }
      }
      return { artists, genres, skipped };
    }
  };

  function init() {
    player = globalThis.Spicetify?.Player;
    if (!player?.addEventListener) {
      setTimeout(init, 500);
      return;
    }
    player.addEventListener("songchange", (event) => {
      const uri = event?.data?.item?.uri || player.data?.item?.uri;
      if (uri !== active?.uri || pending.has(uri)) start(uri);
    });
    player.addEventListener("onplaypause", sample);
    setInterval(sample, 500);
  }
  init();
})();
