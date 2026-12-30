const { readFileSync, writeFileSync, renameSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { parseTrack, audiusId } = require("./links.cjs");
const { createCooldowns } = require("./cooldowns.cjs");
const { extname } = require("node:path");
const { audioTypes } = require("./server.cjs");
const historyLimit = 50;

function trackKey(track) {
  if (["apple-music", "audius"].includes(track?.provider) && track.mediaId)
    return track.provider + ":" + track.mediaId;
  return track?.url;
}

function validTrack(track) {
  if (!(
    [
      "youtube",
      "soundcloud",
      "spotify",
      "audius",
      "apple-music",
      "local",
    ].includes(track?.provider) &&
    typeof track.title === "string" &&
    typeof track.url === "string" &&
    (track.provider !== "audius" ||
      (typeof track.mediaId === "string" && audiusId.test(track.mediaId)))
  )) return false;
  try {
    if (track.provider === "local") {
      const url = new URL(track.url);
      return url.protocol === "file:" && !url.search && !url.hash &&
        !url.username && !url.password &&
        Object.hasOwn(audioTypes, extname(decodeURIComponent(url.pathname)).toLowerCase());
    }
    const parsed = parseTrack(track.url);
    return parsed.provider === track.provider &&
      (track.provider !== "youtube" || parsed.mediaId === track.mediaId);
  } catch {
    return false;
  }
}

function validEntry(entry) {
  return (
    typeof entry?.id === "string" && entry.id.length > 0 &&
    validTrack(entry.track) &&
    typeof entry.requester?.source === "string" &&
    typeof entry.requester.id === "string" &&
    typeof entry.requester.name === "string" &&
    (entry.original == null || validTrack(entry.original))
  );
}

class RequestQueue {
  constructor(file, limits) {
    this.file = file;
    this.limits = limits;
    this.cooldowns = createCooldowns();
    this.state = {
      current: null,
      pending: [],
      volume: 65,
      discordVolume: 75,
      discordMonitor: "normal",
      normalizeVolume: true,
      requestsOpen: true,
      recent: [],
      history: [],
      fallbackResume: [],
    };
    let content;
    try {
      content = readFileSync(file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return;
    }
    let saved;
    try {
      saved = JSON.parse(content.replace(/^\uFEFF/, ""));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (
      !Array.isArray(saved?.pending) ||
      !saved.pending.every(validEntry) ||
      (saved.current !== null && !validEntry(saved.current)) ||
      new Set([saved.current, ...saved.pending].filter(Boolean).map((entry) => entry.id)).size !==
        saved.pending.length + Number(Boolean(saved.current)) ||
      !Number.isInteger(saved.volume) ||
      saved.volume < 0 ||
      saved.volume > 100
    ) {
      const preserved = `${file}.corrupt-${randomUUID()}`;
      renameSync(file, preserved);
      this.recoveredFile = preserved;
      return;
    }
    this.state = {
      ...this.state,
      current: saved.current,
      pending: saved.pending,
      volume: saved.volume,
      discordMonitor: ["normal", "discord", "auto"].includes(
        saved.discordMonitor,
      )
        ? saved.discordMonitor
        : "normal",
      discordVolume:
        Number.isInteger(saved.discordVolume) &&
        saved.discordVolume >= 0 &&
        saved.discordVolume <= 100
          ? saved.discordVolume
          : 75,
      normalizeVolume: saved.normalizeVolume !== false,
      requestsOpen: saved.requestsOpen !== false,
      recent: Array.isArray(saved.recent)
        ? saved.recent.filter((title) => typeof title === "string").slice(0, 10)
        : [],
      history: Array.isArray(saved.history)
        ? saved.history.slice(0, historyLimit).filter(validEntry)
        : [],
    };
  }

  update(next, added) {
    const previous = this.state;
    writeFileSync(
      `${this.file}.tmp`,
      JSON.stringify(
        { ...next, current: next.current?.fallback ? null : next.current, fallbackResume: undefined },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    renameSync(`${this.file}.tmp`, this.file);
    this.state = next;
    this.onChange?.(previous, added);
  }

  add(input, requester, now = Date.now()) {
    return this.addTrack(parseTrack(input), requester, now);
  }

  checkCapacity(requester, track, now = Date.now()) {
    const viewer = requester.source !== "desktop";
    if (viewer && !this.state.requestsOpen)
      throw new Error("Chat song requests are closed.");
    const { current, pending } = this.state;
    const requests = [current, ...pending].filter(
      (entry) => entry && !entry.fallback,
    );
    if (
      track &&
      requests.some((entry) =>
        [entry.track, entry.original].some(
          (queued) =>
            queued &&
            (queued.url === track.url || trackKey(queued) === trackKey(track)),
        ),
      )
    ) {
      throw new Error("That track is already in the queue.");
    }
    if (requests.length >= this.limits.total)
      throw new Error("The queue is full.");
    const viewerKey = `${requester.source}:${requester.id}`;
    if (viewer) {
      if (this.cooldowns.has(viewerKey, now))
        throw new Error("Wait a moment before requesting another track.");
      const override =
        requester.source === "twitch" &&
        Object.hasOwn(this.limits.twitch ?? {}, requester.role)
          ? this.limits.twitch[requester.role]
          : undefined;
      const limit =
        typeof override === "number" ? override : this.limits.perViewer;
      if (
        limit !== 0 &&
        requests.filter(
          (entry) =>
            entry.requester.source === requester.source &&
            entry.requester.id === requester.id,
        ).length >= limit
      ) {
        throw new Error("You have reached the per-viewer queue limit.");
      }
    }
  }

  addTrack(track, requester, now = Date.now(), original) {
    this.checkCapacity(requester, track, now);
    if (original) this.checkCapacity(requester, original, now);
    if (track.provider === "audius" && !validTrack(track))
      throw new Error("Look up the Audius track before adding it.");
    const { role, ...identity } = requester;
    const entry = {
      id: randomUUID(),
      track,
      requester: identity,
      ...(original ? { original } : {}),
    };
    this.update(
      { ...this.state, pending: [...this.state.pending, entry] },
      entry,
    );
    if (requester.source !== "desktop" && this.limits.cooldownMs) {
      this.cooldowns.set(
        `${requester.source}:${requester.id}`,
        this.limits.cooldownMs,
        now,
      );
    }
    return entry;
  }

  appendSavedEntries(entries, description = "The saved songs") {
    const { current, pending } = this.state;
    const queued = [current, ...pending].filter(
      (entry) => entry && !entry.fallback,
    );
    const trackKeys = (entry) =>
      [trackKey(entry.track), trackKey(entry.original)].filter(Boolean);
    const seen = new Set(queued.flatMap(trackKeys));
    const added = [];
    for (const entry of entries) {
      const links = trackKeys(entry);
      if (links.some((link) => seen.has(link))) continue;
      for (const link of links) seen.add(link);
      added.push({ ...entry, id: randomUUID() });
    }
    if (added.length && queued.length + added.length > this.limits.total) {
      throw new Error(
        `${description} exceed the queue limit of ${this.limits.total}. Make room in the queue and try again.`,
      );
    }
    if (added.length)
      this.update({ ...this.state, pending: [...pending, ...added] });
    return { added: added.length, duplicates: entries.length - added.length };
  }

  start() {
    const [first, ...pending] = this.state.pending;
    if (!this.state.current && first)
      this.update({ ...this.state, current: first, pending });
  }

  startFallback(track, original) {
    if (this.state.current || this.state.pending.length) return;
    const current = {
      id: randomUUID(),
      track,
      original,
      fallback: true,
      requester: {
        source: "desktop",
        id: "fallback-playlist",
        name: "Fallback Playlist",
      },
    };
    this.update({ ...this.state, current });
  }

  advance(id) {
    if (this.state.current?.id !== id) return;
    const { track, fallback } = this.state.current;
    const title = track.provider === "local" ? "Local audio" : track.title;
    const [nextRequest, ...pending] = this.state.pending;
    const fallbackResume = [...this.state.fallbackResume];
    const current = nextRequest ?? fallbackResume.shift() ?? null;
    const recent = fallback
      ? this.state.recent
      : [title, ...this.state.recent].slice(0, 10);
    const history = [this.state.current, ...this.state.history].slice(0, historyLimit);
    this.update({ ...this.state, current, pending, recent, history, fallbackResume });
  }

  previous(id) {
    if ((this.state.current?.id ?? null) !== id || !this.state.history.length)
      return false;
    const [entry, ...history] = this.state.history;
    const interrupted = this.state.current;
    const pending = [...this.state.pending];
    const fallbackResume = [...this.state.fallbackResume];
    if (interrupted) {
      const resume = { ...interrupted, id: randomUUID() };
      if (resume.fallback) fallbackResume.unshift(resume);
      else pending.unshift(resume);
    }
    this.update({
      ...this.state,
      current: { ...entry, id: randomUUID() },
      pending,
      history,
      fallbackResume: fallbackResume.slice(0, historyLimit),
    });
    return true;
  }

  clearFallbackResume() {
    if (this.state.fallbackResume.length)
      this.update({ ...this.state, fallbackResume: [] });
  }

  replace(id, track) {
    const current = this.state.current;
    if (!current || current.id !== id)
      throw new Error("This request is no longer active.");
    if (["spotify", "apple-music"].includes(track.provider))
      throw new Error("Choose a playable source for the replacement.");
    if (track.provider === "audius" && !validTrack(track))
      throw new Error("Look up the Audius track before using it.");
    if (trackKey(track) === trackKey(current.track))
      throw new Error("Choose a different playback source.");
    if (
      this.state.pending.some((entry) =>
        [trackKey(entry.track), trackKey(entry.original)].includes(
          trackKey(track),
        ),
      )
    ) {
      throw new Error("That replacement is already queued.");
    }
    this.update({
      ...this.state,
      current: {
        ...current,
        original: current.original ?? current.track,
        track,
      },
    });
  }

  updateCurrentTitle(entry, title) {
    if (this.state.current !== entry || !title || entry.track.title === title)
      return;
    this.update({
      ...this.state,
      current: { ...entry, track: { ...entry.track, title } },
    });
  }

  remove(id) {
    const pending = this.state.pending.filter((entry) => entry.id !== id);
    if (pending.length !== this.state.pending.length)
      this.update({ ...this.state, pending });
  }

  moveUp(id) {
    const pending = [...this.state.pending];
    const index = pending.findIndex((entry) => entry.id === id);
    if (index <= 0) return;
    [pending[index - 1], pending[index]] = [pending[index], pending[index - 1]];
    this.update({ ...this.state, pending });
  }

  moveToFront(id) {
    const { pending } = this.state;
    const index = pending.findIndex((entry) => entry.id === id);
    if (index <= 0) return;
    this.update({
      ...this.state,
      pending: [
        pending[index],
        ...pending.slice(0, index),
        ...pending.slice(index + 1),
      ],
    });
  }

  setRequestsOpen(open) {
    if (typeof open === "boolean" && open !== this.state.requestsOpen) {
      this.update({ ...this.state, requestsOpen: open });
    }
  }

  volume(value) {
    if (
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 100 &&
      value !== this.state.volume
    ) {
      this.update({ ...this.state, volume: value });
    }
  }

  discordMonitor(value) {
    if (
      ["normal", "discord", "auto"].includes(value) &&
      value !== this.state.discordMonitor
    ) {
      this.update({ ...this.state, discordMonitor: value });
    }
  }

  discordVolume(value) {
    if (
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 100 &&
      value !== this.state.discordVolume
    ) {
      this.update({ ...this.state, discordVolume: value });
    }
  }

  normalizeVolume(enabled) {
    if (
      typeof enabled === "boolean" &&
      enabled !== this.state.normalizeVolume
    ) {
      this.update({ ...this.state, normalizeVolume: enabled });
    }
  }
}

module.exports = { RequestQueue };
