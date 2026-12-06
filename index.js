const waveApi = (route) => Spicetify.CosmosAsync.get("https://api.spotify.com/v1/" + route);
const waveTrack = (track) => /^spotify:track:[a-zA-Z0-9]{22}$/.test(track?.uri);
const waveTrackKey = (track) => {
  const clean = (value) => (value || "").trim().toLowerCase();
  return clean(track.artists?.[0]?.name) + "|" + clean(track.name);
};

function waveArtistId(artist) {
  return artist?.id || artist?.uri?.split(":")[2];
}

function normalizeWaveTrack(track) {
  const artists = track.artists?.items || track.artists || [];
  const album = track.album || track.albumOfTrack;
  return {
    ...track,
    artists: artists.map((artist) => ({
      id: waveArtistId(artist),
      name: artist.name || artist.profile?.name
    })),
    album: { images: [...(album?.images || []), ...(album?.coverArt?.sources || [])] },
    duration_ms: track.duration_ms ?? track.duration?.milliseconds ?? track.duration?.totalMilliseconds ?? track.trackDuration?.totalMilliseconds,
    is_playable: track.is_playable ?? track.isPlayable ?? track.playability?.playable
  };
}

async function nativeWaveArtistTracks(artist) {
  const graph = Spicetify.GraphQL;
  if (!graph?.Request) return [];
  const definition = graph.Definitions?.queryArtistOverview || {
    name: "queryArtistOverview",
    operation: "query",
    sha256Hash: "eafb1620d783ece118e72fbfede2b0064483e029d3c1aafafa1c2de0e25a89e7",
    value: null
  };
  const response = await graph.Request(definition, {
    uri: "spotify:artist:" + artist.id,
    locale: Spicetify.Locale?.getLocale?.() || "en",
    includePrerelease: false
  });
  const items = response?.data?.artistUnion?.discography?.topTracks?.items;
  if (!Array.isArray(items)) return [];
  return items.map(({ track }) => track).filter(waveTrack).map((track) => {
    const normalized = normalizeWaveTrack(track);
    if (!normalized.artists.length) normalized.artists = [artist];
    return normalized;
  });
}

async function nativeWaveSearch(filter) {
  const graph = Spicetify.GraphQL;
  if (!graph?.Request) throw new Error("Spotify catalog search unavailable");

  const definition = graph.Definitions?.searchTracks || {
    name: "searchTracks",
    operation: "query",
    sha256Hash: "b02683192a98dde7966b5e6655a79eeb62713eab703eda9902c932818dd52751",
    value: null
  };
  const searchTerm = filter.replace(/(?:artist|genre):"([^"]+)"/g, "$1");
  const response = await graph.Request(definition, {
    searchTerm, offset: 0, limit: 10, includePreReleases: false,
    includeAlbumPreReleases: false, includeAuthors: false,
    includeAudiobooks: false, includeEpisodeContentRatingsV2: false
  });
  const items = response?.data?.searchV2?.tracksV2?.items;
  if (!Array.isArray(items)) throw new Error("Invalid Spotify catalog response");
  return items.map(({ item }) => item?.data).filter(waveTrack).map(normalizeWaveTrack);
}

async function latestWaveLikes() {
  const library = Spicetify.Platform?.LibraryAPI;
  if (library?.getTracks) {
    try {
      const result = await library.getTracks({ offset: 0, limit: 100, sort: { field: "ADDED_AT", order: "DESC" } });
      if (Array.isArray(result?.items) && (result.items.length || result.totalLength === 0)) {
        return result.items.slice(0, 100).filter(waveTrack).map(normalizeWaveTrack);
      }
    } catch {
      // Older client versions can use the paginated Spotify API instead.
    }
  }

  const first = await waveApi("me/tracks?limit=50&offset=0");
  if (!Array.isArray(first?.items)) throw new Error("Spotify не вернул любимые треки.");
  let entries = first.items.slice(0, 50);
  if (first.next || first.total > 50) {
    const second = await waveApi("me/tracks?limit=50&offset=50");
    entries = entries.concat(second.items.slice(0, 50));
  }
  return entries.map((entry) => entry.track).filter(waveTrack).map(normalizeWaveTrack);
}

const waveMoods = { "": "Любое", sad: "Грустное", positive: "Весёлое", calm: "Спокойное", energetic: "Драйвовое" };
const waveActivities = { "": "Любое занятие", road: "В дороге", work: "Работаю", workout: "Тренируюсь", gaming: "Играю", sleep: "Засыпаю", chill: "Чилю" };
const waveLanguages = { "": "Любой", foreign: "Иностранный", russian: "Русский" };
const waveSettingsKey = "moya-volna:settings:v1";

function loadWaveSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(waveSettingsKey) || "{}");
    return {
      mood: Object.hasOwn(waveMoods, saved?.mood) ? saved.mood : "",
      activity: Object.hasOwn(waveActivities, saved?.activity) ? saved.activity : Object.hasOwn(waveActivities, saved?.mood) ? saved.mood : "",
      language: Object.hasOwn(waveLanguages, saved?.language) ? saved.language : ""
    };
  } catch {
    return { mood: "", activity: "", language: "" };
  }
}

async function buildWave(previous = [], mode = "personal", settings = {}) {
  const hasFilters = Boolean(settings.mood || settings.activity || settings.language);
  const presetQueries = hasFilters ? waveFilterQueries(settings) : [];
  const feedback = globalThis.moyaVolnaLearning?.profile();
  const affinity = (id) => feedback?.artists.get(id) || 0;
  const artistBias = (id) => Math.tanh(affinity(id) / 2);
  const likedOnly = mode === "liked";
  const [recent, liked, top, topArtists] = await Promise.allSettled([
    likedOnly ? null : waveApi("me/player/recently-played?limit=50"),
    latestWaveLikes(),
    likedOnly ? null : waveApi("me/top/tracks?time_range=short_term&limit=30"),
    likedOnly ? null : waveApi("me/top/artists?time_range=short_term&limit=20")
  ]);
  const likedTracks = liked.value || [];
  if (likedOnly && !likedTracks.length) {
    throw new Error(liked.status === "rejected"
      ? "Spotify не дал доступ к любимым трекам. Попробуй ещё раз."
      : "Для этой волны добавь хотя бы один трек в «Любимые треки».");
  }
  if ([recent, liked, top, topArtists].every((source) => source.status === "rejected")) {
    throw new Error("Spotify не дал доступ к истории и медиатеке. Попробуй обновить подборку позже.");
  }

  const signals = [
    { tracks: likedTracks, weight: 5 },
    { tracks: recent.value?.items?.map((entry) => entry.track) || [], weight: 5 },
    { tracks: top.value?.items || [], weight: 3 }
  ];
  const artists = new Map();
  const genres = new Map();
  const known = new Set();
  for (const { tracks, weight } of signals) {
    tracks.forEach((track, rank) => {
      if (!waveTrack(track)) return;
      known.add(track.uri);
      known.add(waveTrackKey(track));
      track.artists?.forEach((artist, credit) => {
        if (!artist.id || !artist.name) return;
        const score = weight / ((1 + rank / 12) * (1 + credit));
        artists.set(artist.id, { ...artist, score: (artists.get(artist.id)?.score || 0) + score });
      });
    });
  }
  (topArtists.value?.items || []).forEach((artist, rank) => {
    if (!artist.id || !artist.name) return;
    const score = 3 / (1 + rank / 6);
    artists.set(artist.id, { ...artist, score: (artists.get(artist.id)?.score || 0) + score });
    for (const genre of artist.genres || []) genres.set(genre, (genres.get(genre) || 0) + score);
  });
  const seeds = [...artists.values()]
    .map((artist) => ({ ...artist, score: artist.score * (1 + 0.75 * artistBias(artist.id)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 7);
  if (!seeds.length && !likedTracks.length && !presetQueries.length) throw new Error("Послушай несколько треков или добавь музыку в «Любимые треки», затем обнови подборку.");

  const queries = seeds.map((artist) => ({
    filter: 'artist:"' + artist.name.replace(/"/g, "") + '"',
    artist,
    reason: "Из каталога " + artist.name,
    weight: 2 + artist.score / seeds[0].score
  }));
  [...genres.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).forEach(([genre]) => {
    queries.push({ filter: 'genre:"' + genre.replace(/"/g, "") + '"', reason: "По жанру " + genre, weight: 2.4 });
  });

  queries.push(...presetQueries);
  const pool = new Map();
  const previousKeys = new Set(previous.map(waveTrackKey));
  function scoreCandidate(track, rank, query) {
    if (!waveTrack(track) || track.is_playable === false || track.restrictions?.reason) return;
    if (query.artist && !track.artists?.some((artist) => artist.id === query.artist.id)) return;
    const key = waveTrackKey(track);
    if (known.has(track.uri) || known.has(key) || feedback?.skipped.has(track.uri)) return;
    const preference = artistBias(track.artists?.[0]?.id) * 2;
    const repetitionPenalty = previousKeys.has(key) ? 2 : 0;
    const score = query.weight + preference + 1 / (1 + rank / 4) + Math.random() * 0.9 - repetitionPenalty;
    const previousCandidate = pool.get(key);
    const matches = {
      waveMoodMatch: query.mood || previousCandidate?.waveMoodMatch,
      waveActivityMatch: query.activity || previousCandidate?.waveActivityMatch
    };
    if (!previousCandidate || previousCandidate.score < score) {
      pool.set(key, { ...track, score, reason: query.reason, ...matches });
    } else {
      Object.assign(previousCandidate, matches);
    }
  }

  const results = await Promise.allSettled(queries.map(async (query) => {
    const data = await waveApi("search?type=track&limit=10&q=" + encodeURIComponent(query.filter));
    if (!Array.isArray(data?.tracks?.items)) throw new Error("Invalid Spotify search response");
    data.tracks.items.forEach((track, rank) => scoreCandidate(track, rank, query));
  }));
  let nativeSearchResults = [];
  if (presetQueries.length && pool.size < 8) {
    const fallbackQueries = presetQueries.slice(0, 7);
    nativeSearchResults = await Promise.allSettled(fallbackQueries.map(async (query) => {
      const tracks = await nativeWaveSearch(query.filter);
      tracks.forEach((track, rank) => scoreCandidate(track, rank, query));
    }));
  }
  async function addNativeCandidates() {
    await Promise.allSettled(queries.filter((query) => query.artist).map(async (query) => {
      const tracks = await nativeWaveArtistTracks(query.artist);
      tracks.forEach((track, rank) => scoreCandidate(track, rank, query));
    }));
  }

  async function rankCandidates() {
    const candidates = [...pool.values()].sort((a, b) => b.score - a.score);
    return hasFilters ? filterWaveCandidates(candidates, settings) : candidates;
  }

  const usedNative = pool.size < 8;
  if (usedNative) await addNativeCandidates();
  let ranked = await rankCandidates();
  if (settings.language && ranked.length < 6 && !usedNative && seeds.length) {
    await addNativeCandidates();
    ranked = await rankCandidates();
  }
  const tracks = [];
  const artistCounts = new Map();
  while (ranked.length && tracks.length < 24) {
    const lead = (track) => track?.artists?.[0]?.id;
    const lastArtist = lead(tracks.at(-1));
    const hasRoom = (track) => (artistCounts.get(lead(track)) || 0) < 4;
    const varied = ranked.findIndex((track) => lead(track) !== lastArtist && hasRoom(track));
    const next = varied === -1 ? ranked.findIndex(hasRoom) : varied;
    if (next === -1) break;
    const [track] = ranked.splice(next, 1);
    artistCounts.set(lead(track), (artistCounts.get(lead(track)) || 0) + 1);
    tracks.push(track);
  }
  const fromLibrary = !hasFilters && !tracks.length && likedTracks.length > 0;
  if (fromLibrary) {
    const saved = new Map();
    for (const track of likedTracks) {
      if (track.is_playable === false || feedback?.skipped.has(track.uri)) continue;
      const key = waveTrackKey(track);
      if (!saved.has(key)) saved.set(key, { ...track, reason: "Из любимых треков" });
    }
    tracks.push(...[...saved.values()].sort((a, b) => {
      const priority = (track) => artistBias(track.artists[0]?.id) - (previousKeys.has(waveTrackKey(track)) ? 1 : 0);
      return priority(b) - priority(a);
    }).slice(0, 24));
  }
  if (!tracks.length) {
    const searches = [...results, ...nativeSearchResults];
    throw new Error(!pool.size && searches.length && searches.every((result) => result.status === "rejected")
      ? "Поиск Spotify недоступен. Попробуй обновить подборку позже."
      : hasFilters ? "Под эти настройки не нашлось треков. Попробуй изменить настроение, занятие или язык." : "Для этой волны не нашлось доступных треков.");
  }
  const sourceNames = ["история", "любимые треки", "топ-треки", "топ-исполнители"];
  const sources = [recent, liked, top, topArtists];
  const missing = sourceNames.filter((_, index) => sources[index].status === "rejected");
  let summary = likedOnly || fromLibrary ? "Учтено любимых треков: " + likedTracks.length + "." : "";
  if (fromLibrary) summary += " В подборке треки из медиатеки. Новых вариантов в каталоге не нашлось.";
  if (missing.length) summary += (summary ? " " : "") + "Недоступные источники — " + missing.join(", ") + ".";
  return { tracks: tracks.map((track) => ({ ...track, waveAffinity: artistBias(track.artists?.[0]?.id) })), summary };
}

function waveArtworkUrls(item, preferSmall = false) {
  const sources = [
    item?.metadata?.image_xlarge_url,
    item?.metadata?.image_large_url,
    item?.metadata?.image_url,
    ...(item?.images || []),
    ...(item?.album?.images || []),
    ...(item?.albumOfTrack?.coverArt?.sources || [])
  ];
  if (preferSmall) sources.reverse();
  const urls = new Set();
  for (const image of sources) {
    const artwork = typeof image === "string" ? image : image?.url || image?.uri;
    if (typeof artwork !== "string") continue;
    const id = /^spotify:image:([a-f0-9]+)$/i.exec(artwork)?.[1];
    const url = id ? "https://i.scdn.co/image/" + id : artwork;
    const source = /^https:\/\/(i\.scdn\.co|image-cdn(?:-[a-z0-9]+)?\.spotifycdn\.com)(\/image\/[a-f0-9]+)$/i.exec(url);
    if (!source) continue;
    urls.add(url);
    const fallback = source[1].toLowerCase() === "i.scdn.co" ? "image-cdn-ak.spotifycdn.com" : "i.scdn.co";
    urls.add("https://" + fallback + source[2]);
    if (urls.size >= 4) break;
  }
  return [...urls].slice(0, 4);
}

function WaveCover({ urls, large = false }) {
  const { createElement: h, useState } = Spicetify.React;
  const [index, setIndex] = useState(0);
  const css = large ? "wave-now-cover" : "wave-cover";
  const alt = large ? "Обложка текущего трека" : "";
  return urls[index]
    ? h("img", { key: urls[index], className: css, src: urls[index], alt, loading: large ? "eager" : "lazy",
      onError: () => setIndex((current) => Math.max(current, index + 1)) })
    : h("span", { className: css + " wave-cover-missing", "aria-hidden": true }, "♪");
}

function waveArtworkColor(url) {
  if (!url) return Promise.resolve(null);
  return new Promise((resolve) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onerror = () => resolve(null);
    image.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 24;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(image, 0, 0, 24, 24);
        const { data } = ctx.getImageData(0, 0, 24, 24);
        const buckets = new Map();
        for (let i = 0; i < data.length; i += 4) {
          const rgb = [data[i], data[i + 1], data[i + 2]];
          if (data[i + 3] < 128) continue;
          const key = rgb.map((channel) => channel >> 5).join(",");
          const bucket = buckets.get(key) || { rgb: [0, 0, 0], n: 0, weight: 0 };
          bucket.n++;
          bucket.weight += 0.25 + (Math.max(...rgb) - Math.min(...rgb)) / 255;
          rgb.forEach((value, index) => { bucket.rgb[index] += value; });
          buckets.set(key, bucket);
        }
        const winner = [...buckets.values()].sort((a, b) => b.weight - a.weight)[0];
        resolve(winner ? "rgb(" + winner.rgb.map((value) => Math.round(value / winner.n)).join(" ") + ")" : null);
      } catch {
        resolve(null);
      }
    };
    image.src = url;
  });
}

function latestAt(entries, position) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (entries[middle].at <= position) low = middle + 1;
    else high = middle;
  }
  return entries[low - 1];
}

function beatGlow(beats, position) {
  const beat = latestAt(beats, position);
  if (!beat) return 0;
  return Math.max(0, 1 - (position - beat.at) / beat.fade) ** 2;
}

function waveWordTimings(lines, duration) {
  return lines.map((line, index) => {
    const next = lines[index + 1]?.at || duration || line.at + 3500;
    const end = next > line.at ? next : line.at + 3500;
    const tokens = [...line.words.matchAll(/\S+/gu)];
    const syllables = Array.isArray(line.syllables) ? line.syllables : [];
    const marks = [];
    let offset = 0;
    let last = line.at;
    const first = Number(syllables[0]?.startTimeMs ?? syllables[0]?.startMs);
    const relative = first < line.at;
    for (const part of syllables) {
      const length = Number(part.numChars);
      const start = Number(part.startTimeMs ?? part.startMs) + (relative ? line.at : 0);
      if (!Number.isInteger(length) || length < 1 || !Number.isFinite(start) || start < last || start >= end) break;
      offset += length;
      last = start;
      marks.push({ until: offset, at: start });
    }
    const exact = tokens.length > 0 && offset >= tokens.at(-1).index + tokens.at(-1)[0].length;
    const segments = exact ? tokens.map((token, wordIndex) => ({
      text: token[0],
      at: marks.find((mark) => mark.until > token.index).at,
      index: wordIndex
    })) : [];
    return { at: line.at, words: line.words.trim(), segments };
  });
}

async function waveLyrics(uri, duration) {
  const id = uri.split(":")[2];
  const response = await Spicetify.CosmosAsync.get(
    "https://spclient.wg.spotify.com/color-lyrics/v2/track/" + id +
    "?format=json&vocalRemoval=false&market=from_token"
  );
  const lyrics = response?.lyrics;
  if (!["LINE_SYNCED", "SYLLABLE_SYNCED"].includes(lyrics?.syncType) || !Array.isArray(lyrics.lines)) return [];
  const lines = lyrics.lines
    .filter((line) => line.startTimeMs != null && typeof line.words === "string")
    .map((line) => ({ at: Number(line.startTimeMs), words: line.words, syllables: line.syllables }))
    .filter(({ at }) => Number.isFinite(at) && at >= 0)
    .sort((a, b) => a.at - b.at);
  return waveWordTimings(lines, duration);
}

function useWaveVisual(page) {
  const { useEffect, useState } = Spicetify.React;
  const [color, setColor] = useState(null);
  const [title, setTitle] = useState("");
  const [lyric, setLyric] = useState({ line: null, index: -1, message: "" });
  const [artwork, setArtwork] = useState([]);

  useEffect(() => {
    const player = Spicetify.Player;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let trackUri;
    let beats = [];
    let lines = [];
    let request = 0;
    let frame = 0;
    let shown = { line: null, index: -1, message: "" };

    function showLyric(message, line = null, index = -1) {
      if (shown.line === line && shown.index === index && shown.message === message) return;
      shown = { line, index, message };
      setLyric(shown);
    }

    function syncLyric() {
      if (!lines.length || player.data?.item?.uri !== trackUri) return;
      const position = player.getProgress();
      if (!Number.isFinite(position)) return;
      const line = latestAt(lines, position);
      if (!line?.words || /^[♪♫♩♬\s·…-]+$/u.test(line.words)) {
        showLyric("♪");
        return;
      }
      showLyric("", line, latestAt(line.segments, position)?.index ?? -1);
    }

    function drawGlow() {
      frame = 0;
      const position = player.getProgress();
      const intensity = Number.isFinite(position) ? beatGlow(beats, position) : 0;
      page.current?.style.setProperty("--wave-pulse", intensity.toFixed(3));
      frame = requestAnimationFrame(drawGlow);
    }

    function syncGlow() {
      cancelAnimationFrame(frame);
      frame = 0;
      page.current?.style.removeProperty("--wave-pulse");
      if (beats.length && !reduced.matches && player.isPlaying()) drawGlow();
    }

    function changeTrack(event) {
      const item = event?.data?.item || player.data?.item;
      const uri = item?.uri;
      if (uri === trackUri) return;
      trackUri = uri;
      beats = [];
      lines = [];
      const current = ++request;
      syncGlow();
      setTitle(uri ? item.name || item.metadata?.title || "Текущий трек" : "");
      const playerArtwork = waveArtworkUrls(item);
      setArtwork(playerArtwork);
      showLyric(waveTrack(item) ? "Загружаю текст…" : "");
      if (!uri) {
        setColor(null);
        return;
      }

      const artworkPromise = playerArtwork.length || !waveTrack(item)
        ? Promise.resolve(playerArtwork)
        : waveApi("tracks/" + uri.split(":")[2]).then((track) => waveArtworkUrls(track)).catch(() => []);
      void artworkPromise.then((urls) => {
        if (current === request && urls.length && urls !== playerArtwork) setArtwork(urls);
      });

      void (async () => {
        let next;
        try {
          const palette = await Spicetify.colorExtractor?.(uri);
          next = [palette?.VIBRANT, palette?.PROMINENT, palette?.DESATURATED]
            .find((value) => /^#[0-9a-f]{6}$/i.test(value));
        } catch {
          // Fall back to the cover image.
        }
        if (current !== request) return;
        next ||= await waveArtworkColor((await artworkPromise)[0]);
        if (current !== request) return;
        const hash = [...uri].reduce((value, char) => (Math.imul(value, 31) + char.charCodeAt(0)) >>> 0, 0);
        setColor(next || "hsl(" + hash % 360 + " 52% 56%)");
      })();

      if (!waveTrack(item)) return;
      void waveLyrics(uri, player.getDuration?.()).catch(() => []).then((result) => {
        if (current !== request) return;
        lines = result;
        if (lines.length) syncLyric();
        else showLyric("Синхронный текст недоступен");
      });

      void (async () => {
        try {
          const analysis = await Spicetify.getAudioData?.(uri);
          if (current !== request || !Array.isArray(analysis?.beats)) return;
          beats = analysis.beats.filter(({ start }) => Number.isFinite(start) && start >= 0)
            .map(({ start, duration }) => ({ at: start * 1000, fade: Math.min(210, Math.max(70, (duration || 0.5) * 700)) }))
            .sort((a, b) => a.at - b.at);
          syncGlow();
        } catch {
          // Keep the glow static when beat timestamps are unavailable.
        }
      })();
    }

    player.addEventListener("songchange", changeTrack);
    player.addEventListener("onplaypause", syncGlow);
    reduced.addEventListener("change", syncGlow);
    const lyricTimer = setInterval(syncLyric, 50);
    changeTrack();
    return () => {
      request++;
      clearInterval(lyricTimer);
      cancelAnimationFrame(frame);
      player.removeEventListener("songchange", changeTrack);
      player.removeEventListener("onplaypause", syncGlow);
      reduced.removeEventListener("change", syncGlow);
    };
  }, [page]);

  return { color, title, lyric, artwork };
}

async function waitForWaveTrack(uri) {
  const player = Spicetify.Player;
  const matches = () => {
    const item = player.data?.item;
    return (item?.uri === uri || item?.linked_from?.uri === uri) && player.isPlaying?.() !== false;
  };
  if (matches()) return true;

  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (matches()) finish(true);
    }, 100);
    const timeout = setTimeout(() => finish(matches()), 2400);
    function finish(playing) {
      clearInterval(timer);
      clearTimeout(timeout);
      resolve(playing);
    }
  });
}

async function playWaveContext(track, rest) {
  const player = Spicetify.Platform?.PlayerAPI;
  if (!player?.play) return false;

  try {
    await player.play(
      { uri: track.uri, pages: [{ items: [track, ...rest].map(({ uri }) => ({ uri })) }] },
      { featureIdentifier: "unknown" },
      { shuffle: false, alwaysPlaySomething: false, skipTo: { uri: track.uri, index: 0 } }
    );
    return await waitForWaveTrack(track.uri);
  } catch {
    // Older clients can still start a track and append the mix to the queue.
    return false;
  }
}

function createLiveWaveSource(result, build) {
  const heard = new Map();
  let candidates = [];
  let pending;
  let revision = 0;
  let exhausted = false;
  let latest = result;
  let lastArtist;

  function add(result) {
    latest = result;
    const seen = new Set(candidates.map(waveTrackKey));
    const before = candidates.length;
    for (const track of result.tracks) {
      const key = waveTrackKey(track);
      if (heard.has(key) || seen.has(key)) continue;
      seen.add(key);
      candidates.push(track);
    }
    return candidates.length - before;
  }

  function ordered() {
    const feedback = globalThis.moyaVolnaLearning?.profile();
    const priority = (track) => {
      const artist = track.artists?.[0]?.id;
      const affinity = Math.tanh((feedback?.artists.get(artist) || 0) / 2);
      return (track.score || 0) + 2 * (affinity - (track.waveAffinity || 0)) - (artist && artist === lastArtist ? 0.25 : 0);
    };
    return candidates.filter((track) => !feedback?.skipped.has(track.uri))
      .sort((a, b) => priority(b) - priority(a));
  }

  function topUp() {
    if (pending || exhausted) return pending;
    const version = revision;
    pending = build([...heard.values()].slice(-24).concat(candidates)).then((result) => {
      if (version !== revision) return;
      exhausted = add(result) === 0;
    }).catch(() => {
      if (version === revision) exhausted = true;
    }).finally(() => {
      if (version === revision) pending = undefined;
    });
    return pending;
  }

  add(result);
  return {
    remember(track) {
      const key = waveTrackKey(track);
      heard.set(key, track);
      lastArtist = track.artists?.[0]?.id;
      candidates = candidates.filter((candidate) => waveTrackKey(candidate) !== key);
    },
    replace(result, nextBuild) {
      revision++;
      pending = undefined;
      exhausted = false;
      candidates = [];
      build = nextBuild;
      add(result);
    },
    async next() {
      let available = ordered();
      if (available.length < 5) topUp();
      if (!available.length && pending) {
        await pending;
        available = ordered();
      }
      return available[0] || null;
    },
    preview(current) {
      return { tracks: [current, ...ordered()].slice(0, 24), summary: latest.summary, live: true };
    }
  };
}

function WavePage() {
  const { createElement: h, useEffect, useRef, useState } = Spicetify.React;
  const [mix, setMix] = useState({ tracks: [], summary: "" });
  const [loading, setLoading] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [notice, setNotice] = useState("");
  const [mode, setMode] = useState("personal");
  const [settings, setSettings] = useState(loadWaveSettings);
  const mounted = useRef(false);
  const page = useRef(null);
  const lyricBox = useRef(null);
  const activeWord = useRef(null);
  const liveSource = useRef(null);
  const liveNow = useRef(null);
  const { color, title, lyric, artwork } = useWaveVisual(page);
  const hasLyric = Boolean(lyric.line && (!lyric.line.segments.length || lyric.index >= 0));

  useEffect(() => {
    const box = lyricBox.current;
    const word = activeWord.current;
    if (!box) return;
    if (!word) {
      box.scrollTop = 0;
      return;
    }
    if (word.offsetTop < box.scrollTop) {
      box.scrollTop = word.offsetTop;
    } else if (word.offsetTop + word.offsetHeight > box.scrollTop + box.clientHeight) {
      box.scrollTop = word.offsetTop + word.offsetHeight - box.clientHeight;
    }
  }, [lyric]);

  async function refresh(nextMode = "personal", autoPlay = false, nextSettings = settings) {
    setLoading(true);
    setNotice("");
    try {
      const result = await buildWave(mix.tracks, nextMode, nextSettings);
      if (mounted.current) {
        setMix(result);
        setMode(nextMode);
        const loadMore = (previous) => buildWave(previous, nextMode, nextSettings);
        if (autoPlay) {
          await startLiveWave(result, nextMode, nextSettings);
        } else if (liveSource.current) {
          liveSource.current.replace(result, loadMore);
          if (liveNow.current) setMix(liveSource.current.preview(liveNow.current));
        }
      }
    } catch (error) {
      if (mounted.current) setNotice(error.message || "Не удалось обновить подборку.");
    } finally {
      if (mounted.current) setLoading(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; };
  }, []);

  function changeSetting(key, value) {
    const next = { ...settings, [key]: value };
    setSettings(next);
    setMix({ tracks: [], summary: "" });
    try {
      localStorage.setItem(waveSettingsKey, JSON.stringify(next));
    } catch {
      // Settings still apply during this session.
    }
    void refresh(mode, false, next);
  }

  function settingSelect(label, key, options) {
    return h("label", { className: "wave-setting" }, label,
      h("span", { className: "wave-select" },
        h("select", { value: settings[key], disabled: loading || playing,
          onChange: (event) => changeSetting(key, event.target.value) },
        Object.entries(options).map(([value, name]) => h("option", { key: value, value }, name)))));
  }

  async function startLiveWave(result, nextMode, nextSettings) {
    const engine = globalThis.moyaVolnaLive;
    const first = result.tracks[0];
    if (!engine) return play(first, result.tracks.slice(1));

    const source = createLiveWaveSource(result, (previous) => buildWave(previous, nextMode, nextSettings));
    const onStop = (reason) => {
      if (liveSource.current !== source) return;
      liveSource.current = null;
      liveNow.current = null;
      if (!mounted.current) return;
      setMix((current) => ({ ...current, live: false }));
      if (reason === "empty") setNotice("Подходящие треки закончились. Обнови волну или измени настройки.");
    };
    liveSource.current = source;
    await engine.start({
      first,
      next: () => source.next(),
      finish: () => globalThis.moyaVolnaLearning?.finishCurrent(),
      onStop,
      play: async (track) => {
        source.remember(track);
        const started = await play(track);
        if (started && liveSource.current === source) {
          liveNow.current = track;
          if (mounted.current) setMix(source.preview(track));
        }
        return started;
      }
    });
  }

  async function play(track, rest = []) {
    setPlaying(true);
    setNotice("");
    const learning = globalThis.moyaVolnaLearning;
    let started = false;
    try {
      learning?.prepare(track, rest);
      const contextStarted = await playWaveContext(track, rest);
      if (!contextStarted) {
        await Spicetify.Player.playUri(track.uri, {}, { alwaysPlaySomething: false, skipTo: { uri: track.uri } });
        if (!await waitForWaveTrack(track.uri)) throw new Error("Spotify did not start the selected track");
      }
      started = true;
      learning?.confirm(track.uri);
      if (!contextStarted && rest.length) {
        await Spicetify.Platform.PlayerAPI.addToQueue(rest.map(({ uri }) => ({ uri })));
      }
      return true;
    } catch {
      learning?.cancel((started ? rest : [track, ...rest]).map(({ uri }) => uri));
      setNotice(started ? "Первый трек запущен. Spotify не удалось добавить остальные треки в очередь." : "Spotify не запустил выбранный трек. Попробуй выбрать его ещё раз.");
      return false;
    } finally {
      setPlaying(false);
    }
  }

  return h("main", { className: "moya-volna", ref: page, style: color ? { "--wave-cover-color": color } : undefined },
    h("style", null, waveStyles),
    h("header", { className: "wave-header" },
      h("div", { className: "wave-intro" },
        h("h1", null, "Моя волна"),
        h("div", { className: "wave-actions" },
          h("button", { className: "wave-start", disabled: !mix.tracks.length || loading || playing,
            onClick: () => mix.live ? globalThis.moyaVolnaLive?.stop() : startLiveWave(mix, mode, settings) },
          mix.live ? "Выключить волну" : "Слушать волну"),
          h("button", { disabled: loading || playing, onClick: () => refresh(mode) }, "Обновить"),
          h("button", { disabled: loading || playing, "aria-pressed": mode === "liked",
            onClick: () => refresh(mode === "liked" ? "personal" : "liked", true) }, "По любимым"))),
      h("section", { className: "wave-now", "aria-label": "Сейчас играет" },
        h("h2", null, title || "Сейчас ничего не играет"),
        hasLyric ? h("p", { className: "wave-lyric", ref: lyricBox, "aria-label": lyric.line.words },
          !lyric.line.segments.length ? lyric.line.words : h("span", { key: lyric.line.at, "aria-hidden": true },
            lyric.line.segments.map((word) => h(Spicetify.React.Fragment, { key: word.index },
              word.index ? " " : "",
              h("span", {
                className: "wave-word",
                "data-state": word.index === lyric.index ? "active" : word.index < lyric.index ? "shown" : "pending",
                ref: word.index === lyric.index ? activeWord : undefined
              }, word.text)))))
          : artwork.length ? h(WaveCover, { key: artwork.join("|"), urls: artwork, large: true })
          : lyric.message ? h("p", { className: "wave-lyric wave-lyric-message" }, lyric.message) : null)),

    h("div", { className: "wave-settings", role: "group", "aria-label": "Настройки волны" },
      settingSelect("Настроение", "mood", waveMoods),
      settingSelect("Для чего", "activity", waveActivities),
      settingSelect("Язык песни", "language", waveLanguages)),
    h("div", { className: "wave-status", role: "status" },
      loading ? "Подбираю музыку…" : notice || (mix.live ? "Следующий трек выбирается на ходу." : mix.summary)),
    mix.tracks.length ? h("section", { "aria-label": "Подборка" },
      h("ol", { className: "wave-list" }, mix.tracks.map((track) => {
        const covers = waveArtworkUrls(track, true);
        return h("li", { key: track.uri },
          h("button", { className: "wave-row", disabled: playing || loading, onClick: () => { globalThis.moyaVolnaLive?.stop(); return play(track); } },
            h(WaveCover, { key: covers.join("|"), urls: covers }),
            h("span", { className: "wave-track" }, h("strong", null, track.name),
              h("span", null, track.artists?.map((artist) => artist.name).join(", "))),
            h("span", { className: "wave-reason" }, track.reason),
            h("span", { className: "wave-play", "aria-hidden": true }, "▶")));
      }))) : null);
}

const waveStyles = `
.moya-volna{--wave-cover-color:#9a80e5;--wave-pulse:0;--wave-ink:#111018;container-type:inline-size;isolation:isolate;position:relative;color:#f9f5ff;background-color:color-mix(in srgb,var(--wave-cover-color) 9%,#14101d);min-height:100vh;padding:clamp(16px,4vw,48px);font:inherit;transition:background-color .65s}
.moya-volna::before{content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;opacity:calc(.78 + var(--wave-pulse)*.2);background:radial-gradient(ellipse 75% 420px at 50% 140px,color-mix(in srgb,var(--wave-cover-color) 47%,transparent),transparent 92%),linear-gradient(180deg,transparent 15%,color-mix(in srgb,var(--wave-cover-color) 8%,transparent) 100%)}
.moya-volna .wave-header{box-sizing:border-box;block-size:270px;isolation:isolate;position:relative;overflow:hidden;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:center;gap:clamp(16px,4vw,50px);background-color:color-mix(in srgb,var(--wave-cover-color) 29%,var(--wave-ink));border-radius:20px;padding:clamp(18px,3vw,34px);border:1px solid color-mix(in srgb,var(--wave-cover-color) 58%,var(--wave-ink));box-shadow:0 12px 64px -12px color-mix(in srgb,var(--wave-cover-color) 49%,transparent),0 0 120px -28px color-mix(in srgb,var(--wave-cover-color) 34%,transparent);transition:background-color .65s,border-color .65s,box-shadow .65s}
.moya-volna .wave-header::before{content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;opacity:calc(var(--wave-pulse)*.23);background:radial-gradient(ellipse at 70% 40%,color-mix(in srgb,var(--wave-cover-color) 56%,white),transparent 82%)}
.moya-volna h1{font-family:var(--encore-text-font-family,inherit);font-size:clamp(32px,5vw,54px);font-weight:800;line-height:1;letter-spacing:-.048em;margin:0 0 22px}
.moya-volna .wave-now{min-width:0;min-height:0;block-size:150px;display:grid;grid-template-rows:auto minmax(0,1fr);align-content:center;align-self:center;gap:8px;border-inline-start:1px solid #ffffff36;padding-inline-start:clamp(16px,3vw,34px)}
.moya-volna .wave-now h2{color:#fff;font-size:clamp(17px,2.4vw,25px);line-height:1.2;margin:0;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.moya-volna .wave-lyric{position:relative;overflow:hidden;min-height:0;color:#fff;font-size:clamp(17px,2.6vw,32px);font-weight:700;line-height:1.26;margin:0;overflow-wrap:anywhere}
.moya-volna .wave-now-cover{display:block;block-size:100%;max-block-size:132px;inline-size:auto;max-inline-size:100%;aspect-ratio:1;object-fit:contain;justify-self:start;align-self:start;border-radius:8px;animation:wave-cover-in 180ms ease-out both}
.moya-volna .wave-cover-missing{display:grid;place-items:center;background:color-mix(in srgb,var(--wave-cover-color) 20%,#211b2e);color:#e3d6fa}
.moya-volna .wave-lyric-message{color:#e3d6fa;font-size:.95em;font-weight:600}
@keyframes wave-cover-in{from{opacity:0}to{opacity:1}}
.moya-volna .wave-word{display:inline-block;max-inline-size:100%;opacity:.82}
.moya-volna .wave-word[data-state="pending"]{opacity:0}
.moya-volna .wave-word[data-state="active"]{opacity:1;text-shadow:0 0 15px color-mix(in srgb,var(--wave-cover-color) 65%,white);animation:wave-word-in 155ms cubic-bezier(.16,1,.3,1) both}
@keyframes wave-word-in{from{opacity:0;transform:translateY(.17em) scale(.96)}to{opacity:1;transform:none}}
.moya-volna .wave-actions button[aria-pressed="true"]{border-color:white;box-shadow:inset 0 0 0 1px white}
.moya-volna button{font:inherit;color:inherit;cursor:pointer}
.moya-volna button:disabled{opacity:.55;cursor:default}
.moya-volna button:focus-visible{outline:2px solid #f4c5d5;outline-offset:3px}
.moya-volna .wave-actions{display:flex;gap:12px;flex-wrap:wrap}
.moya-volna .wave-actions button{border:1px solid color-mix(in srgb,var(--wave-cover-color) 36%,white);border-radius:999px;background-color:color-mix(in srgb,var(--wave-cover-color) 22%,var(--wave-ink));padding:10px 18px;font-weight:700;transition:background-color .65s,border-color .65s}
.moya-volna .wave-actions .wave-start{color:#15111a;background-color:color-mix(in srgb,var(--wave-cover-color) 40%,white)}
.moya-volna .wave-settings{display:flex;flex-wrap:wrap;gap:12px 22px;margin-top:22px}
.moya-volna .wave-setting{display:flex;align-items:center;gap:10px;font-size:.92em;color:#e3d6fa}
.moya-volna .wave-select{position:relative;display:inline-flex}
.moya-volna .wave-select::after{content:"";position:absolute;inset-inline-end:15px;top:50%;width:7px;height:7px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:translateY(-70%) rotate(45deg);pointer-events:none}
.moya-volna .wave-setting select{appearance:none;color-scheme:dark;font:inherit;color:inherit;background:#211a30;border:1px solid #786788;border-radius:8px;padding:7px 33px 7px 10px}
@media(forced-colors:active){.moya-volna .wave-select::after{display:none}.moya-volna .wave-setting select{appearance:auto;padding-inline-end:10px}}
.moya-volna .wave-setting select:focus-visible{outline:2px solid #f4c5d5;outline-offset:3px}
.moya-volna .wave-status{min-height:26px;margin-top:18px;color:#e3d6fa}
.moya-volna .wave-list{margin:0;padding:0;list-style:none}
.moya-volna .wave-row{width:100%;display:grid;grid-template-columns:48px minmax(0,1.4fr) minmax(0,1fr) auto;align-items:center;gap:14px;text-align:left;background:transparent;border:0;border-bottom:1px solid #3c3250;padding:9px 5px}
.moya-volna .wave-row:hover:not(:disabled){background:#302644}
.moya-volna .wave-row img,.moya-volna .wave-cover{width:48px;height:48px;object-fit:contain;background:#342843;border-radius:4px}
.moya-volna .wave-track>*{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.moya-volna .wave-track span,.moya-volna .wave-reason{font-size:.875em;color:#d0bfe7}
.moya-volna .wave-play{color:#f4c5d5;margin-right:8px}
@media(prefers-reduced-motion:reduce){.moya-volna,.moya-volna .wave-header,.moya-volna .wave-actions button{transition:none}.moya-volna .wave-word[data-state]{opacity:1;animation:none;text-shadow:none}.moya-volna .wave-now-cover{animation:none}}
@container(max-width:560px){.moya-volna .wave-header{block-size:330px;grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);gap:16px}.moya-volna .wave-now{block-size:100%;box-sizing:border-box;border-inline-start:0;border-top:1px solid #ffffff36;padding:13px 0 0}.moya-volna .wave-reason{display:none}.moya-volna .wave-row{grid-template-columns:48px minmax(0,1fr) auto}}
`;

function render() {
  return Spicetify.React.createElement(WavePage);
}
