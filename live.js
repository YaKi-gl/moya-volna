(() => {
  let session = null;

  const uriOf = (track) => track?.uri || track?.id;
  const currentItem = () => globalThis.Spicetify?.Player?.data?.item;
  const isCurrent = (uri) => currentItem()?.uri === uri || currentItem()?.linked_from?.uri === uri;

  const volumeFloor = 0.18;
  const volumeMatches = (a, b) => Math.abs(a - b) < 0.008;
  let restoring;

  function writeVolume(player, value, onFailure) {
    try {
      const result = player.setVolume(value);
      result?.catch?.(onFailure);
    } catch {
      onFailure();
    }
  }

  function setGain(active, gain) {
    const player = globalThis.Spicetify?.Player;
    if (active.volumeOverride || restoring || !player?.setVolume || !player.getVolume) return;
    try {
      const current = player.getVolume();
      if (!Number.isFinite(current) || current <= 0 || current > 1 || player.getMute?.()) {
        active.volume = undefined;
        active.volumeOverride = true;
        return;
      }
      const state = active.volume ??= { base: current, confirmed: current };
      if (state.pending !== undefined && volumeMatches(current, state.pending)) {
        state.confirmed = current;
        state.pending = undefined;
      }
      if (!volumeMatches(state.confirmed, current)) {
        active.volume = undefined;
        active.volumeOverride = true;
        return;
      }
      const target = state.base * gain;
      if (state.pending !== undefined || volumeMatches(target, current)) return;
      state.pending = target;
      state.gain = gain;
      writeVolume(player, target, () => {
        if (state.pending === target) state.pending = undefined;
        active.volumeOverride = true;
      });
    } catch {
      active.volumeOverride = true;
    }
  }

  function restoreVolume(active, immediate = false) {
    const state = active.volume;
    active.volume = undefined;
    if (!state) return;
    const player = globalThis.Spicetify?.Player;
    const deadline = Date.now() + 1000;
    const verifyUntil = deadline + 1500;
    let requested = false;
    let late = false;
    function restore() {
      if (restoring !== state) return;
      try {
        const current = player?.getVolume?.();
        const unchanged = volumeMatches(state.confirmed, current);
        const acknowledged = volumeMatches(state.pending, current);
        const atBase = volumeMatches(state.base, current);
        if (!player?.getMute?.() && (unchanged || acknowledged || atBase)) {
          const pending = state.pending !== undefined && !acknowledged;
          if (!immediate && !requested && pending && Date.now() < deadline) {
            setTimeout(restore, 50);
            return;
          }
          if (!requested) {
            late = pending;
            if (pending || !atBase) {
              requested = true;
              writeVolume(player, state.base, () => { if (restoring === state) restoring = undefined; });
            }
          } else if (late && acknowledged) {
            late = false;
            writeVolume(player, state.base, () => { if (restoring === state) restoring = undefined; });
          }
          if (!immediate && requested && (late || !atBase) && Date.now() < verifyUntil) {
            setTimeout(restore, 50);
            return;
          }
        }
      } catch { /* Playback is usable even when volume control is unavailable. */ }
      if (restoring === state) restoring = undefined;
    }
    restoring = state;
    restore();
  }

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function fadeSkip(active) {
    if (!isCurrent(active.target) || !Spicetify.Player.isPlaying?.()) return;
    const startGain = active.volume?.gain ?? 1;
    const started = Date.now();
    setGain(active, startGain);
    while (session === active && active.volume && isCurrent(active.target) && Spicetify.Player.isPlaying?.()) {
      const progress = Math.min(1, (Date.now() - started) / 180);
      setGain(active, startGain + (volumeFloor - startGain) * progress);
      if (progress === 1) return;
      await wait(30);
    }
  }

  function stop(reason = "stopped", immediate = false) {
    const active = session;
    if (!active) return;
    session = null;
    clearInterval(active.poll);
    restoreVolume(active, immediate);
    globalThis.removeEventListener?.("pagehide", active.pagehide);
    const player = globalThis.Spicetify?.Player;
    if (player?.removeEventListener) {
      player.removeEventListener("songchange", active.songchange);
    }
    globalThis.document?.removeEventListener("click", active.click, true);
    try { active.events?.removeListener?.("action", active.action); } catch { /* Client versions differ. */ }
    active.onStop?.(reason);
  }

  async function beginNext(active, manual = false) {
    if (session !== active || active.advancing) return;
    active.advancing = true;
    active.fadeInStarted = undefined;
    try {
      if (active.current) active.finish?.(active.current, manual ? "skip" : "transition");
      const track = await active.next();
      if (session !== active) return;
      if (!track) {
        stop("empty");
        Spicetify.Player.pause?.();
        return;
      }
      if (manual && isCurrent(active.target) && Spicetify.Player.isPlaying?.()) {
        await fadeSkip(active);
        if (session !== active) return;
        if (!isCurrent(active.target)) {
          stop("external-play");
          return;
        }
        if (!Spicetify.Player.isPlaying?.()) return;
      }
      const uri = uriOf(track);
      if (!uri) {
        stop("invalid-track");
        return;
      }
      active.current = track;
      active.target = uri;
      const started = await active.play(track);
      if (session !== active) return;
      if (started && active.volume) active.fadeInStarted = Date.now();
      if (!started) stop("play-failed");
    } catch (error) {
      if (session === active) stop(error);
    } finally {
      if (active.fadeInStarted === undefined) restoreVolume(active);
      active.volumeOverride = false;
      active.advancing = false;
    }
  }

  function actionName(event) {
    return String(event?.data?.action || event?.action || event?.type || "").toLowerCase();
  }

  async function start(options = {}) {
    stop("replaced");
    if (!options.first || typeof options.next !== "function" || typeof options.play !== "function") {
      throw new TypeError("start requires first, next(), and play(track)");
    }
    const active = {
      next: options.next,
      play: options.play,
      finish: options.finish,
      onStop: options.onStop,
      current: options.first,
      target: uriOf(options.first),
      advancing: true
    };
    if (!active.target) throw new TypeError("first must be a track object with uri");
    session = active;
    active.pagehide = () => stop("stopped", true);
    globalThis.addEventListener?.("pagehide", active.pagehide);

    const player = globalThis.Spicetify?.Player;
    active.songchange = () => {
      if (session !== active) return;
      if (!currentItem()?.uri || isCurrent(active.target) || active.advancing) return;
      // Another Spotify queue item appeared; keep the session moving without taking over context UI.
      void beginNext(active);
    };
    player?.addEventListener?.("songchange", active.songchange);

    const api = globalThis.Spicetify?.Platform?.PlayerAPI;
    try {
      active.events = api?.getEvents?.();
      if (active.events?.addListener) {
        active.action = (event) => {
          if (session !== active) return;
          const action = actionName(event);
          const contextUri = event?.context?.uri || event?.data?.context?.uri || event?.contextUri;
          if (action === "play" && contextUri && contextUri !== active.target) {
            stop("external-play");
            return;
          }
          if ((action === "skiptonext" || action === "skip-forward") && typeof event.preventDefault === "function") {
            event.preventDefault();
            void beginNext(active, true);
          }
        };
        active.events.addListener("action", active.action);
      }
    } catch { /* Native action events are optional across Spotify versions. */ }

    active.click = (event) => {
      if (session !== active || !event.target?.closest?.('[data-testid="control-button-skip-forward"]')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void beginNext(active, true);
    };
    globalThis.document?.addEventListener("click", active.click, true);

    active.poll = setInterval(() => {
      if (session !== active || active.advancing) return;
      if (!isCurrent(active.target)) {
        if (currentItem()?.uri) void beginNext(active);
        return;
      }
      const duration = Number(player?.getDuration?.());
      const progress = Number(player?.getProgress?.());
      const playing = player?.isPlaying?.();
      const remaining = duration - progress;
      if (active.fadeInStarted !== undefined) {
        const fade = (Date.now() - active.fadeInStarted) / 400;
        if (playing && active.volume && fade < 1) {
          setGain(active, volumeFloor + (1 - volumeFloor) * fade);
        } else {
          restoreVolume(active);
          active.fadeInStarted = undefined;
        }
      } else if (playing && duration > 1000 && Number.isFinite(remaining) && remaining <= 750) {
        const fade = Math.max(0, (remaining - 110) / 640);
        setGain(active, volumeFloor + (1 - volumeFloor) * fade);
      } else {
        restoreVolume(active);
        active.volumeOverride = false;
      }
      if (playing && duration > 1000 && Number.isFinite(remaining) && remaining <= 110) void beginNext(active);
    }, 50);

    try {
      if (!await active.play(active.current)) {
        if (session === active) stop("play-failed");
        return false;
      }
      return session === active;
    } catch (error) {
      if (session === active) stop(error);
      throw error;
    } finally {
      active.advancing = false;
    }
  }

  globalThis.moyaVolnaLive = { start, stop: () => stop("stopped") };
})();
