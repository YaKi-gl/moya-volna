const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const bundle = ["filters.js", "index.js"]
  .map((file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8"))
  .join("\n");
const artist = (name, genres = []) => ({ id: name, name, genres });
const track = (id, name, lead, properties = {}) => ({
  uri: "spotify:track:" + String(id).padStart(22, "0"), name, artists: [lead], ...properties
});

function load(Spicetify = {}) {
  const context = vm.createContext({ Spicetify });
  vm.runInContext(bundle, context);
  return context;
}

test("filters both axes, rejects bare search hits, and collapses generic titles", async () => {
  const ambient = artist("Ambient", ["ambient piano"]);
  const metal = artist("Metal", ["heavy metal"]);
  const known = track(1, "Saved", metal);
  const preferred = track(10, "Other saved", ambient);
  const fitting = track(2, "Quiet piece", ambient);
  const loud = track(3, "Sleep", metal);
  const unverified = track(4, "Calm", artist("Unknown"));
  const duplicateA = track(5, "Deep Focus", artist("A", ["ambient piano"]), { album: { name: "Deep Sleep" } });
  const duplicateB = track(6, "Deep Focus", artist("B", ["ambient piano"]), { album: { name: "Deep Sleep" } });
  const context = load({
    Platform: { LibraryAPI: { getTracks: async () => ({ items: [known, preferred] }) } },
    CosmosAsync: { get: async (url) => {
      const query = new URL(url).searchParams.get("q");
      if (query === "calm" || query === "sleep") return { tracks: { items: [unverified] } };
      if (query === 'artist:"Metal"') return { tracks: { items: [loud, fitting] } };
      return { tracks: { items: [loud, fitting, duplicateA, duplicateB] } };
    } }
  });
  const mix = await context.buildWave([], "liked", { mood: "calm", activity: "sleep" });
  assert.deepEqual(Array.from(mix.tracks, ({ name }) => name), ["Quiet piece", "Deep Focus", "Other saved"]);
});

test("uses native search after filtering, and does not treat its search terms as evidence", async () => {
  const liked = track(10, "Saved", artist("Heavy", ["heavy metal"]));
  const noise = Array.from({ length: 12 }, (_, index) => track(20 + index, "Noise " + index, liked.artists[0]));
  const emptyHit = track(40, "Sleep", artist("Unknown"));
  const pianist = artist("Pianist");
  const suitable = track(41, "Air", pianist, { albumOfTrack: { name: "Ambient Piano" } });
  const context = load({
    Platform: { LibraryAPI: { getTracks: async () => ({ items: [liked, track(42, "Saved piece", pianist)] }) } },
    CosmosAsync: { get: async () => ({ tracks: { items: noise } }) },
    GraphQL: { Request: async (_query, variables) => variables.searchTerm ? {
      data: { searchV2: { tracksV2: { items: (
        variables.searchTerm === "Pianist peaceful piano" ? [emptyHit, suitable] : [emptyHit]
      ).map((data) => ({ item: { data } })) } } }
    } : {} }
  });
  const mix = await context.buildWave([], "liked", { mood: "calm", activity: "sleep" });
  assert.deepEqual(Array.from(mix.tracks, ({ uri }) => uri), [suitable.uri]);
});

test("uses deeper results on refill and excludes tracks already heard", async () => {
  const lead = artist("Artist");
  const liked = track(1, "Saved", lead);
  const heard = track(2, "First", lead);
  const next = track(3, "Second", lead);
  const context = load({
    Platform: { LibraryAPI: { getTracks: async () => ({ items: [liked] }) } },
    CosmosAsync: { get: async (url) => new URL(url).searchParams.has("offset")
      ? { tracks: { items: [next] } }
      : { tracks: { items: [heard], next: true } }
    }
  });
  const mix = await context.buildWave([heard], "liked", {}, true);
  assert.deepEqual(Array.from(mix.tracks, ({ uri }) => uri), [next.uri]);
});

test("live ranking updates already collected candidates from artist and genre feedback", async () => {
  const context = load();
  const a = { ...track(1, "A", artist("A")), score: 3, waveGenres: ["ambient"] };
  const b = { ...track(2, "B", artist("A")), score: 3.2, waveGenres: ["ambient"] };
  const c = { ...track(3, "C", artist("C")), score: 2, waveGenres: ["synthwave"] };
  const d = { ...track(4, "D", artist("D")), score: 2, waveGenres: ["ambient"] };
  const feedback = { artists: new Map(), genres: new Map(), skipped: new Set() };
  context.moyaVolnaLearning = { profile: () => feedback };
  const source = context.createLiveWaveSource({ tracks: [a, b, c, d] }, async () => ({ tracks: [] }));
  source.remember(a);
  assert.equal((await source.next()).uri, c.uri);
  feedback.genres.set("ambient", 1);
  assert.equal((await source.next()).uri, d.uri);
  feedback.artists.set("A", 1);
  assert.equal((await source.next()).uri, b.uri);
  feedback.skipped.add(b.uri);
  assert.equal((await source.next()).uri, d.uri);
});

test("live refill only starts once and discards results from replaced settings", async () => {
  const context = load();
  const lead = artist("Artist");
  const start = track(1, "Start", lead);
  const stale = track(2, "Stale", lead);
  const replacement = track(3, "Replacement", lead);
  let resolve;
  let requests = 0;
  const source = context.createLiveWaveSource({ tracks: [start] }, () => {
    requests++;
    return new Promise((done) => { resolve = done; });
  });
  source.remember(start);
  const first = source.next();
  const second = source.next();
  assert.equal(requests, 1);
  source.replace({ tracks: [replacement] }, async () => ({ tracks: [] }));
  resolve({ tracks: [stale] });
  assert.equal((await first).uri, replacement.uri);
  assert.equal((await second).uri, replacement.uri);
});

test("repeat plays do not outweigh distinct tracks and search order is stable", async () => {
  const repeats = artist("Repeats");
  const distinct = artist("Distinct");
  const favorite = track(1, "Repeated track", repeats);
  const recent = [
    ...Array.from({ length: 10 }, () => ({ track: favorite })),
    ...Array.from({ length: 6 }, (_, index) => ({ track: track(10 + index, "Track " + index, distinct) }))
  ];
  const recommendations = {
    'artist:"Repeats"': track(30, "New repeated artist", repeats),
    'artist:"Distinct"': track(31, "New distinct artist", distinct)
  };
  async function run(delay) {
    const context = load({ CosmosAsync: { get: async (url) => {
      if (url.includes("recently-played")) return { items: recent };
      if (!url.includes("/search")) return { items: [] };
      const query = new URL(url).searchParams.get("q");
      if (query === delay) await new Promise((resolve) => setImmediate(resolve));
      return { tracks: { items: [recommendations[query]].filter(Boolean) } };
    } } });
    const result = await context.buildWave();
    return Array.from(result.tracks, ({ name }) => name);
  }
  const expected = ["New distinct artist", "New repeated artist"];
  assert.deepEqual(await run('artist:"Repeats"'), expected);
  assert.deepEqual(await run('artist:"Distinct"'), expected);
});

test("calm alone finds piano tracks through native search when Web API search fails", async () => {
  const unknown = artist("Unknown");
  const peaceful = track(51, "Peaceful Piano for Reading", unknown);
  const albumMatch = track(52, "Petals", unknown, { albumOfTrack: { name: "Evening Ambient Piano" } });
  const unrelated = track(53, "Calm", unknown);
  const heavy = track(54, "Peaceful Piano", artist("Heavy", ["heavy metal"]));
  const context = load({
    Platform: { LibraryAPI: { getTracks: async () => ({ items: [track(55, "Saved piece", unknown)] }) } },
    CosmosAsync: { get: async () => { throw Error("Web API unavailable"); } },
    GraphQL: { Request: async (_query, variables) => ({
      data: { searchV2: { tracksV2: { items: (
        variables.searchTerm === "peaceful piano" ? [peaceful, heavy] :
        variables.searchTerm === "ambient piano" ? [albumMatch] : [unrelated]
      ).map((data) => ({ item: { data } })) } } }
    }) }
  });
  const result = await context.buildWave([], "personal", { mood: "calm" });
  assert.deepEqual(Array.from(result.tracks, ({ uri }) => uri).sort(), [peaceful.uri, albumMatch.uri]);
  await assert.rejects(context.buildWave([], "personal", { mood: "calm", activity: "sleep" }), /не нашлось треков/);
});

test("the wave shows only the current track while upcoming candidates stay hidden", () => {
  const stateMix = { tracks: [track(99, "Upcoming track", artist("Hidden"))], summary: "", live: true };
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [Array.isArray(initial?.tracks) ? stateMix : initial, () => {}],
    useEffect: () => {},
    useRef: (current) => ({ current })
  };
  const context = load({ React: react });
  vm.runInContext('useWaveVisual = () => ({ color: null, title: "Current track", lyric: {}, artwork: [] });', context);
  const markup = JSON.stringify(context.WavePage());
  assert.match(markup, /Current track/);
  assert.match(markup, /Выключить волну/);
  assert.doesNotMatch(markup, /Upcoming track|wave-list/);
});

test("playback starts a single track without sending upcoming candidates to Spotify", async () => {
  const current = track(98, "Current track", artist("Playing"));
  let contextItems;
  const context = load({
    Player: { data: { item: current } },
    Platform: { PlayerAPI: { play: async ({ pages }) => { contextItems = pages[0].items; } } }
  });
  assert(await context.playWaveContext(current));
  assert.deepEqual(Array.from(contextItems, ({ uri }) => uri), [current.uri]);
});

test("the same filters produce different recommendations for different listeners", async () => {
  const electronic = artist("Circuit", ["electro house"]);
  const guitar = artist("Amp", ["hard rock"]);
  const related = artist("New circuit", ["electro house"]);
  const unrelated = artist("Unrelated");
  const a = track(101, "Circuit track", electronic);
  const b = track(102, "Amp track", guitar);
  const c = track(103, "New circuit track", related);
  const generic = track(104, "High Energy EDM", unrelated, { album: { name: "Workout Music" } });
  async function pick(lead) {
    const context = load({
      Platform: { LibraryAPI: { getTracks: async () => ({ items: [track(110, "Saved", lead)] }) } },
      CosmosAsync: { get: async () => ({ tracks: { items: [generic, a, b, c] } }) }
    });
    const result = await context.buildWave([], "liked", { mood: "energetic" });
    return Array.from(result.tracks, ({ uri }) => uri);
  }
  assert.deepEqual(await pick(electronic), [a.uri, c.uri, track(110, "", electronic).uri]);
  assert.deepEqual(await pick(guitar), [b.uri, track(110, "", guitar).uri]);
});

test("personal mode uses recent artists, while liked mode keeps its own profile", async () => {
  const saved = artist("Saved");
  const recent = artist("Recent");
  const available = track(120, "Melancholy Piano", recent, { language: "ru" });
  const unrelated = track(122, "Sad Acoustic", artist("Other"), { language: "ru" });
  const context = load({
    Platform: { LibraryAPI: { getTracks: async () => ({ items: [track(121, "Favorite piece", saved)] }) } },
    CosmosAsync: { get: async (url) => {
      if (url.includes("recently-played")) return { items: [{ track: track(123, "Recent piece", recent) }] };
      if (url.includes("/search")) return { tracks: { items: [unrelated, available] } };
      return { items: [] };
    } }
  });
  const settings = { mood: "sad", language: "russian" };
  const result = await context.buildWave([], "personal", settings);
  assert.deepEqual(Array.from(result.tracks, ({ uri }) => uri), [available.uri]);
  await assert.rejects(context.buildWave([], "liked", settings), /связанных с твоей музыкой/);
  await assert.rejects(context.buildWave([], "personal", { ...settings, language: "foreign" }), /связанных с твоей музыкой/);
});

test("filtered playback can use a matching favorite when catalog discovery is unavailable", async () => {
  const favorite = track(130, "A story", artist("Artist", ["ambient"]), { language: "en" });
  const unavailable = track(131, "Peaceful Piano", favorite.artists[0], { is_playable: false, language: "en" });
  const context = load({
    Platform: { LibraryAPI: { getTracks: async () => ({ items: [favorite, unavailable] }) } },
    CosmosAsync: { get: async () => { throw Error("API unavailable"); } }
  });
  const settings = { mood: "calm", language: "foreign" };
  const result = await context.buildWave([], "liked", settings);
  assert.deepEqual(Array.from(result.tracks, ({ uri }) => uri), [favorite.uri]);
  await assert.rejects(context.buildWave([favorite], "liked", settings, true), /не нашлось|Поиск Spotify недоступен/);
});

test("a generic mood playlist is never substituted for an empty listening profile", async () => {
  const context = load({ CosmosAsync: { get: async () => ({ items: [] }) } });
  await assert.rejects(context.buildWave([], "personal", { mood: "calm" }), /Для персональной волны/);
});

test("partial catalog results retain the saved track's verified language and album", async () => {
  const saved = track(140, "A story", artist("Pianist"), {
    language: "ru", album: { name: "Peaceful Piano" }
  });
  const result = track(140, "A story", saved.artists[0]);
  const context = load({
    Platform: { LibraryAPI: { getTracks: async () => ({ items: [saved] }) } },
    CosmosAsync: { get: async (url) => {
      if (url.includes("/search")) return { tracks: { items: [result] } };
      return { items: [] };
    } }
  });
  for (const mode of ["personal", "liked"]) {
    const mix = await context.buildWave([], mode, { mood: "calm", language: "russian" });
    assert.deepEqual(Array.from(mix.tracks, ({ uri }) => uri), [saved.uri]);
    await assert.rejects(context.buildWave([], mode, { mood: "calm", language: "foreign" }), /не нашлось/);
  }
});

test("switching to liked mode clears the outgoing wave's temporary feedback before searching", async () => {
  const calls = [];
  let refIndex = 0;
  let previousSkip = true;
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: [0, 4].includes(refIndex++) ? {} : null })
  };
  const context = load({ React: react });
  context.moyaVolnaLive = {
    stop: () => { calls.push("stop"); previousSkip = false; },
    start: () => { calls.push("start"); }
  };
  context.buildWave = async (_previous, mode) => {
    calls.push(mode);
    assert.equal(previousSkip, false);
    return { tracks: [track(150, "Favorite match", artist("Artist"))] };
  };
  vm.runInContext('useWaveVisual = () => ({ color: null, title: "", lyric: {}, artwork: [] });', context);
  function find(node) {
    if (node?.type === "button" && node.children.includes("По любимым")) return node;
    for (const child of node?.children || []) {
      const match = find(child);
      if (match) return match;
    }
  }
  await find(context.WavePage()).props.onClick();
  assert.deepEqual(calls, ["stop", "liked", "start"]);
});
