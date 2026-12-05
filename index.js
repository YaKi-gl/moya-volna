const waveApi = (route) => Spicetify.CosmosAsync.get("https://api.spotify.com/v1/" + route);
const waveTrack = (track) => /^spotify:track:[a-zA-Z0-9]{22}$/.test(track?.uri);
const waveTrackKey = (track) => {
  const clean = (value) => (value || "").trim().toLowerCase();
  return clean(track.artists?.[0]?.name) + "|" + clean(track.name);
};

async function buildWave(previous = []) {
  const feedback = globalThis.moyaVolnaLearning?.profile();
  const affinity = (id) => feedback?.artists.get(id) || 0;
  const artistBias = (id) => Math.tanh(affinity(id) / 2);
  const sources = await Promise.allSettled([
    waveApi("me/player/recently-played?limit=50"),
    waveApi("me/tracks?limit=50"),
    waveApi("me/top/tracks?time_range=short_term&limit=30"),
    waveApi("me/top/artists?time_range=short_term&limit=20")
  ]);
  if (sources.every((source) => source.status === "rejected")) {
    throw new Error("Spotify не дал доступ к истории и медиатеке. Попробуй обновить подборку позже.");
  }

  const items = (index) => sources[index].value?.items || [];
  const signals = [
    { tracks: items(0).map((entry) => entry.track), weight: 5 },
    { tracks: items(1).map((entry) => entry.track), weight: 4 },
    { tracks: items(2), weight: 3 }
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
  items(3).forEach((artist, rank) => {
    if (!artist.id || !artist.name) return;
    const score = 3 / (1 + rank / 6);
    artists.set(artist.id, { ...artist, score: (artists.get(artist.id)?.score || 0) + score });
    for (const genre of artist.genres || []) genres.set(genre, (genres.get(genre) || 0) + score);
  });
  const seeds = [...artists.values()]
    .map((artist) => ({ ...artist, score: artist.score * (1 + 0.75 * artistBias(artist.id)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 7);
  if (!seeds.length) throw new Error("Послушай несколько треков или добавь музыку в «Любимые треки», затем обнови подборку.");

  const queries = seeds.map((artist) => ({
    filter: "artist:" + artist.name.replace(/"/g, ""),
    artistId: artist.id,
    reason: "Из каталога " + artist.name,
    weight: 2 + artist.score / seeds[0].score
  }));
  [...genres.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).forEach(([genre]) => {
    queries.push({ filter: 'genre:"' + genre.replace(/"/g, "") + '"', reason: "По жанру " + genre, weight: 2.4 });
  });

  const pool = new Map();
  const previousKeys = new Set(previous.map(waveTrackKey));
  const results = await Promise.allSettled(queries.map(async (query) => {
    const data = await waveApi("search?type=track&limit=10&q=" + encodeURIComponent(query.filter));
    return data.tracks?.items || [];
  }));
  results.forEach((result, index) => {
    const query = queries[index];
    result.value?.forEach((track, rank) => {
      if (!waveTrack(track) || track.is_playable === false || track.restrictions?.reason) return;
      if (query.artistId && !track.artists?.some((artist) => artist.id === query.artistId)) return;
      const key = waveTrackKey(track);
      if (known.has(track.uri) || known.has(key) || feedback?.skipped.has(track.uri)) return;
      const preference = artistBias(track.artists?.[0]?.id) * 2;
      const repetitionPenalty = previousKeys.has(key) ? 2 : 0;
      const score = query.weight + preference + 1 / (1 + rank / 4) + Math.random() * 0.9 - repetitionPenalty;
      if (!pool.has(key) || pool.get(key).score < score) pool.set(key, { ...track, score, reason: query.reason });
    });
  });
  if (results.every((result) => result.status === "rejected")) {
    throw new Error("Поиск Spotify недоступен. Попробуй обновить подборку позже.");
  }

  const ranked = [...pool.values()].sort((a, b) => b.score - a.score);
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
  if (!tracks.length) throw new Error("Не нашлось новых треков по текущей истории. Послушай других исполнителей и обнови подборку.");
  const sourceNames = ["история", "любимые треки", "топ-треки", "топ-исполнители"];
  return { tracks, missing: sourceNames.filter((_, index) => sources[index].status === "rejected") };
}

function waveArtworkColor(item) {
  const artwork = item?.metadata?.image_url || item?.metadata?.image_xlarge_url;
  if (!artwork) return Promise.resolve(null);
  const spotifyImage = /^spotify:image:([a-f0-9]+)$/i.exec(artwork);
  const url = spotifyImage ? "https://i.scdn.co/image/" + spotifyImage[1] : artwork;
  if (!/^https:\/\/(?:i\.scdn\.co|image-cdn(?:-[a-z0-9]+)?\.spotifycdn\.com)\//i.test(url)) {
    return Promise.resolve(null);
  }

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

function waveMotion(position, beats) {
  if (!beats.length || position < beats[0].start * 1000) {
    return { pulse: 0, drift: 0.5 + 0.5 * Math.sin(position / 1800) };
  }
  let low = 0;
  let high = beats.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (beats[middle].start * 1000 <= position) low = middle;
    else high = middle;
  }
  const elapsed = position / 1000 - beats[low].start;
  const duration = beats[low].duration || 0.5;
  return { pulse: Math.max(0, 1 - elapsed / Math.min(0.35, duration)) ** 2,
    drift: 0.5 + 0.5 * Math.sin(position / 2500) };
}

function useWaveVisual(header) {
  const { useEffect, useState } = Spicetify.React;
  const [color, setColor] = useState(null);

  useEffect(() => {
    const player = Spicetify.Player;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let trackUri;
    let beats = [];
    let request = 0;
    let frame = 0;

    function repaint() {
      frame = 0;
      const element = header.current;
      if (!element || reduced.matches || !player.isPlaying()) return;
      const position = player.getProgress();
      if (Number.isFinite(position)) {
        const { pulse, drift } = waveMotion(position, beats);
        element.style.setProperty("--wave-pulse", pulse.toFixed(3));
        element.style.setProperty("--wave-drift", drift.toFixed(3));
      }
      frame = requestAnimationFrame(repaint);
    }

    function syncMotion() {
      cancelAnimationFrame(frame);
      frame = 0;
      if (reduced.matches) {
        header.current?.style.removeProperty("--wave-pulse");
        header.current?.style.removeProperty("--wave-drift");
      } else if (player.isPlaying()) {
        repaint();
      }
    }

    function changeTrack(event) {
      const item = event?.data?.item || player.data?.item;
      const uri = item?.uri;
      if (uri === trackUri) return;
      trackUri = uri;
      beats = [];
      const current = ++request;
      if (!uri) {
        setColor(null);
        return;
      }

      void (async () => {
        let next;
        try {
          const palette = await Spicetify.colorExtractor?.(uri);
          next = [palette?.VIBRANT, palette?.PROMINENT, palette?.DESATURATED]
            .find((value) => /^#[0-9a-f]{6}$/i.test(value));
        } catch {
          // Some Spotify sessions cannot use the color service.
        }
        if (current !== request) return;
        next ||= await waveArtworkColor(item);
        if (current !== request) return;
        const hash = [...uri].reduce((value, char) => (Math.imul(value, 31) + char.charCodeAt(0)) >>> 0, 0);
        setColor(next || "hsl(" + hash % 360 + " 52% 56%)");
      })();

      if (waveTrack(item) && !reduced.matches) {
        void (async () => {
          try {
            const analysis = await Spicetify.getAudioData?.(uri);
            if (current !== request) return;
            beats = (analysis?.beats || []).filter((beat) => Number.isFinite(beat.start));
          } catch {
            // Use an animation tied to playback position if beat timing is unavailable.
          }
        })();
      }
      syncMotion();
    }

    player.addEventListener("songchange", changeTrack);
    player.addEventListener("onplaypause", syncMotion);
    reduced.addEventListener("change", syncMotion);
    changeTrack();
    return () => {
      request++;
      cancelAnimationFrame(frame);
      player.removeEventListener("songchange", changeTrack);
      player.removeEventListener("onplaypause", syncMotion);
      reduced.removeEventListener("change", syncMotion);
    };
  }, [header]);

  return color;
}

function WavePage() {
  const { createElement: h, useEffect, useRef, useState } = Spicetify.React;
  const [mix, setMix] = useState({ tracks: [], missing: [] });
  const [loading, setLoading] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [notice, setNotice] = useState("");
  const mounted = useRef(false);
  const header = useRef(null);
  const color = useWaveVisual(header);

  async function refresh() {
    setLoading(true);
    setNotice("");
    try {
      const result = await buildWave(mix.tracks);
      if (mounted.current) setMix(result);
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

  async function play(track, rest = []) {
    setPlaying(true);
    setNotice("");
    const learning = globalThis.moyaVolnaLearning;
    let started = false;
    try {
      learning?.prepare(track, rest);
      await Spicetify.Player.playUri(track.uri);
      started = true;
      learning?.confirm(track.uri);
      if (rest.length) await Spicetify.Platform.PlayerAPI.addToQueue(rest.map(({ uri }) => ({ uri })));
    } catch {
      learning?.cancel((started ? rest : [track, ...rest]).map(({ uri }) => uri));
      setNotice(started ? "Первый трек запущен. Spotify не удалось добавить остальные треки в очередь." : "Spotify не удалось запустить трек.");
    } finally {
      setPlaying(false);
    }
  }

  return h("main", { className: "moya-volna" },
    h("style", null, waveStyles),
    h("header", { className: "wave-header", ref: header, style: color ? { "--wave-cover-color": color } : undefined },
      h("div", { className: "wave-art", "aria-hidden": true }),
      h("h1", null, "Моя волна"),
      h("p", null, "Музыка по твоим последним прослушиваниям и любимым трекам."),
      h("div", { className: "wave-actions" },
        h("button", { className: "wave-start", disabled: !mix.tracks.length || loading || playing,
          onClick: () => play(mix.tracks[0], mix.tracks.slice(1)) }, "Слушать волну"),
        h("button", { disabled: loading || playing, onClick: refresh }, "Обновить подборку"))),
    h("div", { className: "wave-status", role: "status" },
      loading ? "Подбираю музыку…" : notice || (mix.missing.length ? "Недоступные источники — " + mix.missing.join(", ") + "." : "")),
    mix.tracks.length ? h("section", { "aria-label": "Подборка" },
      h("ol", { className: "wave-list" }, mix.tracks.map((track) => {
        const cover = track.album?.images?.at(-1)?.url;
        return h("li", { key: track.uri },
          h("button", { className: "wave-row", disabled: playing || loading, onClick: () => play(track) },
            cover ? h("img", { src: cover, alt: "", loading: "lazy", width: 48, height: 48 }) : h("span", { className: "wave-cover" }),
            h("span", { className: "wave-track" }, h("strong", null, track.name),
              h("span", null, track.artists?.map((artist) => artist.name).join(", "))),
            h("span", { className: "wave-reason" }, track.reason),
            h("span", { className: "wave-play", "aria-hidden": true }, "▶")));
      }))) : null);
}

const waveStyles = `
.moya-volna{color:#f9f5ff;background:#161222;min-height:100vh;padding:clamp(16px,4vw,48px);font:inherit}
.moya-volna .wave-header{--wave-cover-color:#9a80e5;--wave-pulse:0;--wave-drift:.5;--wave-ink:#111018;isolation:isolate;position:relative;overflow:hidden;background-color:color-mix(in srgb,var(--wave-cover-color) 36%,var(--wave-ink));border-radius:20px;padding:clamp(22px,6vw,72px);border:1px solid color-mix(in srgb,var(--wave-cover-color) 58%,var(--wave-ink));transition:background-color .65s,border-color .65s}
.moya-volna .wave-art{position:absolute;z-index:-1;inset:-65% -32% -70% 37%;opacity:calc(.48 + var(--wave-pulse)*.25);transform:translateX(calc(var(--wave-drift)*-3%)) rotate(-25deg) scale(calc(1 + var(--wave-pulse)*.055));transform-origin:75% 50%;background:repeating-radial-gradient(ellipse at 70% 50%,transparent 0 20px,color-mix(in srgb,var(--wave-cover-color) 80%,white) 21px 22px,transparent 23px 34px,color-mix(in srgb,var(--wave-cover-color) 44%,white) 35px 36px);mask-image:linear-gradient(90deg,transparent 13%,black 78%)}
.moya-volna h1{font-family:var(--encore-text-font-family,inherit);font-size:clamp(38px,8vw,95px);font-weight:800;line-height:1;letter-spacing:-.055em;margin:0}
.moya-volna p{color:#eee4ff;max-width:37ch;line-height:1.55;margin:18px 0 26px}
.moya-volna button{font:inherit;color:inherit;cursor:pointer}
.moya-volna button:disabled{opacity:.55;cursor:default}
.moya-volna button:focus-visible{outline:2px solid #f4c5d5;outline-offset:3px}
.moya-volna .wave-actions{display:flex;gap:12px;flex-wrap:wrap}
.moya-volna .wave-actions button{border:1px solid color-mix(in srgb,var(--wave-cover-color) 36%,white);border-radius:999px;background-color:color-mix(in srgb,var(--wave-cover-color) 22%,var(--wave-ink));padding:10px 18px;font-weight:700;transition:background-color .65s,border-color .65s}
.moya-volna .wave-actions .wave-start{color:#15111a;background-color:color-mix(in srgb,var(--wave-cover-color) 40%,white)}
.moya-volna .wave-status{min-height:26px;margin-top:18px;color:#e3d6fa}
.moya-volna .wave-list{margin:0;padding:0;list-style:none}
.moya-volna .wave-row{width:100%;display:grid;grid-template-columns:48px minmax(0,1.4fr) minmax(0,1fr) auto;align-items:center;gap:14px;text-align:left;background:transparent;border:0;border-bottom:1px solid #3c3250;padding:9px 5px}
.moya-volna .wave-row:hover:not(:disabled){background:#302644}
.moya-volna .wave-row img,.moya-volna .wave-cover{width:48px;height:48px;object-fit:contain;background:#342843;border-radius:4px}
.moya-volna .wave-track>*{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.moya-volna .wave-track span,.moya-volna .wave-reason{font-size:.875em;color:#d0bfe7}
.moya-volna .wave-play{color:#f4c5d5;margin-right:8px}
@media(prefers-reduced-motion:reduce){.moya-volna .wave-header,.moya-volna .wave-actions button{transition:none}}
@media(max-width:560px){.moya-volna .wave-reason{display:none}.moya-volna .wave-row{grid-template-columns:48px minmax(0,1fr) auto}}
`;

function render() {
  return Spicetify.React.createElement(WavePage);
}
