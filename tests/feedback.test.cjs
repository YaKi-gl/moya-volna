const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const source = fs.readFileSync(path.join(__dirname, "..", "learning.js"), "utf8");

function makePlayer(saved = "[]") {
  let time = 1700000000000;
  let progress = 0;
  let uri;
  let sample;
  const events = {};
  const player = {
    get data() { return { item: { uri } }; },
    getProgress: () => progress,
    isPlaying: () => true,
    addEventListener: (name, callback) => { events[name] = callback; }
  };
  const ctx = vm.createContext({
    Date: { now: () => time },
    performance: { now: () => time },
    Spicetify: { Player: player },
    localStorage: { getItem: () => saved, setItem: () => {} },
    setInterval: (callback) => { sample = callback; }
  });
  vm.runInContext(source, ctx);
  const learning = ctx.moyaVolnaLearning;
  return {
    learning,
    play(trackUri, artist = "artist") {
      learning.prepare({ uri: trackUri, duration_ms: 100000, artists: [{ id: artist }], waveGenres: ["ambient"] }, []);
      uri = trackUri;
      progress = 0;
      events.songchange();
    },
    advance(seconds) {
      for (let i = 0; i < seconds * 2; i++) {
        time += 500;
        progress += 500;
        sample();
      }
    },
    externalChange() {
      uri = "external";
      progress = 0;
      events.songchange();
    }
  };
}

test("a single immediate skip affects the active session only", () => {
  const { learning, play } = makePlayer();
  learning.startSession();
  play("skip");
  learning.finishCurrent("skip");
  assert(learning.profile().skipped.has("skip"));
  assert(learning.profile().artists.get("artist") < 0);
  assert(learning.profile().genres.get("ambient") < 0);
  learning.endSession();
  assert(!learning.profile().skipped.has("skip"));
  assert.equal(learning.profile().artists.size, 0);
});

test("repeated skips across sessions earn persistent weight and listening can reset them", () => {
  const { learning, play, advance } = makePlayer();
  learning.startSession();
  play("track");
  advance(3);
  learning.finishCurrent("skip");
  learning.endSession();
  assert(!learning.profile().skipped.has("track"));
  learning.startSession();
  play("track");
  advance(8);
  learning.finishCurrent("skip");
  learning.endSession();
  assert(learning.profile().skipped.has("track"));
  learning.startSession();
  play("track");
  advance(66);
  learning.endSession();
  assert(!learning.profile().skipped.has("track"));
  assert(learning.profile().artists.get("artist") > 0);
});

test("track changes, stopping the wave and natural transitions are not skips", () => {
  const { learning, play, advance, externalChange } = makePlayer();
  learning.startSession();
  play("external-change");
  advance(2);
  externalChange();
  play("natural");
  advance(1);
  learning.finishCurrent("transition");
  play("stop");
  advance(1);
  learning.endSession();
  assert.equal(learning.profile().skipped.size, 0);
  assert.equal(learning.profile().artists.size, 0);
});

test("legacy skip history without a session no longer blocks tracks", () => {
  const saved = JSON.stringify([{ uri: "legacy", artists: ["artist"], time: 1700000000000, value: -1 }]);
  const { learning } = makePlayer(saved);
  learning.startSession();
  assert(!learning.profile().skipped.has("legacy"));
  assert.equal(learning.profile().artists.size, 0);
});
