const { catalogQuery, rankCatalogMatches } = require("./spotify-match.cjs");
const maxFallbackPlaylistEntries = 500;

function parsePlaylist(input) {
  let url;
  try {
    url = new URL(input);
  } catch {}
  if (
    url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port
  ) {
    const spotifyId = /^\/playlist\/([A-Za-z0-9]{22})\/?$/.exec(
      url.pathname,
    )?.[1];
    if (url.hostname === "open.spotify.com" && spotifyId) {
      return {
        provider: "spotify",
        id: spotifyId,
        url: "https://open.spotify.com/playlist/" + spotifyId,
      };
    }
    const id = url.searchParams.get("list");
    if (
      [
        "www.youtube.com",
        "youtube.com",
        "music.youtube.com",
        "youtu.be",
      ].includes(url.hostname) &&
      /^[A-Za-z0-9_-]{10,100}$/.test(id ?? "")
    ) {
      return {
        provider: "youtube",
        id,
        url: "https://www.youtube.com/playlist?list=" + id,
      };
    }
  }
  throw new Error("Enter a valid Spotify or YouTube playlist link.");
}

function createFallbackPlaylist({
  spotify,
  youtube,
  idle,
  start,
  publish,
  random = Math.random,
}) {
  let playlist;
  let status = "";
  let running;
  let retryTimer;
  let lastPlaybackError;
  function configure(url, shuffle = false) {
    if (url === playlist?.url && shuffle === playlist?.shuffle) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    lastPlaybackError = undefined;
    playlist = url
      ? {
          ...parsePlaylist(url),
          shuffle,
          index: 0,
          skipped: new Set(),
          matches: new Map(),
        }
      : undefined;
    status = "";
  }

  function retryAfterDelay(selected) {
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (playlist !== selected) return;
      status = "";
      publish();
      void fill();
    }, 30_000);
    retryTimer.unref();
  }

  async function fill() {
    if (!playlist || status || running || (playlist.tracks && !idle())) return;
    const selected = playlist;
    running = selected;
    publish();
    try {
      const { id, provider } = selected;
      const catalog = provider === "spotify" ? spotify : youtube;
      if (!selected.tracks) {
        const tracks = await catalog.readPlaylist(
          id,
          maxFallbackPlaylistEntries,
        );
        selected.tracks = tracks.slice(0, maxFallbackPlaylistEntries);
        if (selected.shuffle) {
          for (let index = selected.tracks.length - 1; index > 0; index--) {
            const other = Math.floor(random() * (index + 1));
            [selected.tracks[index], selected.tracks[other]] = [
              selected.tracks[other],
              selected.tracks[index],
            ];
          }
        }
      }
      const tracks = selected.tracks;
      for (
        let checked = 0;
        checked < tracks.length && playlist === selected && idle();
        checked++
      ) {
        const candidate = tracks[selected.index];
        const nextIndex = (selected.index + 1) % tracks.length;
        if (selected.skipped.has(candidate.url)) {
          selected.index = nextIndex;
          continue;
        }
        let track = candidate;
        if (provider === "spotify") {
          if (!selected.matches.has(candidate.url)) {
            const query = catalogQuery(candidate);
            const match =
              query &&
              rankCatalogMatches(candidate, await youtube.search(query)).find(
                (result) => result.trusted,
              );
            selected.matches.set(candidate.url, match?.track);
          }
          track = selected.matches.get(candidate.url);
          if (!track) {
            selected.index = nextIndex;
            selected.skipped.add(candidate.url);
            continue;
          }
        }
        if (playlist === selected && idle()) {
          start(track, provider === "spotify" ? candidate : undefined);
          selected.index = nextIndex;
        }
        return;
      }
      if (playlist === selected && idle()) {
        status = "The fallback playlist has no playable tracks.";
        if (lastPlaybackError)
          status += " Last playback error: " + lastPlaybackError;
        else if (provider === "spotify" && tracks.length)
          status += " No close YouTube matches were found.";
      }
    } catch (error) {
      if (playlist === selected) {
        status = error.message || "Could not load the fallback playlist.";
        if (/temporarily|timed out|rate.limit|quota/i.test(status))
          retryAfterDelay(selected);
      }
    } finally {
      running = undefined;
      publish();
      if (playlist !== selected) void fill();
    }
  }

  function retry() {
    if (!playlist || !status) return;
    const { url, shuffle } = playlist;
    playlist = undefined;
    configure(url, shuffle);
  }

  return {
    configure,
    fill,
    retry,
    failed(entry, error) {
      playlist?.skipped.add((entry.original ?? entry.track).url);
      lastPlaybackError = error;
    },
    view() {
      const { tracks = [], index = 0, skipped } = playlist ?? {};
      return {
        enabled: Boolean(playlist),
        loading: Boolean(running),
        status,
        tracks: [...tracks.slice(index), ...tracks.slice(0, index)]
          .filter((track) => !skipped.has(track.url))
          .map((track) => ({ title: track.title })),
      };
    },
  };
}

module.exports = {
  parsePlaylist,
  createFallbackPlaylist,
  maxFallbackPlaylistEntries,
};
