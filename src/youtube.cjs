const { parseTrack } = require('./links.cjs');
const videoId = /^[\w-]{11}$/;
const musicCategory = '10';
const missingMusicKey = 'YouTube Music Only requires a YouTube Data API key in Settings.';
const unverifiedMusic = 'Could not verify the YouTube video’s category. Check the API key or quota, or try another video.';

function requireMusic(video) {
  const category = video?.snippet?.categoryId;
  if (!category) throw new Error(unverifiedMusic);
  if (category !== musicCategory) throw new Error('This YouTube video is outside the Music category.');
}

function searchQuery(input) {
  if (typeof input !== 'string') throw new Error('Enter a song title, ideally with the artist.');
  const query = input.trim().replace(/\s+/g, ' ');
  if (query.length < 2 || query.length > 160) throw new Error('Enter a song title between 2 and 160 characters.');
  return query;
}

function createYouTube({ key, region = 'US', fetcher = fetch, searchClient, createInnertube, embed = true, musicOnly = false } = {}) {
  const cache = new Map();
  let innertube;
  let searches = 0;
  if (!/^[A-Z]{2}$/.test(region)) throw new Error('YOUTUBE_REGION_CODE must be a two-letter country code.');

  async function api(endpoint, params) {
    const url = new URL(`https://www.googleapis.com/youtube/v3/${endpoint}`);
    url.search = new URLSearchParams(params);
    let response;
    try {
      response = await fetcher(url, { headers: { 'X-Goog-Api-Key': key }, signal: AbortSignal.timeout(4000), redirect: 'error' });
      if (response.ok) return (await response.json()).items ?? [];
    } catch {
      throw new Error('YouTube lookup is temporarily unavailable.');
    }
    if (response.status === 403 || response.status === 429) {
      throw new Error('YouTube lookup is unavailable. The API key may need access or the quota may be exhausted.');
    }
    throw new Error('YouTube lookup is temporarily unavailable.');
  }

  async function lookup(load) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('YouTube lookup timed out.')), 5000);
    });
    try {
      searchClient ??= require('youtube-sr').default;
      return await Promise.race([load(searchClient), timeout]);
    } catch {
      throw new Error('YouTube lookup is temporarily unavailable.');
    } finally {
      clearTimeout(timer);
    }
  }

  async function searchWithoutKey(query) {
    try {
      const matches = await lookup(client => client.search(query, {
        type: 'video', limit: 10, safeSearch: true, requestOptions: { signal: AbortSignal.timeout(4000) }
      }));
      const tracks = collectTracks(matches.filter(video => video && !video.live && !video.private && video.duration > 0)
        .map(video => ({ id: video.id, title: video.title, channel: video.channel?.name })));
      if (tracks.length) return tracks;
    } catch {
      // The secondary client can also parse newer result layouts.
    }
    try {
      innertube ??= Promise.resolve().then(async () => {
        const options = {
          location: region, enable_safety_mode: true, generate_session_locally: true, retrieve_player: false,
          fetch: (input, init) => {
            const timeout = AbortSignal.timeout(5000);
            const original = init?.signal ?? (input instanceof Request ? input.signal : null);
            return fetch(input, { ...init, signal: original ? AbortSignal.any([original, timeout]) : timeout });
          }
        };
        if (createInnertube) return createInnertube(options);
        const { Innertube } = await import('youtubei.js');
        return Innertube.create(options);
      }).catch(error => {
        innertube = undefined;
        throw error;
      });
      const client = await innertube;
      const result = await client.search(query, { type: 'video' });
      return collectTracks(result.videos.filter(video => !video.is_live && !video.is_upcoming && video.duration?.seconds > 0)
        .map(video => ({
          id: video.video_id ?? video.content_id ?? video.id,
          title: (video.title ?? video.metadata?.title)?.toString(),
          channel: video.author?.name
        })));
    } catch {
      throw new Error('YouTube search is temporarily unavailable. Try again or paste a video link.');
    }
  }

  function collectTracks(matches) {
    const seen = new Set();
    const tracks = [];
    for (const { id, title, channel } of matches) {
      if (typeof id !== 'string' || !videoId.test(id) || seen.has(id) || typeof title !== 'string' || !title.trim()) continue;
      seen.add(id);
      tracks.push({ ...parseTrack(`https://youtu.be/${id}`), title: title.trim(), channel });
      if (tracks.length === 10) break;
    }
    return tracks;
  }

  function cached(id, load) {
    const now = Date.now();
    const saved = cache.get(id);
    if (saved?.until > now) return saved.result;
    cache.delete(id);
    if (cache.size >= 200) cache.delete(cache.keys().next().value);
    const result = Promise.resolve().then(load);
    cache.set(id, { until: now + 5 * 60_000, result });
    const discard = () => {
      if (cache.get(id)?.result === result) cache.delete(id);
    };
    result.then(value => { if (Array.isArray(value) && value.length === 0) discard(); }, discard);
    return result;
  }

  async function videos(ids) {
    return api('videos', {
      part: 'snippet,status,contentDetails', id: ids.join(','),
      fields: 'items(id,snippet(title,channelTitle,liveBroadcastContent,categoryId),status(embeddable,privacyStatus),contentDetails(regionRestriction,contentRating/ytRating))'
    });
  }

  function blocked(video) {
    const restriction = video?.contentDetails?.regionRestriction;
    return restriction?.blocked?.includes(region) === true
      || (Array.isArray(restriction?.allowed) && !restriction.allowed.includes(region));
  }

  async function publicMetadata(track) {
    try {
      const video = await lookup(client => client.getVideo(track.url));
      if (video?.id === track.mediaId && typeof video.title === 'string' && video.title.trim()) {
        return { title: video.title.trim(), channel: video.channel?.name };
      }
    } catch {
      // Try the public embed metadata endpoint next.
    }
    const url = new URL('https://www.youtube.com/oembed');
    url.search = new URLSearchParams({ url: track.url, format: 'json' });
    const response = await fetcher(url, { signal: AbortSignal.timeout(2500), redirect: 'error' });
    if (response.ok) {
      const data = await response.json();
      if (typeof data.title === 'string' && data.title.trim()) {
        return { title: data.title.trim(), channel: typeof data.author_name === 'string' ? data.author_name : undefined };
      }
    }
    throw new Error('YouTube did not return a title.');
  }

  async function inspect(track, { lookupTitle = false, checkCategory = true } = {}) {
    if (track.provider !== 'youtube') return track;
    const strict = musicOnly && checkCategory;
    if (strict && !key) throw new Error(missingMusicKey);
    if (!embed && track.embeddingBlocked) {
      const { embeddingBlocked, ...clean } = track;
      track = clean;
    }
    if (key) {
      const video = await cached(`video:${track.mediaId}`, async () => (await videos([track.mediaId]))[0]).catch(() => null);
      if (strict) requireMusic(video);
      if (video) {
        const { embeddingBlocked: _old, ...clean } = track;
        const unavailable = embed && (video.status?.embeddable === false || blocked(video));
        track = { ...clean, title: video.snippet?.title || track.title,
          channel: video.snippet?.channelTitle || track.channel, ...(unavailable ? { embeddingBlocked: true } : {}),
          ...(video.contentDetails?.contentRating?.ytRating === 'ytAgeRestricted' ? { ageRestricted: true } : {}) };
      }
    }
    if (lookupTitle && track.title === parseTrack(track.url).title) {
      const metadata = await cached(`metadata:${track.mediaId}`, () => publicMetadata(track)).catch(() => null);
      if (metadata) return { ...track, ...metadata };
    }
    return track;
  }

  async function searchWithKey(query) {
    const matches = await api('search', {
      part: 'snippet', type: 'video', ...(embed ? { videoEmbeddable: 'true', videoSyndicated: 'true' } : {}),
      ...(musicOnly ? { videoCategoryId: musicCategory } : {}), maxResults: '10', regionCode: region, q: query,
      fields: 'items(id/videoId)'
    });
    const ids = [...new Set(matches.map(item => item.id?.videoId).filter(id => typeof id === 'string' && videoId.test(id)))];
    if (!ids.length) return [];
    const details = new Map((await videos(ids)).map(video => [video.id, video]));
    return collectTracks(ids.flatMap(id => {
      const video = details.get(id);
      if (!video || (musicOnly && video.snippet?.categoryId !== musicCategory) || (embed && video.status?.embeddable !== true) || video.status?.privacyStatus === 'private' || blocked(video)
          || video.snippet?.liveBroadcastContent !== 'none' || video.contentDetails?.contentRating?.ytRating === 'ytAgeRestricted') return [];
      return [{ id, title: video.snippet.title, channel: video.snippet.channelTitle }];
    }));
  }

  async function search(input) {
    const query = searchQuery(input);
    if (musicOnly && !key) throw new Error(missingMusicKey);
    return cached(`search:${query.toLowerCase()}`, async () => {
      if (searches >= 4) throw new Error('YouTube search is busy. Try again in a moment.');
      searches++;
      try {
        if (!key) return await searchWithoutKey(query);
        try {
          return await searchWithKey(query);
        } catch (apiError) {
          if (musicOnly) throw apiError;
          try {
            return await searchWithoutKey(query);
          } catch {
            throw apiError;
          }
        }
      } finally {
        searches--;
      }
    });
  }

  async function checkImportedTracks(entries) {
    if (!musicOnly) return;
    const ids = [...new Set(entries.filter(entry => entry.track.provider === 'youtube').map(entry => entry.track.mediaId))];
    if (ids.length && !key) throw new Error(missingMusicKey);
    for (let offset = 0; offset < ids.length; offset += 50) {
      const batch = ids.slice(offset, offset + 50);
      const details = new Map((await videos(batch)).map(video => [video.id, video]));
      for (const id of batch) requireMusic(details.get(id));
    }
  }

  return { search, inspect, checkImportedTracks };
}

module.exports = { createYouTube };
