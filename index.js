const waveApi = (route) => Spicetify.CosmosAsync.get("https://api.spotify.com/v1/" + route);
const waveTrack = (track) => /^spotify:track:[a-zA-Z0-9]{22}$/.test(track?.uri);
const waveClean = (value) => (value || "").normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
const waveTrackTitle = (track) => waveClean(track.name)
  .replace(/\s+(?:[-–—]\s*|[([])(?:\d{4}\s+)?(?:remaster(?:ed)?|live(?: at| from| in)?)(?:\W.*|$)/u, "");
const waveTrackKey = (track) => {
  const title = waveTrackTitle(track);
  if (/^(deep focus|sleep music|study music|music for studying|deep sleep|ambient piano|peaceful piano|meditation music|chill beats)$/.test(title)) return title;
  return waveClean(track.artists?.[0]?.name) + "|" + title;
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
      name: artist.name || artist.profile?.name,
      genres: artist.genres
    })),
    album: { ...album, images: [...(album?.images || []), ...(album?.coverArt?.sources || [])] },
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

async function buildWave(previous = [], mode = "personal", settings = {}, refill = false) {
  const hasFilters = Boolean(settings.mood || settings.activity || settings.language);
  const presetQueries = hasFilters ? waveFilterQueries(settings) : [];
  const feedback = globalThis.moyaVolnaLearning?.profile();
  const affinity = (id) => feedback?.artists.get(id) || 0;
  const artistBias = (id) => Math.tanh(affinity(id) / 2);
  const artistGenres = new Map();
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
    { tracks: likedTracks, weight: 5, reason: "Из любимых треков" },
    { tracks: recent.value?.items?.map((entry) => entry.track) || [], weight: 5, reason: "Из недавних прослушиваний" },
    { tracks: top.value?.items || [], weight: 3, reason: "Из топ-треков" }
  ];
  const artists = new Map();
  const genres = new Map();
  const known = new Set();
  const familiar = new Map();
  const genreWeights = new Map();
  function addGenre(genre, weight) {
    const key = waveClean(genre);
    const previous = genreWeights.get(key);
    genreWeights.set(key, { name: genre, score: (previous?.score || 0) + weight });
  }
  for (const { tracks, weight, reason } of signals) {
    const seen = new Set();
    tracks.forEach((track, rank) => {
      if (!waveTrack(track)) return;
      known.add(track.uri);
      const key = waveTrackKey(track);
      known.add(key);
      if (seen.has(key)) return;
      seen.add(key);
      const signal = weight / (1 + rank / 12);
      if (!familiar.has(track.uri)) familiar.set(track.uri, { track, reason, signal });
      if (hasFilters) for (const genre of track.genres || []) addGenre(genre, signal);
      track.artists?.forEach((artist, credit) => {
        if (!artist.id || !artist.name) return;
        if (artist.genres?.length) artistGenres.set(artist.id, artist.genres);
        const score = signal / (1 + credit);
        artists.set(artist.id, { ...artist, score: (artists.get(artist.id)?.score || 0) + score });
      });
    });
  }
  (topArtists.value?.items || []).forEach((artist, rank) => {
    if (!artist.id || !artist.name) return;
    const score = 3 / (1 + rank / 6);
    artists.set(artist.id, { ...artist, score: (artists.get(artist.id)?.score || 0) + score });
    if (artist.genres?.length) artistGenres.set(artist.id, artist.genres);
    for (const genre of artist.genres || []) genres.set(genre, (genres.get(genre) || 0) + score);
  });
  if (hasFilters) {
    if (!familiar.size && !artists.size) {
      throw new Error("Для персональной волны послушай несколько треков или добавь музыку в «Любимые треки».");
    }
    for (const [id, tags] of artistGenres) {
      for (const genre of tags) addGenre(genre, artists.get(id).score);
    }
  }
  const strongestArtist = Math.max(1, ...[...artists.values()].map(({ score }) => score));
  const strongestGenre = Math.max(1, ...[...genreWeights.values()].map(({ score }) => score));
  function personalScore(track) {
    const lead = track.artists?.[0];
    const favorite = familiar.get(track.uri);
    const direct = artists.get(lead?.id);
    const genreScore = Math.max(0, ...track.waveGenres.map((genre) => genreWeights.get(waveClean(genre))?.score || 0));
    if (favorite || direct) return 2.6 + 1.4 * Math.sqrt((direct?.score || 0) / strongestArtist);
    return genreScore > 0 ? 1 + Math.sqrt(genreScore / strongestGenre) : 0;
  }
  const seeds = [...artists.values()]
    .map((artist) => ({ ...artist, score: Math.sqrt(artist.score) * (1 + 0.65 * artistBias(artist.id)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 7);
  if (!seeds.length && !likedTracks.length && !presetQueries.length) throw new Error("Послушай несколько треков или добавь музыку в «Любимые треки», затем обнови подборку.");

  const queries = seeds.map((artist) => ({
    filter: 'artist:"' + artist.name.replace(/"/g, "") + '"',
    artist,
    reason: "Из каталога " + artist.name,
    weight: 2 + artist.score / seeds[0].score
  }));
  const discoveryGenres = hasFilters
    ? [...genreWeights.values()].map(({ name, score }) => [name, score])
    : [...genres.entries()];
  discoveryGenres.sort((a, b) => b[1] - a[1]).slice(0, 3).forEach(([genre]) => {
    queries.push({ filter: 'genre:"' + genre.replace(/"/g, "") + '"', genre, reason: "По жанру " + genre, weight: 2.5 });
  });

  queries.push(...presetQueries);
  const pool = new Map();
  const previousKeys = new Set(previous.map(waveTrackKey));
  function scoreCandidate(track, rank, query, structured = false) {
    if (!waveTrack(track) || track.is_playable === false || track.restrictions?.reason) return;
    if (query.artist && !track.artists?.some((artist) => artist.id === query.artist.id)) return;
    const key = waveTrackKey(track);
    if ((!hasFilters && (known.has(track.uri) || known.has(key))) || feedback?.skipped.has(track.uri)) return;
    if (refill && previousKeys.has(key)) return;
    const lead = track.artists?.[0];
    const previousCandidate = pool.get(track.uri);
    const matches = {
      waveMoodMatch: (structured && query.mood) || previousCandidate?.waveMoodMatch,
      waveActivityMatch: (structured && query.activity) || previousCandidate?.waveActivityMatch,
      waveQueryGenres: [...new Set([...(previousCandidate?.waveQueryGenres || []), ...(structured && query.genre ? [query.genre] : [])])],
      waveGenres: [...new Set([...(previousCandidate?.waveGenres || []), ...(lead?.genres || []), ...(artistGenres.get(lead?.id) || []), ...(track.genres || []), ...(familiar.get(track.uri)?.track.genres || [])])]
    };
    const score = query.weight + 1 / (1 + rank / 4)
      - (familiar.has(track.uri) ? 1.4 : 0) - (previousKeys.has(key) ? 2 : 0);
    if (!previousCandidate || previousCandidate.score < score || (previousCandidate.score === score && query.reason.localeCompare(previousCandidate.reason) < 0)) {
      pool.set(track.uri, { ...track, score, reason: query.reason, ...matches });
    } else {
      Object.assign(previousCandidate, matches);
    }
  }

  async function webSearch(query, offset = 0) {
    const data = await waveApi("search?type=track&limit=10" + (offset ? "&offset=" + offset : "") + "&q=" + encodeURIComponent(query.filter));
    if (!Array.isArray(data?.tracks?.items)) throw new Error("Invalid Spotify search response");
    return { query, tracks: data.tracks.items, next: data.tracks.next, offset, structured: true };
  }
  async function collect(searches) {
    const results = await Promise.allSettled(searches);
    for (const { value } of results) {
      if (!value) continue;
      const { query, tracks, offset = 0, structured = false } = value;
      tracks.forEach((track, rank) => scoreCandidate(track, rank + offset, query, structured));
    }
    return results;
  }
  const results = await collect(queries.map((query) => webSearch(query)));
  const fallbacks = [];
  function rankCandidates() {
    const candidates = [...pool.values()];
    if (!hasFilters) return candidates;
    return filterWaveCandidates(candidates.flatMap((track) => {
      const match = personalScore(track);
      if (!match) return [];
      const saved = familiar.get(track.uri)?.track;
      const language = waveFilterMetadataLanguage(track) || waveFilterMetadataLanguage(saved);
      const albumName = track.album?.name || track.albumOfTrack?.name || saved?.album?.name || saved?.albumOfTrack?.name;
      return [{ ...track, score: track.score + match, language,
        album: albumName ? { ...track.album, name: albumName } : track.album }];
    }), settings);
  }

  const isSparse = (tracks) => new Set(tracks.map(waveTrackKey)).size < 12;
  let ranked = await rankCandidates();
  if (isSparse(ranked)) {
    const nativeQueries = hasFilters ? waveNativeFilterQueries(presetQueries) : [];
    if (hasFilters) {
      const focused = presetQueries.filter((query) => query.mood || query.activity);
      for (const { artist, reason, weight } of queries.filter((query) => query.artist).slice(0, 3)) {
        for (const { phrases } of focused) {
          nativeQueries.push({ filter: artist.name + " " + phrases[0], artist, reason, weight });
        }
      }
    }
    fallbacks.push(...await collect([
      ...nativeQueries.map(async (query) => ({ query, tracks: await nativeWaveSearch(query.filter) })),
      ...queries.filter((query) => query.artist).map(async (query) => ({
        query, tracks: await nativeWaveArtistTracks(query.artist)
      }))
    ]));
    ranked = await rankCandidates();
  }
  if (isSparse(ranked) || refill) {
    const more = results.filter(({ value }) => value?.next).slice(0, 8);
    if (more.length) {
      fallbacks.push(...await collect(more.map(({ value }) => webSearch(value.query, 10))));
      ranked = await rankCandidates();
    }
  }
  if (hasFilters && isSparse(ranked)) {
    for (const { track, reason, signal } of familiar.values()) {
      if (!pool.has(track.uri)) scoreCandidate(track, 0, { reason, weight: 1 + signal / 5 });
    }
    ranked = await rankCandidates();
  }
  const tracks = orderWaveTracks(ranked, feedback).slice(0, 24);
  const fromLibrary = !hasFilters && !tracks.length && likedTracks.length > 0;
  if (fromLibrary) {
    const saved = new Map();
    for (const track of likedTracks) {
      if (track.is_playable === false || track.restrictions?.reason || feedback?.skipped.has(track.uri)) continue;
      const key = waveTrackKey(track);
      if ((!refill || !previousKeys.has(key)) && !saved.has(key)) saved.set(key, { ...track, reason: "Из любимых треков" });
    }
    tracks.push(...orderWaveTracks([...saved.values()].map((track) => ({
      ...track, score: previousKeys.has(waveTrackKey(track)) ? -1 : 0
    })), feedback).slice(0, 24));
  }
  if (!tracks.length) {
    const searches = [...results, ...fallbacks];
    throw new Error(!pool.size && searches.length && searches.every((result) => result.status === "rejected")
      ? "Поиск Spotify недоступен. Попробуй обновить подборку позже."
      : hasFilters ? "Под эти настройки не нашлось треков, связанных с твоей музыкой. Попробуй изменить настроение, занятие или язык." : "Для этой волны не нашлось доступных треков.");
  }
  const sourceNames = ["история", "любимые треки", "топ-треки", "топ-исполнители"];
  const sources = [recent, liked, top, topArtists];
  const missing = sourceNames.filter((_, index) => sources[index].status === "rejected");
  let summary = likedOnly || fromLibrary ? "Учтено любимых треков: " + likedTracks.length + "." : "";
  if (fromLibrary) summary += " В подборке треки из медиатеки. Новых вариантов в каталоге не нашлось.";
  if (missing.length) summary += (summary ? " " : "") + "Недоступные источники — " + missing.join(", ") + ".";
  return { tracks, summary };
}

function waveArtworkUrls(item) {
  const sources = [
    item?.metadata?.image_xlarge_url,
    item?.metadata?.image_large_url,
    item?.metadata?.image_url,
    ...(item?.images || []),
    ...(item?.album?.images || []),
    ...(item?.albumOfTrack?.coverArt?.sources || [])
  ];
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

async function playWaveContext(track) {
  const player = Spicetify.Platform?.PlayerAPI;
  if (!player?.play) return false;

  try {
    await player.play(
      { uri: track.uri, pages: [{ items: [{ uri: track.uri }] }] },
      { featureIdentifier: "unknown" },
      { shuffle: false, alwaysPlaySomething: false, skipTo: { uri: track.uri, index: 0 } }
    );
    return await waitForWaveTrack(track.uri);
  } catch {
    // Older clients can still start the track with playUri.
    return false;
  }
}

function orderWaveTracks(candidates, feedback, heard = []) {
  const recent = heard.slice(-8);
  const albumKey = (track) => track.album?.id || track.album?.uri;
  const remaining = candidates.filter((track) => !feedback?.skipped.has(track.uri));
  const result = [];
  const baseScores = new Map(remaining.map((track) => {
    const artist = track.artists?.[0]?.id;
    const artistScore = Math.tanh((feedback?.artists.get(artist) || 0) / 2);
    const genres = track.waveGenres || [];
    const genreScore = genres.length
      ? genres.reduce((sum, genre) => sum + Math.tanh((feedback?.genres?.get(genre) || 0) / 2), 0) / genres.length : 0;
    return [track, (track.score || 0) + 2.5 * artistScore + 0.9 * genreScore];
  }));
  function priority(track) {
    const artist = track.artists?.[0]?.id;
    const repeats = artist ? recent.filter((item) => item.artists?.[0]?.id === artist).length : 0;
    const last = artist && recent.at(-1)?.artists?.[0]?.id === artist;
    const album = albumKey(track);
    const albumRepeats = album ? recent.filter((item) => albumKey(item) === album).length : 0;
    return baseScores.get(track) - repeats * 0.6 - (last ? 0.8 : 0) - albumRepeats * 0.35;
  }
  while (remaining.length && result.length < 24) {
    remaining.sort((a, b) => priority(b) - priority(a) || a.uri.localeCompare(b.uri));
    const track = remaining.shift();
    const key = waveTrackKey(track);
    for (let index = remaining.length - 1; index >= 0; index--) {
      if (waveTrackKey(remaining[index]) === key) remaining.splice(index, 1);
    }
    result.push(track);
    recent.push(track);
    if (recent.length > 8) recent.shift();
  }
  return result;
}

function createLiveWaveSource(result, build) {
  const heard = new Map();
  let candidates = [];
  let pending;
  let revision = 0;
  let exhausted = false;
  let latest = result;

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
    return orderWaveTracks(candidates, globalThis.moyaVolnaLearning?.profile(), [...heard.values()]);
  }

  function topUp() {
    if (pending || exhausted) return pending;
    const version = revision;
    pending = build([...heard.values()].concat(candidates)).then((result) => {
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
    preview() {
      return { tracks: ordered(), summary: latest.summary, live: true };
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
    setMode(nextMode);
    if (autoPlay && liveSource.current) globalThis.moyaVolnaLive?.stop();
    try {
      const result = await buildWave(mix.tracks, nextMode, nextSettings);
      if (mounted.current) {
        setMix(result);
        const loadMore = (previous) => buildWave(previous, nextMode, nextSettings, true);
        if (autoPlay) {
          await startLiveWave(result, nextMode, nextSettings);
        } else if (liveSource.current) {
          liveSource.current.replace(result, loadMore);
          if (liveNow.current) setMix(liveSource.current.preview());
        }
      }
    } catch (error) {
      if (mounted.current) {
        globalThis.moyaVolnaLive?.stop();
        setMix({ tracks: [], summary: "" });
        setNotice(error.message || "Не удалось обновить подборку.");
      }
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
    if (liveSource.current) globalThis.moyaVolnaLearning?.startSession?.();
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
    if (!engine) return play(first);

    const source = createLiveWaveSource(result, (previous) => buildWave(previous, nextMode, nextSettings, true));
    const onStop = (reason) => {
      if (liveSource.current !== source) return;
      liveSource.current = null;
      liveNow.current = null;
      globalThis.moyaVolnaLearning?.endSession?.();
      if (!mounted.current) return;
      setMix((current) => ({ ...current, live: false }));
      if (reason === "empty") setNotice("Подходящие треки закончились. Обнови волну или измени настройки.");
    };
    liveSource.current = source;
    globalThis.moyaVolnaLearning?.startSession?.();
    await engine.start({
      first,
      next: () => source.next(),
      finish: (_track, reason) => globalThis.moyaVolnaLearning?.finishCurrent(reason),
      onStop,
      play: async (track) => {
        source.remember(track);
        const started = await play(track);
        if (started && liveSource.current === source) {
          liveNow.current = track;
          if (mounted.current) setMix(source.preview());
        }
        return started;
      }
    });
  }

  async function play(track) {
    setPlaying(true);
    setNotice("");
    const learning = globalThis.moyaVolnaLearning;
    try {
      learning?.prepare(track, []);
      const contextStarted = await playWaveContext(track);
      if (!contextStarted) {
        await Spicetify.Player.playUri(track.uri, {}, { alwaysPlaySomething: false, skipTo: { uri: track.uri } });
        if (!await waitForWaveTrack(track.uri)) throw new Error("Spotify did not start the selected track");
      }
      learning?.confirm(track.uri);
      return true;
    } catch {
      learning?.cancel([track.uri]);
      setNotice("Spotify не запустил выбранный трек. Попробуй обновить волну.");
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
          h("button", { className: "wave-start", disabled: (!mix.live && !mix.tracks.length) || loading || playing,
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
      loading ? "Подбираю музыку…" : notice || (mix.live ? "Волна играет." : mix.summary)));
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
@container(max-width:560px){.moya-volna .wave-header{block-size:330px;grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);gap:16px}.moya-volna .wave-now{block-size:100%;box-sizing:border-box;border-inline-start:0;border-top:1px solid #ffffff36;padding:13px 0 0}}
`;

function render() {
  return Spicetify.React.createElement(WavePage);
}
