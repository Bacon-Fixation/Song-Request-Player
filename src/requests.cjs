const { parseTrack } = require('./links.cjs');
const { createYouTube } = require('./youtube.cjs');
const { requestDefaults, requestRestriction, formatQueuedTrack } = require('./track-policy.cjs');
const { spotifyMetadata, spotifyQuery, rankSpotifyMatches } = require('./spotify-match.cjs');

function looksLikeLink(input) {
  return /^<?(?:[a-z][a-z\d+.-]*:\/\/|(?:https?|file|data):|\/\/|www\.|(?:youtu\.be|(?:music\.)?youtube\.com|(?:on\.)?soundcloud\.com|open\.spotify\.com)\/)/i.test(input);
}

const serviceNames = { youtube: 'YouTube', spotify: 'Spotify', soundcloud: 'SoundCloud' };

async function soundCloudMetadata(track, fetcher) {
  try {
    const endpoint = new URL('https://soundcloud.com/oembed');
    endpoint.search = new URLSearchParams({ format: 'json', url: track.url });
    const response = await fetcher(endpoint, { redirect: 'error', signal: AbortSignal.timeout(2500) });
    if (response.ok) {
      const data = await response.json();
      const title = typeof data.title === 'string' ? data.title.trim() : '';
      const author = typeof data.author_name === 'string' ? data.author_name.trim() : '';
      const parts = /^(.*) by (.+)$/.exec(title);
      const hasCredit = parts && (!author || parts[2] === author);
      const artist = author || (hasCredit ? parts[2] : '');
      if (title) return { ...track, title: hasCredit ? parts[1] : title, ...(artist ? { artists: [artist] } : {}) };
    }
  } catch {
    // A metadata outage should not prevent playback of a public track link.
  }
  return track;
}

function createRequests(queue, youtube = createYouTube(), spotify, settings = requestDefaults, fetcher = fetch) {
  const resolving = new Set();
  const failedSearches = new Map();
  const acceptedPositions = new WeakMap();

  function addEligible(track, requester, original) {
    if (requester.source !== 'desktop') {
      const restriction = requestRestriction(track, settings);
      if (restriction) throw new Error(restriction);
    }
    const position = queue.state.pending.length + 1;
    const entry = queue.addTrack(track, requester, undefined, original);
    acceptedPositions.set(entry, position);
    return entry;
  }

  const queued = () => new Set([queue.state.current, ...queue.state.pending].filter(Boolean)
    .flatMap(entry => [entry.track.url, entry.original?.url]));

  function eligibleAlternative(track, requester) {
    return !track.embeddingBlocked && !track.ageRestricted
      && (requester.source === 'desktop' || !requestRestriction(track, settings));
  }

  async function verifiedAlternative(original, requester, ranked) {
    if (settings.SPOTIFY_YOUTUBE_AUTO !== 'on' || !eligibleAlternative(original, requester)) return;
    const best = ranked.find(match => match.trusted && eligibleAlternative(match.track, requester));
    if (!best) return;
    const checked = await youtube.inspect(best.track, { lookupTitle: true }).catch(() => null);
    if (checked && settings.SPOTIFY_YOUTUBE_AUTO === 'on' && eligibleAlternative(original, requester)
        && eligibleAlternative(checked, requester) && rankSpotifyMatches(original, [checked])[0].trusted) return checked;
  }

  async function add(input, requester, service = 'auto', signal) {
    signal?.throwIfAborted();
    let query = typeof input === 'string' ? input.trim() : '';
    const prefix = /^(youtube|spotify|soundcloud):\s*/i.exec(query);
    if (prefix) {
      const requested = prefix[1].toLowerCase();
      if (service !== 'auto' && requested !== service) throw new Error('Choose one request service.');
      service = requested;
      query = query.slice(prefix[0].length);
    }
    if (service !== 'auto' && !Object.hasOwn(serviceNames, service)) throw new Error('Choose a supported request service.');
    if (!query) throw new Error('Enter a song title or a track link.');
    const link = looksLikeLink(query);
    const track = link ? parseTrack(query) : null;
    if (track && service !== 'auto' && track.provider !== service) throw new Error(`Send a ${serviceNames[service]} track link.`);
    if (!track && service === 'soundcloud') throw new Error('Send a full SoundCloud track link.');
    queue.checkCapacity(requester, track);
    const key = `${requester.source}:${requester.id}`;
    if (resolving.has(key)) throw new Error('A request is already being checked for you.');
    if (track?.provider === 'soundcloud' && settings.REPLY_ARTIST !== 'on' && !settings.BLOCKED_ARTISTS) {
      return addEligible(track, requester);
    }

    const viewer = requester.source !== 'desktop';
    const now = Date.now();
    for (const [id, expires] of failedSearches) {
      if (expires <= now) failedSearches.delete(id);
    }
    if (!link && failedSearches.has(key)) throw new Error('Wait a moment before searching again, or send a track link.');

    resolving.add(key);
    try {
      if (track) {
        const inspected = await (track.provider === 'soundcloud' ? soundCloudMetadata(track, fetcher)
          : track.provider === 'spotify' ? spotifyMetadata(track, spotify, fetcher, settings.SPOTIFY_YOUTUBE_AUTO === 'on'
            || settings.REPLY_ARTIST === 'on' || Boolean(settings.BLOCKED_ARTISTS)) : youtube.inspect(track, { lookupTitle: true }));
        signal?.throwIfAborted();
        if (track.provider === 'spotify' && settings.SPOTIFY_YOUTUBE_AUTO === 'on'
            && inspected.artists?.length && eligibleAlternative(inspected, requester)) {
          const search = spotifyQuery(inspected);
          if (search) {
            const matches = await youtube.search(search).catch(() => []);
            signal?.throwIfAborted();
            const used = queued();
            const replacement = await verifiedAlternative(inspected, requester,
              rankSpotifyMatches(inspected, matches.filter(match => !used.has(match.url))));
            signal?.throwIfAborted();
            if (replacement && !queued().has(replacement.url)) return addEligible(replacement, requester, inspected);
          }
        }
        return addEligible(inspected, requester);
      }
      if (service === 'spotify' && !spotify) throw new Error('Connect Spotify in Song Request Player first.');
      const matches = await (service === 'spotify' ? spotify.search(query) : youtube.search(query));
      signal?.throwIfAborted();
      if (!matches.length) throw new Error('No matching track found. Try the title with the artist, or send a track link.');
      return addEligible(matches[0], requester);
    } catch (error) {
      if (!signal?.aborted && !link && viewer && queue.limits.cooldownMs) failedSearches.set(key, Date.now() + queue.limits.cooldownMs);
      throw error;
    } finally {
      resolving.delete(key);
    }
  }

  async function alternatives(id, input = '', auto = false) {
    const current = queue.state.current;
    if (!current || current.id !== id) throw new Error('This request is no longer active.');
    const ensureCurrent = () => {
      if (queue.state.current !== current) throw new Error('The active playback source changed.');
    };
    const track = current.original?.provider === 'youtube' ? current.original : current.track;
    let spotifyTrack;
    let query = typeof input === 'string' ? input.trim() : '';
    if (!query && track.provider === 'spotify') {
      spotifyTrack = await spotifyMetadata(track, spotify, fetcher, true);
      query = spotifyQuery(spotifyTrack);
    } else if (!query && track.provider === 'youtube') {
      const checked = await youtube.inspect(track, { lookupTitle: true, checkCategory: false });
      query = checked.title === parseTrack(track.url).title ? '' : checked.title;
    }
    ensureCurrent();
    if (!query) return { query: '', results: [] };
    const matches = await youtube.search(query);
    ensureCurrent();
    const used = queued();
    const available = matches.filter(match => !used.has(match.url) && !match.embeddingBlocked);
    if (!spotifyTrack) return { query, results: available.slice(0, 5) };

    const ranked = rankSpotifyMatches(spotifyTrack, available);
    if (auto === true) {
      const checked = await verifiedAlternative(spotifyTrack, current.requester, ranked);
      ensureCurrent();
      if (checked && !queued().has(checked.url)) {
        queue.replace(id, checked);
        return { query, results: [], applied: true };
      }
    }
    return { query, results: ranked.slice(0, 5).map(match => match.track) };
  }

  async function replace(id, input) {
    const current = queue.state.current;
    if (!current || current.id !== id) throw new Error('This request is no longer active.');
    const track = await youtube.inspect(parseTrack(input), { lookupTitle: true });
    if (track.embeddingBlocked) throw new Error('YouTube reports that this replacement cannot be embedded for the configured region.');
    if (queue.state.current !== current) throw new Error('The active playback source changed.');
    queue.replace(id, track);
  }

  return { add, alternatives, replace, confirmation: entry =>
    formatQueuedTrack(entry.track, settings, acceptedPositions.get(entry), entry.original) };
}

module.exports = { createRequests };
