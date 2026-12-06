// Search hints and evidence-based post-filtering for optional discovery filters.
const waveFilterHintMap = {
  mood: {
    sad: { filter: "melancholy", genre: "acoustic", reason: "Грустное настроение" },
    positive: { filter: "happy", genre: "dance pop", reason: "Весёлое настроение" },
    calm: { filter: "calm", genre: "ambient", reason: "Спокойное настроение" },
    energetic: { filter: "high energy", genre: "electro house", reason: "Драйвовое настроение" }
  },
  activity: {
    work: { filter: "deep focus", genre: "minimal ambient", reason: "Для работы" },
    road: { filter: "driving", genre: "classic rock", reason: "В дорогу" },
    workout: { filter: "workout", genre: "hardstyle", reason: "Для тренировки" },
    gaming: { filter: "gaming soundtrack", genre: "synthwave", reason: "Для игры" },
    sleep: { filter: "sleep", genre: "ambient piano", reason: "Для сна" },
    chill: { filter: "chill", genre: "lo-fi beats", reason: "Для отдыха" }
  },
  language: {
    foreign: { filter: "English", reason: "Иностранная музыка", weight: 2.1 },
    russian: { filter: "Russian", reason: "Русскоязычная музыка", weight: 2.1 },
    instrumental: { filter: "instrumental", reason: "Инструментальная музыка", weight: 2.4, instrumental: true }
  }
};

function waveFilterQueries(settings = {}) {
  const queries = [];
  const mood = waveFilterHintMap.mood[settings.mood];
  const activity = waveFilterHintMap.activity[settings.activity];
  const language = waveFilterHintMap.language[settings.language];
  for (const [axis, preset] of [["mood", mood], ["activity", activity]]) {
    if (!preset) continue;
    const match = { [axis]: settings[axis], reason: preset.reason, weight: 2.4 };
    queries.push({ ...match, filter: preset.filter });
    queries.push({ ...match, filter: 'genre:"' + preset.genre + '"' });
  }
  if (mood && activity) {
    queries.push({
      filter: mood.filter + ' genre:"' + activity.genre + '"',
      reason: mood.reason + " / " + activity.reason.toLowerCase(),
      weight: 2.6,
      mood: settings.mood,
      activity: settings.activity
    });
  }
  if (language) queries.unshift({ ...language });
  if (settings.language === "instrumental") {
    const use = { sleep: "sleep piano", work: "focus piano", chill: "chill guitar",
      workout: "workout beats", gaming: "game soundtrack", road: "driving music" }[settings.activity];
    const cue = use || { sad: "melancholy piano", calm: "calm piano", positive: "upbeat guitar",
      energetic: "energetic electronic" }[settings.mood] || "solo piano";
    queries.unshift({ ...language, filter: cue + " instrumental", mood: mood ? settings.mood : undefined,
      activity: activity ? settings.activity : undefined });
  }
  return queries;
}

const waveFilterLyricsCache = new Map();
function waveFilterText(uri) {
  if (waveFilterLyricsCache.has(uri)) return waveFilterLyricsCache.get(uri);
  const request = (async () => {
    const id = /^spotify:track:([a-zA-Z0-9]{22})$/.exec(uri || "")?.[1];
    if (!id || !globalThis.Spicetify?.CosmosAsync?.get) return null;
    try {
      const response = await Spicetify.CosmosAsync.get(
        "https://spclient.wg.spotify.com/color-lyrics/v2/track/" + id +
        "?format=json&vocalRemoval=false&market=from_token"
      );
      const lyrics = response?.lyrics;
      if (!Array.isArray(lyrics?.lines)) return null;
      const text = lyrics.lines.map((line) => line.words || "").join(" ").trim();
      return text || lyrics.language ? { text, language: lyrics.language } : null;
    } catch {
      return null;
    }
  })();
  waveFilterLyricsCache.set(uri, request);
  void request.then((text) => {
    if (!text) waveFilterLyricsCache.delete(uri);
    while (waveFilterLyricsCache.size > 128) waveFilterLyricsCache.delete(waveFilterLyricsCache.keys().next().value);
  });
  return request;
}

const waveLanguageNames = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
function waveFilterLanguageCode(value) {
  if (typeof value !== "string") return null;
  const code = value.trim().toLowerCase().split(/[-_]/)[0];
  if (/^(ru|rus|russian|русск(?:ий|ая|ое|ие))$/u.test(code)) return "russian";
  if (/^(instrumental|инструментал|zxx)$/u.test(code)) return "instrumental";
  if (/^(english|foreign)$/.test(code)) return "foreign";
  if (!/^[a-z]{2,3}$/.test(code) || /^(und|mul|qaa)$/.test(code)) return null;
  return waveLanguageNames.of(code) ? "foreign" : null;
}

function waveFilterMetadataLanguage(track) {
  return [track?.language, track?.metadata?.language, track?.album?.language,
    track?.albumOfTrack?.language, track?.external_metadata?.language]
    .map(waveFilterLanguageCode).find(Boolean) || null;
}

const waveRussianWords = new Set("и в не на я ты он она мы вы они это что как но а за да нет мне тебя меня мой твой его её уже ещё был была быть где когда кто весь всё вот так же ли бы чтоб потому если почему люблю любить сердце душа ночь день".split(" "));
const waveLatinWords = new Set("the and you that this with for are not your was have love me my we they she he it in on of to a an is be do dont i'll i'll".split(" "));
function waveFilterLanguageFromLyrics(text) {
  if (!text) return null;
  const cyrillic = (text.match(/[А-ЯЁа-яё]/gu) || []).length;
  const latin = (text.match(/[A-Za-z]/gu) || []).length;
  const cyrWords = (text.toLowerCase().match(/[а-яё]+/gu) || []).filter((word) => waveRussianWords.has(word)).length;
  const latWords = (text.toLowerCase().match(/[a-z]+/gu) || []).filter((word) => waveLatinWords.has(word)).length;
  // Script alone is not enough: Cyrillic lyrics can be Ukrainian or another language.
  if (/[іїєґў]/iu.test(text) && cyrillic >= 12) return "foreign";
  if (cyrWords >= 2 || (cyrillic > 0 && /[ёыэъ]/iu.test(text) && cyrillic >= latin)) return "russian";
  if (latin >= 12 && (latWords >= 2 || latin > cyrillic * 2)) return "foreign";
  return null;
}

const waveMoodWords = {
  sad: /(?:^|[^\p{L}])(sad|lonely|melanchol|heartbreak|goodbye|тоск|груст|печаль|расстав|слез)/iu,
  positive: /(?:^|[^\p{L}])(happy|joy|smile|sunshine|счаст|радост|улыб|весел|весёл)/iu,
  calm: /(?:^|[^\p{L}])(calm|quiet|soft|peaceful|тих|нежн|спокой)/iu,
  energetic: /(?:^|[^\p{L}])(high energy|upbeat|rush|power|энерг|драйв|скорост)/iu
};
const waveActivityWords = {
  work: /(?:^|[^\p{L}])(focus|concentrat|productiv|deep work|сосредоточ|концентрац|работ)/iu,
  road: /(?:^|[^\p{L}])(road|drive|driving|highway|journey|travel|дорог|путь|еду|машин)/iu,
  workout: /(?:^|[^\p{L}])(workout|training|fitness|gym|тренир|трениров|разминк)/iu,
  gaming: /(?:^|[^\p{L}])(gaming|game|soundtrack|arcade|boss battle|игр|саундтрек)/iu,
  sleep: /(?:^|[^\p{L}])(sleep|lullaby|bedtime|dream|колыбель|сон|засып)/iu,
  chill: /(?:^|[^\p{L}])(chill|relax|lo-fi|slow|расслаб|отдых|чил)/iu
};

// A small fallback of specific instrumental recordings from Spotify's catalog.
const waveInstrumentalCatalog = [
  ["4BDNTFqw9ZGwCTpKctG3lD", "3 Gymnopédies: No. 1", "Erik Satie, Pascal Rogé", 190, "soft"],
  ["09w3i7W1nE01rG0T25upaG", "3 Gymnopédies: No. 3", "Erik Satie, Pascal Rogé", 154, "soft"],
  ["4Df5xVNKyGGAUlsD92GVTq", "Gnossienne No. 1", "Erik Satie, Pascal Rogé", 224, "soft"],
  ["67Onr2pkG1XJ7ne1tUQr9L", "Clair de Lune", "Claude Debussy, Peter Frank", 0, "soft"],
  ["17i5jLpzndlQhbS4SrTd0B", "Cello Suite No. 1 in G Major: Prélude", "Johann Sebastian Bach, Yo-Yo Ma", 0, "soft"],
  ["4NsPgRYUdHu2Q5JRNgXYU5", "Sweden", "C418", 215, "game"],
  ["7GgeD9cQSNnbxwfb7Nu5O7", "Derezzed", "Daft Punk", 104, "fast"],
  ["2ebrANtyjUzXoYnT4bddc5", "The Four Seasons: Summer III. Presto", "Antonio Vivaldi", 187, "fast"]
];

function waveInstrumentalFallback(settings, skipped, previousKeys) {
  const group = ["sleep", "chill", "work"].includes(settings.activity) ? "soft"
    : settings.activity === "gaming" ? "game"
    : settings.activity === "workout" ? "fast"
    : settings.mood === "energetic" ? "fast" : "soft";
  const safeGroups = group === "game" ? ["game", "fast"] : group === "soft" ? ["soft", "game"] : ["fast"];
  return waveInstrumentalCatalog
    .filter((entry) => safeGroups.includes(entry[4]))
    .map(([id, name, credits, duration, category]) => ({
      uri: "spotify:track:" + id, name, duration_ms: duration * 1000,
      artists: credits.split(", ").map((name) => ({ id: name, name })),
      reason: "Инструментальная подборка", category
    }))
    .filter((track) => !skipped?.has(track.uri))
    .sort((a, b) => {
      const priority = (track) => Number(track.category === group) * 2 - Number(previousKeys.has(waveTrackKey(track)));
      return priority(b) - priority(a);
    });
}

function waveInstrumentalEvidence(track) {
  return waveFilterMetadataLanguage(track) === "instrumental" || track.is_instrumental === true
    || (Number.isFinite(track.instrumentalness) && track.instrumentalness >= 0.97);
}

function waveInstrumentalPriority(track) {
  if (waveInstrumentalEvidence(track)) return 3;
  const title = [track.name, track.album?.name, track.albumOfTrack?.name].filter(Boolean).join(" ");
  if (/\b(instrumental|karaoke|solo piano|piano solo|piano version|piano cover)\b|инструментал|伴奏/iu.test(title)) return 2;
  return track.waveInstrumentalMatch ? 1 : 0;
}

async function filterWaveCandidates(ranked, settings = {}) {
  if (!Array.isArray(ranked) || !ranked.length) return [];
  const language = settings.language;
  const needLyrics = ["foreign", "russian", "instrumental"].includes(language);
  const input = language === "instrumental"
    ? [...ranked].sort((a, b) => waveInstrumentalPriority(b) - waveInstrumentalPriority(a)).slice(0, 40)
    : ranked;
  const results = new Array(input.length);
  let nextIndex = 0;
  async function inspectNext() {
    while (nextIndex < input.length) {
      const index = nextIndex++;
      const track = input[index];
      const metadata = waveFilterMetadataLanguage(track);
      const title = [track.name, track.album?.name, track.albumOfTrack?.name].filter(Boolean).join(" ");
      const inspect = needLyrics && (language === "instrumental" || !metadata);
      const evidence = inspect ? await waveFilterText(track.uri) : null;
      const lyrics = evidence?.text || "";
      const vocalLanguage = waveFilterLanguageCode(evidence?.language) || waveFilterLanguageFromLyrics(lyrics);
      results[index] = { track, metadata, vocalLanguage, text: [title, lyrics].join(" "), lyrics };
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, input.length) }, inspectNext));

  let candidates = results;
  if (language === "russian" || language === "foreign") {
    candidates = candidates.filter((item) => {
      if (item.metadata === "russian" || item.metadata === "foreign") return item.metadata === language;
      if (item.metadata === "instrumental") return false;
      return item.vocalLanguage === language;
    });
  } else if (language === "instrumental") {
    candidates = candidates.filter((item) => {
      if (/\p{L}/u.test(item.lyrics) || item.vocalLanguage === "russian" || item.vocalLanguage === "foreign") return false;
      const musicOnly = /[♪♫♩♬]/u.test(item.lyrics) && /^[♪♫♩♬\s…,·–—-]+$/u.test(item.lyrics);
      return musicOnly || item.vocalLanguage === "instrumental" || waveInstrumentalEvidence(item.track);
    });
  }

  const mood = waveMoodWords[settings.mood];
  const activity = waveActivityWords[settings.activity];
  if (!mood && !activity) return candidates.map(({ track }) => track);

  return candidates.map(({ track, text }) => {
    const moodMatch = mood && track.waveMoodMatch === settings.mood;
    const activityMatch = activity && track.waveActivityMatch === settings.activity;
    const bonus = (moodMatch ? 1.5 : 0) + (activityMatch ? 1.5 : 0)
      + (mood?.test(text) ? 0.6 : 0) + (activity?.test(text) ? 0.6 : 0);
    return { ...track, score: (Number(track.score) || 0) + bonus };
  }).sort((a, b) => b.score - a.score);
}
