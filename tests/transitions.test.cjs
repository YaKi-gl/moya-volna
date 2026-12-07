const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const source = fs.readFileSync(path.join(__dirname, "..", "live.js"), "utf8");

function playerFixture({ volumeApi = true, replacementStarts = true, volumeDelay = 0, rejectVolume = false } = {}) {
  let clock = 0;
  let volume = 0.8;
  let current;
  let progress;
  let playing = true;
  let poll;
  const actions = new Map();
  const timers = [];
  const playLog = [];
  const volumeLog = [];
  const stops = [];
  const player = {
    get data() { return { item: { uri: current } }; },
    getDuration: () => 60000,
    getProgress: () => progress,
    isPlaying: () => playing,
    ...(volumeApi ? {
      getVolume: () => volume,
      getMute: () => volume === 0,
      setVolume: (value) => {
        volumeLog.push(value);
        if (rejectVolume) return Promise.reject(Error("volume unavailable"));
        if (volumeDelay) timers.push({ at: clock + volumeDelay, callback: () => { volume = value; } });
        else volume = value;
      }
    } : {})
  };
  const events = {
    addListener: (name, listener) => actions.set(name, listener),
    removeListener: (name) => actions.delete(name)
  };
  const context = vm.createContext({
    Date: { now: () => clock },
    setTimeout: (callback, delay) => timers.push({ callback, at: clock + delay }),
    setInterval: (callback) => { poll = callback; return 1; },
    clearInterval: () => { poll = undefined; },
    Spicetify: { Player: player, Platform: { PlayerAPI: { getEvents: () => events } } }
  });
  vm.runInContext(source, context);
  const engine = context.moyaVolnaLive;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return {
    actions, playLog, volumeLog, stops, engine,
    get volume() { return volume; },
    set volume(value) { volume = value; },
    set playing(value) { playing = value; },
    skip() {
      let handled = false;
      actions.get("action")?.({ data: { action: "skipToNext" }, preventDefault: () => { handled = true; } });
      assert(handled);
    },
    async start() {
      await engine.start({
        first: { uri: "first" },
        next: () => ({ uri: "next" }),
        play: async ({ uri }) => {
          playLog.push({ uri, volume });
          if (uri !== "first" && !replacementStarts) return false;
          current = uri;
          progress = 0;
          return true;
        },
        onStop: (reason) => stops.push(reason)
      });
    },
    async tick(ms, position = progress) {
      clock += ms;
      progress = position;
      for (let index = timers.length - 1; index >= 0; index--) {
        if (timers[index].at <= clock) timers.splice(index, 1)[0].callback();
      }
      poll?.();
      await settle();
    }
  };
}

test("natural transition lowers the tail, starts the next track quietly and restores volume", async () => {
  const fixture = playerFixture();
  await fixture.start();
  await fixture.tick(50, 59350);
  const early = fixture.volume;
  await fixture.tick(50, 59600);
  assert(fixture.volume < early && fixture.volume > 0);
  await fixture.tick(50, 59900);
  const next = fixture.playLog.at(-1);
  assert.equal(next.uri, "next");
  assert(next.volume < 0.2 && next.volume > 0);
  await fixture.tick(200, 200);
  assert(fixture.volume > next.volume && fixture.volume < 0.8);
  await fixture.tick(250, 450);
  assert.equal(fixture.volume, 0.8);
});

test("manual Next stays responsive and preserves the user's later volume changes", async () => {
  const fixture = playerFixture();
  await fixture.start();
  fixture.skip();
  await fixture.tick(0);
  for (let step = 0; step < 6; step++) await fixture.tick(30);
  assert.equal(fixture.playLog.at(-1).uri, "next");
  assert(fixture.playLog.at(-1).volume < 0.2);
  fixture.volume = 0.32;
  await fixture.tick(50, 50);
  await fixture.tick(500, 550);
  assert.equal(fixture.volume, 0.32);
});

test("pause, seek away and stop restore the previous volume", async () => {
  const fixture = playerFixture();
  await fixture.start();
  await fixture.tick(50, 59600);
  assert(fixture.volume < 0.8);
  fixture.playing = false;
  await fixture.tick(50);
  assert.equal(fixture.volume, 0.8);
  fixture.playing = true;
  await fixture.tick(50, 59650);
  await fixture.tick(50, 35000);
  assert.equal(fixture.volume, 0.8);
  await fixture.tick(50, 59600);
  fixture.engine.stop();
  assert.equal(fixture.volume, 0.8);
  assert.equal(fixture.actions.size, 0);
});

test("failure to play the selected track restores the volume", async () => {
  const fixture = playerFixture({ replacementStarts: false });
  await fixture.start();
  await fixture.tick(50, 59600);
  await fixture.tick(50, 59900);
  assert.equal(fixture.stops.at(-1), "play-failed");
  assert.equal(fixture.volume, 0.8);
});

test("players without volume controls and muted players keep ordinary playback", async () => {
  for (const volumeApi of [false, true]) {
    const fixture = playerFixture({ volumeApi });
    if (volumeApi) fixture.volume = 0;
    await fixture.start();
    fixture.skip();
    await fixture.tick(50);
    assert.equal(fixture.playLog.at(-1).uri, "next");
    assert.deepEqual(fixture.volumeLog, []);
  }
});

test("late volume acknowledgements remain owned after ending the wave", async () => {
  const fixture = playerFixture({ volumeDelay: 240 });
  await fixture.start();
  for (let step = 1; step <= 5; step++) await fixture.tick(50, 59300 + step * 50);
  assert.equal(fixture.volumeLog.length, 1);
  fixture.engine.stop();
  for (let step = 0; step < 12; step++) await fixture.tick(50);
  assert.equal(fixture.volume, 0.8);
  assert.equal(fixture.volumeLog.at(-1), 0.8);
});

test("rejected volume calls fall back to playback at the original volume", async () => {
  const fixture = playerFixture({ rejectVolume: true });
  await fixture.start();
  await fixture.tick(50, 59600);
  await fixture.tick(50, 59900);
  assert.equal(fixture.playLog.at(-1).uri, "next");
  assert.equal(fixture.volume, 0.8);
});

test("restoration follows a volume change still pending at the timeout", async () => {
  const fixture = playerFixture({ volumeDelay: 1500 });
  await fixture.start();
  await fixture.tick(50, 59600);
  fixture.engine.stop();
  for (let step = 0; step < 52; step++) await fixture.tick(50);
  assert.equal(fixture.volume, 0.8);
});

test("pausing during a manual fade does not start the next track", async () => {
  const fixture = playerFixture();
  await fixture.start();
  fixture.skip();
  await fixture.tick(0);
  await fixture.tick(30);
  fixture.playing = false;
  await fixture.tick(30);
  assert.equal(fixture.playLog.at(-1).uri, "first");
  assert.equal(fixture.volume, 0.8);
});
