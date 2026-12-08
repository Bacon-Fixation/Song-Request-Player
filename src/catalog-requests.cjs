const { discardBody } = require("./http-response.cjs");
const { audiusId, parseTrack } = require("./links.cjs");

const audiusApi = "https://api.audius.co/v1/";
const appleCatalog = "https://itunes.apple.com/";
const queryError = "Enter a song title between 2 and 160 characters.";

function clean(value, maxLength = 512) {
  return typeof value === "string"
    ? value.trim().slice(0, maxLength).toWellFormed()
    : "";
}

async function catalogJson(base, endpoint, params, service, fetcher, signal) {
  const url = new URL(endpoint, base);
  url.search = new URLSearchParams(params);
  const timeout = AbortSignal.timeout(5000);
  try {
    const response = await fetcher(url, {
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.ok) return await response.json();
    await discardBody(response);
    if (response.status === 404) return {};
  } catch {
    signal?.throwIfAborted();
  }
  throw new Error(service + " lookup is unavailable. Try again shortly.");
}

function audiusTrack(item, { search = false } = {}) {
  if (
    typeof item?.id !== "string" ||
    !audiusId.test(item.id) ||
    !item.is_streamable ||
    item.is_available === false ||
    item.is_stream_gated ||
    item.is_delete ||
    item.is_scheduled_release ||
    (search && item.is_unlisted)
  )
    return null;
  const title = clean(item.title);
  if (
    !title ||
    typeof item.permalink !== "string" ||
    !item.permalink.startsWith("/")
  )
    return null;
  let link;
  try {
    link = parseTrack("https://audius.co" + item.permalink);
  } catch {
    return null;
  }
  if (link.provider !== "audius") return null;
  const artist = clean(item.user?.name || item.user?.handle);
  const rating = clean(item.parental_warning_type).toLowerCase();
  const explicit =
    rating === "explicit" ? true : rating === "notexplicit" ? false : undefined;
  return {
    ...link,
    mediaId: item.id,
    title,
    songTitle: title,
    ...(artist ? { artists: [artist] } : {}),
    ...(explicit === undefined ? {} : { explicit }),
  };
}

function appleTrack(item, country) {
  const id = String(item?.trackId);
  if (item?.kind !== "song" || !/^\d{1,18}$/.test(id)) return null;
  const songTitle = clean(item.trackName);
  const artist = clean(item.artistName);
  const album = clean(item.collectionName);
  if (!songTitle || !artist) return null;
  const explicit =
    item.trackExplicitness === "explicit"
      ? true
      : ["notExplicit", "cleaned"].includes(item.trackExplicitness)
        ? false
        : undefined;
  const link = parseTrack(`https://music.apple.com/${country}/song/${id}`);
  return {
    ...link,
    title: artist + " - " + songTitle,
    songTitle,
    artists: [artist],
    ...(album ? { album } : {}),
    ...(explicit === undefined ? {} : { explicit }),
  };
}

function createCatalogRequests(fetcher) {
  const audius = (endpoint, params, signal) =>
    catalogJson(
      audiusApi,
      endpoint,
      { ...params, app_name: "SongRequestPlayer" },
      "Audius",
      fetcher,
      signal,
    );
  const apple = (endpoint, params, signal) =>
    catalogJson(appleCatalog, endpoint, params, "Apple Music", fetcher, signal);

  return {
    async inspect(track, signal) {
      if (track.provider === "audius") {
        const { data } = await audius(
          "tracks",
          { permalink: new URL(track.url).pathname },
          signal,
        );
        const match = Array.isArray(data)
          ? data
              .map((item) => audiusTrack(item))
              .find((item) => item?.url === track.url)
          : undefined;
        if (!match)
          throw new Error(
            "This Audius track is unavailable for public playback.",
          );
        return match;
      }

      const country = new URL(track.url).pathname.split("/")[1];
      const { results } = await apple(
        "lookup",
        { id: track.mediaId, country },
        signal,
      );
      const match = Array.isArray(results)
        ? results
            .map((item) => appleTrack(item, country))
            .find((item) => item?.mediaId === track.mediaId)
        : undefined;
      if (!match)
        throw new Error(
          "This Apple Music song is unavailable in the link’s storefront.",
        );
      return match;
    },
    async search(service, query, signal) {
      if (query.length < 2 || query.length > 160) throw new Error(queryError);
      if (service === "audius") {
        const { data } = await audius(
          "tracks/search",
          { query, limit: "8" },
          signal,
        );
        return Array.isArray(data)
          ? data
              .slice(0, 8)
              .map((item) => audiusTrack(item, { search: true }))
              .filter(Boolean)
          : [];
      }
      const country = "us";
      const { results } = await apple(
        "search",
        { term: query, country, media: "music", entity: "song", limit: "5" },
        signal,
      );
      return Array.isArray(results)
        ? results
            .slice(0, 5)
            .map((item) => appleTrack(item, country))
            .filter(Boolean)
        : [];
    },
  };
}

module.exports = { createCatalogRequests };
