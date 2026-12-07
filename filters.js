// Search hints and evidence-based post-filtering for optional discovery filters.
const waveFilterHintMap = {
  mood: {
    sad: { filter: "melancholy", genre: "acoustic", reason: "Грустное настроение", phrases: ["melancholy piano", "sad acoustic", "грустное пианино"] },
    positive: { filter: "happy", genre: "dance pop", reason: "Весёлое настроение", phrases: ["feel good pop", "upbeat funk", "весёлая поп музыка"] },
    calm: { filter: "calm", genre: "ambient", reason: "Спокойное настроение", phrases: ["peaceful piano", "ambient piano", "meditation music", "спокойное пианино"] },
    energetic: { filter: "high energy", genre: "electro house", reason: "Драйвовое настроение", phrases: ["high energy edm", "energetic rock", "драйвовый рок"] }
  },
  activity: {
    work: { filter: "deep focus", genre: "minimal ambient", reason: "Для работы", phrases: ["music for studying", "study beats", "музыка для работы"] },
    road: { filter: "driving", genre: "classic rock", reason: "В дорогу", phrases: ["road trip rock", "driving playlist", "музыка в дорогу"] },
    workout: { filter: "workout", genre: "hardstyle", reason: "Для тренировки", phrases: ["workout music", "running beats", "музыка для тренировки"] },
    gaming: { filter: "gaming soundtrack", genre: "synthwave", reason: "Для игры", phrases: ["video game soundtrack", "gaming music", "музыка для игр"] },
    sleep: { filter: "sleep", genre: "ambient piano", reason: "Для сна", phrases: ["sleep music", "music for sleep", "музыка для сна"] },
    chill: { filter: "chill", genre: "lo-fi beats", reason: "Для отдыха", phrases: ["chill beats", "lo fi beats", "музыка для отдыха"] }
  },
  language: {
    foreign: { filter: "English", reason: "Иностранная музыка", weight: 2.1, phrases: ["foreign music"] },
    russian: { filter: "Russian", reason: "Русскоязычная музыка", weight: 2.1, phrases: ["russian songs", "русские песни"] }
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
    queries.push({ filter: preset.filter, reason: preset.reason, weight: 1.7 });
    queries.push({ ...match, genre: preset.genre, phrases: preset.phrases, filter: 'genre:"' + preset.genre + '"' });
  }
  if (mood && activity) {
    queries.push({
      filter: mood.filter + ' genre:"' + activity.genre + '"',
      reason: mood.reason + " / " + activity.reason.toLowerCase(),
      weight: 2.2,
      genre: activity.genre
    });
  }
  if (language) queries.unshift({ ...language });
  return queries;
}

function waveNativeFilterQueries(queries) {
  return queries.flatMap((query) => {
    return [query, ...(query.phrases || []).map((filter) => ({ ...query, filter }))];
  });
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

const waveMoodGenres = {
  sad: /\b(melanchol\w*|sadcore|slowcore|emo|dark ambient)\b/i,
  positive: /\b(feel good|dance pop|disco|funk|tropical house)\b/i,
  calm: /\b(ambient|lo fi|meditation|bossa nova|soft jazz|quiet storm|calm piano)\b/i,
  energetic: /\b(hardstyle|drum and bass|drum n bass|hard rock|metal|hardcore|speedcore|electro house|phonk)\b/i
};
const waveActivityGenres = {
  work: /\b(lo fi|minimal ambient|ambient piano|study beats|deep focus|soft jazz)\b/i,
  road: /\b(classic rock|road trip|heartland rock|americana)\b/i,
  workout: /\b(hardstyle|hardcore|drum and bass|drum n bass|speedcore|phonk|workout music)\b/i,
  gaming: /\b(synthwave|chiptune|video game music|game soundtrack)\b/i,
  sleep: /\b(ambient|lullab\w*|meditation|sleep music|calm piano)\b/i,
  chill: /\b(lo fi|downtempo|chillout|bossa nova|soft jazz|ambient)\b/i
};
function waveStyleLabel(value, preset) {
  const words = " " + value.replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";
  return preset?.phrases.some((phrase) => words.includes(" " + phrase + " "));
}

function waveStyleEvidence(track, settings) {
  const { mood, activity } = settings;
  const normalize = (genre) => String(genre).trim().toLowerCase().replace(/[-_]/g, " ");
  const styles = (track.waveGenres || []).map(normalize).join(" / ");
  const queryStyles = (track.waveQueryGenres || []).map(normalize).join(" / ");
  const album = normalize(track.album?.name || track.albumOfTrack?.name || "");
  const moodFit = waveMoodGenres[mood]?.test(styles);
  const activityFit = waveActivityGenres[activity]?.test(styles);
  const explicitlyHeavy = waveMoodGenres.energetic.test(styles);
  if (!moodFit && mood === "calm" && explicitlyHeavy) return null;
  if (!activityFit && activity === "sleep" && explicitlyHeavy) return null;

  // A text search retrieves candidates. Require style evidence from metadata or a structured genre query.
  const title = normalize(track.name || "");
  const moodPreset = waveFilterHintMap.mood[mood];
  const activityPreset = waveFilterHintMap.activity[activity];
  const moodHint = waveStyleLabel(album, moodPreset) || waveStyleLabel(title, moodPreset)
    || waveMoodGenres[mood]?.test(queryStyles)
    || (mood === "calm" && /^(calm piano|soft piano|sleep music|music for sleep|deep sleep)$/.test(album))
    || (mood === "sad" && album === "sad piano");
  const activityHint = waveStyleLabel(album, activityPreset) || waveStyleLabel(title, activityPreset)
    || waveActivityGenres[activity]?.test(queryStyles)
    || (activity === "sleep" && /^(deep sleep|ambient piano|lullabies)$/.test(album))
    || (activity === "work" && /^(deep focus|study music)$/.test(album));
  const moodEvidence = moodFit ? 2 : moodHint || (mood && track.waveMoodMatch === mood) ? 1 : 0;
  const activityEvidence = activityFit ? 2 : activityHint || (activity && track.waveActivityMatch === activity) ? 1 : 0;
  if ((mood && !moodEvidence) || (activity && !activityEvidence)) return null;
  return moodEvidence + activityEvidence;
}

async function filterWaveCandidates(ranked, settings = {}) {
  if (!Array.isArray(ranked) || !ranked.length) return [];
  const language = settings.language;
  const needLyrics = language === "foreign" || language === "russian";
  const input = ranked.flatMap((track) => {
    const evidence = waveStyleEvidence(track, settings);
    return evidence === null ? [] : [{ track, evidence }];
  });
  const results = new Array(input.length);
  let nextIndex = 0;
  async function inspectNext() {
    while (nextIndex < input.length) {
      const index = nextIndex++;
      const { track, evidence } = input[index];
      const metadata = needLyrics ? waveFilterMetadataLanguage(track) : null;
      const lyrics = needLyrics && !metadata ? await waveFilterText(track.uri) : null;
      const vocalLanguage = waveFilterLanguageCode(lyrics?.language) || waveFilterLanguageFromLyrics(lyrics?.text);
      if (needLyrics && (metadata || vocalLanguage) !== language) continue;
      results[index] = { ...track, score: (Number(track.score) || 0) + evidence * 1.2 };
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, input.length) }, inspectNext));
  return results.filter(Boolean).sort((a, b) => b.score - a.score);
}
