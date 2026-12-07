const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const source = ["filters.js", "index.js"]
  .map((file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8"))
  .join("\n");

const moodLabels = {
  "": "", sad: "Melancholy Piano", positive: "Feel Good Pop", calm: "Peaceful Piano", energetic: "High Energy EDM"
};
const activityLabels = {
  "": "", work: "Music for Studying", road: "Road Trip Rock", workout: "Workout Music",
  gaming: "Video Game Soundtrack", sleep: "Sleep Music", chill: "Chill Beats"
};
const languageLabels = { "": "", russian: "ru", foreign: "en" };
const uri = (number) => "spotify:track:" + String(number).padStart(22, "0");
const lead = { id: "artist", name: "Artist" };

test("every settings combination under native-only search and sparse metadata", async () => {
  const failures = [];
  let cases = 0;
  for (const mode of ["personal", "liked"]) {
    for (const [mood, moodLabel] of Object.entries(moodLabels)) {
      for (const [activity, activityLabel] of Object.entries(activityLabels)) {
        for (const [language, code] of Object.entries(languageLabels)) {
          cases++;
          const name = [moodLabel, activityLabel].filter(Boolean).join(" / ") || "A new song";
          const fitting = { uri: uri(2), name, artists: [lead], albumOfTrack: { name }, language: code || "en" };
          const wrongLanguage = { ...fitting, uri: uri(3), name: name + " version", language: code === "ru" ? "en" : "ru" };
          const bareHit = { uri: uri(4), name: "Unrelated song", artists: [{ id: "other", name: "Other" }] };
          const seed = { uri: uri(1), name: "Saved track", artists: [lead] };
          const platform = {
            Platform: { LibraryAPI: { getTracks: async () => ({ items: [seed] }) } },
            CosmosAsync: { get: async () => { throw Error("Web API unavailable"); } },
            GraphQL: { Request: async (_query, variables) => {
              if (variables.searchTerm) {
                const term = variables.searchTerm.toLowerCase();
                const match = [moodLabel, activityLabel].some((label) => label && term === label.toLowerCase())
                  || (!mood && !activity && ["russian", "english", "russian songs", "foreign music"].includes(term));
                const tracks = match ? [bareHit, fitting, wrongLanguage] : [bareHit];
                return { data: { searchV2: { tracksV2: { items: tracks.map((data) => ({ item: { data } })) } } } };
              }
              return { data: { artistUnion: { discography: { topTracks: { items:
                !mood && !activity && !language ? [{ track: fitting }] : [{ track: bareHit }]
              } } } } };
            } }
          };
          const context = vm.createContext({ Spicetify: platform });
          vm.runInContext(source, context);
          const settings = { mood, activity, language };
          try {
            const result = await context.buildWave([], mode, settings);
            assert(result.tracks.some((track) => track.uri === fitting.uri));
            if (mood || activity || language) assert(!result.tracks.some((track) => track.uri === bareHit.uri));
            if (language) assert(!result.tracks.some((track) => track.uri === wrongLanguage.uri));
          } catch (error) {
            failures.push([mode, mood || "any", activity || "any", language || "any"].join("/") + " — " + error.message.split("\n")[0]);
          }
        }
      }
    }
  }
  assert.equal(cases, 210);
  assert.equal(failures.length, 0, failures.join("\n"));
});
