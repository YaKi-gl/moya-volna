(() => {
  let session = null;

  const uriOf = (track) => track?.uri || track?.id;
  const currentItem = () => globalThis.Spicetify?.Player?.data?.item;
  const isCurrent = (uri) => currentItem()?.uri === uri || currentItem()?.linked_from?.uri === uri;

  function stop(reason = "stopped") {
    const active = session;
    if (!active) return;
    session = null;
    clearInterval(active.poll);
    const player = globalThis.Spicetify?.Player;
    if (player?.removeEventListener) {
      player.removeEventListener("songchange", active.songchange);
    }
    globalThis.document?.removeEventListener("click", active.click, true);
    try { active.events?.removeListener?.("action", active.action); } catch { /* Client versions differ. */ }
    active.onStop?.(reason);
  }

  async function beginNext(active) {
    if (session !== active || active.advancing) return;
    active.advancing = true;
    try {
      if (active.current) active.finish?.(active.current);
      const track = await active.next();
      if (session !== active) return;
      if (!track) {
        stop("empty");
        Spicetify.Player.pause?.();
        return;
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
      if (!started) stop("play-failed");
    } catch (error) {
      if (session === active) stop(error);
    } finally {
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
            void beginNext(active);
          }
        };
        active.events.addListener("action", active.action);
      }
    } catch { /* Native action events are optional across Spotify versions. */ }

    active.click = (event) => {
      if (session !== active || !event.target?.closest?.('[data-testid="control-button-skip-forward"]')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void beginNext(active);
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
      if (player?.isPlaying?.() && duration > 1000 && Number.isFinite(progress) && progress >= duration - 110) {
        void beginNext(active);
      }
    }, 100);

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
