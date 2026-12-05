// Search hints and evidence-based post-filtering for optional discovery filters.
// Settings are plain values: { mood: "sad" | "positive" | "road" | "work",
// language: "foreign" | "russian" | "instrumental" }.

const waveFilterHintMap = {
  mood: {
    sad: { filter: "melancholy", reason: "По настроению: грустное", weight: 2.4, mood: "sad" },
    positive: { filter: "happy", reason: "По настроению: позитивное", weight: 2.4, mood: "positive" },
    road: { filter: "driving", reason: "Для дороги", weight: 2.4, mood: "road" },
    work: { filter: "focus", reason: "Для работы", weight: 2.4, mood: "work" }
  },
  language: {
    foreign: { filter: "English", reason: "Иностранная музыка", weight: 2.1 },
    russian: { filter: "Russian", reason: "Русскоязычная музыка", weight: 2.1 },
    instrumental: { filter: "instrumental", reason: "Инструментальная музыка", weight: 2.4 }
  }
};

function waveFilterQueries(settings = {}) {
  const queries = [];
  const mood = waveFilterHintMap.mood[settings.mood];
  const language = waveFilterHintMap.language[settings.language];
  if (mood) {
    queries.push({ ...mood });
    const genre = { sad: "acoustic", positive: "dance pop", road: "classic rock", work: "ambient" }[settings.mood];
    queries.push({ ...mood, filter: 'genre:"' + genre + '"' });
  }
  if (language) queries.push({ ...language });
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
  sad: /(?:^|[^\p{L}])(sad|lonely|blue|heartbreak|goodbye|cry|pain|grief|тоска|груст|печаль|один|расстав|слез|боль|любовь)/iu,
  positive: /(?:^|[^\p{L}])(happy|joy|smile|sunshine|dance|party|good|хорош|счаст|радост|улыб|танц|лето)/iu,
  road: /(?:^|[^\p{L}])(road|drive|driving|highway|journey|travel|car|дорог|путь|еду|машин|ветер|путешеств)/iu,
  work: /(?:^|[^\p{L}])(focus|study|work|concentrat|ambient|instrumental|читал|работ|учеб|сосредоточ|инструментал|эмбиент)/iu
};

async function filterWaveCandidates(ranked, settings = {}) {
  if (!Array.isArray(ranked) || !ranked.length) return [];
  const language = settings.language;
  const needLyrics = ["foreign", "russian", "instrumental"].includes(language);
  const results = new Array(ranked.length);
  let nextIndex = 0;
  async function inspectNext() {
    while (nextIndex < ranked.length) {
      const index = nextIndex++;
      const track = ranked[index];
      const metadata = waveFilterMetadataLanguage(track);
      const title = [track.name, track.album?.name, track.albumOfTrack?.name].filter(Boolean).join(" ");
      const instrumentalTitle = /\b(instrumental|karaoke)\b|инструментал|伴奏/iu.test(title);
      const inspect = needLyrics && !metadata && (language !== "instrumental" || instrumentalTitle);
      const evidence = inspect ? await waveFilterText(track.uri) : null;
      const lyrics = evidence?.text || "";
      const vocalLanguage = waveFilterLanguageCode(evidence?.language) || waveFilterLanguageFromLyrics(lyrics);
      results[index] = { track, metadata, vocalLanguage, instrumentalTitle, text: [title, lyrics].join(" "), lyrics };
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, ranked.length) }, inspectNext));

  let candidates = results;
  if (language === "russian" || language === "foreign") {
    candidates = candidates.filter((item) => {
      if (item.metadata === "russian" || item.metadata === "foreign") return item.metadata === language;
      if (item.metadata === "instrumental") return false;
      return item.vocalLanguage === language;
    });
  } else if (language === "instrumental") {
    candidates = candidates.filter((item) => {
      if (item.metadata === "instrumental" || item.track?.is_instrumental === true) return true;
      const hasVocalWords = /\p{L}{2}/u.test(item.lyrics);
      if (hasVocalWords) return false;
      // A title tag is useful only when lyrics do not contradict it.
      if (item.instrumentalTitle) return true;
      return false;
    });
  }

  const mood = settings.mood;
  if (waveMoodWords[mood]) {
    candidates = candidates.map((item, index) => {
      const matchedQuery = item.track.waveMoodMatch === mood;
      const lexical = waveMoodWords[mood].test(item.text);
      const score = (Number(item.track.score) || 0) + (matchedQuery ? 1.5 : 0) + (lexical ? 0.6 : 0) - index * 0.0001;
      return { ...item, score, matchedQuery, lexical };
    }).sort((a, b) => b.score - a.score);
  }
  return candidates.map((item) => {
    const { score, matchedQuery, lexical, ...result } = item;
    if (Number.isFinite(score)) result.track = { ...result.track, score };
    return result.track;
  });
}
