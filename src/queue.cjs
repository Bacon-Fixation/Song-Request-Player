const { readFileSync, writeFileSync, renameSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { parseTrack } = require('./links.cjs');

function validTrack(track) {
  return ['youtube', 'soundcloud', 'spotify', 'local'].includes(track?.provider)
    && typeof track.title === 'string' && typeof track.url === 'string';
}

function validEntry(entry) {
  return typeof entry?.id === 'string' && validTrack(entry.track)
    && typeof entry.requester?.source === 'string' && typeof entry.requester.id === 'string'
    && typeof entry.requester.name === 'string' && (entry.original == null || validTrack(entry.original));
}

class RequestQueue {
  constructor(file, limits) {
    this.file = file;
    this.limits = limits;
    this.cooldowns = new Map();
    this.state = { current: null, pending: [], volume: 65, normalizeVolume: true, requestsOpen: true, recent: [] };
    let content;
    try {
      content = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return;
    }
    let saved;
    try {
      saved = JSON.parse(content.replace(/^\uFEFF/, ''));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (!Array.isArray(saved?.pending) || !saved.pending.every(validEntry)
        || (saved.current !== null && !validEntry(saved.current))
        || !Number.isInteger(saved.volume) || saved.volume < 0 || saved.volume > 100) {
      const preserved = `${file}.corrupt-${randomUUID()}`;
      renameSync(file, preserved);
      this.recoveredFile = preserved;
      return;
    }
    this.state = {
      ...this.state, current: saved.current, pending: saved.pending, volume: saved.volume,
      normalizeVolume: saved.normalizeVolume !== false,
      requestsOpen: saved.requestsOpen !== false,
      recent: Array.isArray(saved.recent) ? saved.recent.filter(title => typeof title === 'string').slice(0, 10) : []
    };
  }

  update(next, added) {
    const previous = this.state;
    writeFileSync(`${this.file}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.state = next;
    this.onChange?.(previous, added);
  }

  add(input, requester, now = Date.now()) {
    return this.addTrack(parseTrack(input), requester, now);
  }

  checkCapacity(requester, track, now = Date.now()) {
    const viewer = requester.source !== 'desktop';
    if (viewer && !this.state.requestsOpen) throw new Error('Chat song requests are closed.');
    const { current, pending } = this.state;
    const requests = [current, ...pending].filter(Boolean);
    if (track && requests.some(entry => [entry.track.url, entry.original?.url].includes(track.url))) {
      throw new Error('That track is already in the queue.');
    }
    if (requests.length >= this.limits.total) throw new Error('The queue is full.');
    const viewerKey = `${requester.source}:${requester.id}`;
    if (viewer) {
      for (const [key, expires] of this.cooldowns) {
        if (expires <= now) this.cooldowns.delete(key);
      }
      if (this.cooldowns.has(viewerKey)) throw new Error('Wait a moment before requesting another track.');
      const override = requester.source === 'twitch' && Object.hasOwn(this.limits.twitch ?? {}, requester.role)
        ? this.limits.twitch[requester.role] : undefined;
      const limit = typeof override === 'number' ? override : this.limits.perViewer;
      if (limit !== 0 && requests.filter(entry => entry.requester.source === requester.source && entry.requester.id === requester.id).length >= limit) {
        throw new Error('You have reached the per-viewer queue limit.');
      }
    }
  }

  addTrack(track, requester, now = Date.now(), original) {
    this.checkCapacity(requester, track, now);
    if (original) this.checkCapacity(requester, original, now);
    const { role, ...identity } = requester;
    const entry = { id: randomUUID(), track, requester: identity, ...(original ? { original } : {}) };
    this.update({ ...this.state, pending: [...this.state.pending, entry] }, entry);
    if (requester.source !== 'desktop' && this.limits.cooldownMs) {
      this.cooldowns.set(`${requester.source}:${requester.id}`, now + this.limits.cooldownMs);
    }
    return entry;
  }

  appendSavedEntries(entries) {
    const { current, pending } = this.state;
    const queued = [current, ...pending].filter(Boolean);
    const urls = entry => [entry.track.url, entry.original?.url].filter(Boolean);
    const seen = new Set(queued.flatMap(urls));
    const added = [];
    for (const entry of entries) {
      const links = urls(entry);
      if (links.some(link => seen.has(link))) continue;
      for (const link of links) seen.add(link);
      added.push({ ...entry, id: randomUUID() });
    }
    if (added.length && queued.length + added.length > this.limits.total) {
      throw new Error(`The saved songs exceed the queue limit of ${this.limits.total}. Make room in the queue and try again.`);
    }
    if (added.length) this.update({ ...this.state, pending: [...pending, ...added] });
    return { added: added.length, duplicates: entries.length - added.length };
  }

  start() {
    const [first, ...pending] = this.state.pending;
    if (!this.state.current && first) this.update({ ...this.state, current: first, pending });
  }

  advance(id) {
    if (this.state.current?.id !== id) return;
    const track = this.state.current.track;
    const title = track.provider === 'local' ? 'Local audio' : track.title;
    const [current = null, ...pending] = this.state.pending;
    const recent = [title, ...this.state.recent].slice(0, 10);
    this.update({ ...this.state, current, pending, recent });
  }

  replace(id, track) {
    const current = this.state.current;
    if (!current || current.id !== id) throw new Error('This request is no longer active.');
    if (track.provider === 'spotify') throw new Error('Choose a playable source for the replacement.');
    if (track.url === current.track.url) throw new Error('Choose a different playback source.');
    if (this.state.pending.some(entry => [entry.track.url, entry.original?.url].includes(track.url))) {
      throw new Error('That replacement is already queued.');
    }
    this.update({ ...this.state, current: { ...current, original: current.original ?? current.track, track } });
  }

  updateCurrentTitle(entry, title) {
    if (this.state.current !== entry || !title || entry.track.title === title) return;
    this.update({ ...this.state, current: { ...entry, track: { ...entry.track, title } } });
  }

  remove(id) {
    const pending = this.state.pending.filter(entry => entry.id !== id);
    if (pending.length !== this.state.pending.length) this.update({ ...this.state, pending });
  }

  moveUp(id) {
    const pending = [...this.state.pending];
    const index = pending.findIndex(entry => entry.id === id);
    if (index <= 0) return;
    [pending[index - 1], pending[index]] = [pending[index], pending[index - 1]];
    this.update({ ...this.state, pending });
  }

  moveToFront(id) {
    const { pending } = this.state;
    const index = pending.findIndex(entry => entry.id === id);
    if (index <= 0) return;
    this.update({ ...this.state, pending: [pending[index], ...pending.slice(0, index), ...pending.slice(index + 1)] });
  }

  setRequestsOpen(open) {
    if (typeof open === 'boolean' && open !== this.state.requestsOpen) {
      this.update({ ...this.state, requestsOpen: open });
    }
  }

  volume(value) {
    if (Number.isInteger(value) && value >= 0 && value <= 100 && value !== this.state.volume) {
      this.update({ ...this.state, volume: value });
    }
  }

  normalizeVolume(enabled) {
    if (typeof enabled === 'boolean' && enabled !== this.state.normalizeVolume) {
      this.update({ ...this.state, normalizeVolume: enabled });
    }
  }
}

module.exports = { RequestQueue };
