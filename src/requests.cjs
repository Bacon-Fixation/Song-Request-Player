const { parseTrack } = require("./links.cjs");
const { createCatalogRequests } = require("./catalog-requests.cjs");
const { createCooldowns } = require("./cooldowns.cjs");
const { discardBody } = require("./http-response.cjs");
const { createYouTube } = require("./youtube.cjs");
const {
  requestDefaults,
  requestRestriction,
  formatQueuedTrack,
} = require("./track-policy.cjs");
const {
  spotifyMetadata,
  catalogQuery,
  rankCatalogMatches,
} = require("./spotify-match.cjs");

function looksLikeLink(input) {
  return /^<?(?:[a-z][a-z\d+.-]*:\/\/|(?:https?|file|data):|\/\/|www\.|(?:youtu\.be|(?:music\.)?youtube\.com|(?:on\.)?soundcloud\.com|open\.spotify\.com|audius\.co|(?:music|itunes)\.apple\.com)\/)/i.test(
    input,
  );
}

const maxViewerLookups = 16;
const serviceNames = {
  youtube: "YouTube",
  spotify: "Spotify",
  soundcloud: "SoundCloud",
  audius: "Audius",
  "apple-music": "Apple Music",
};
const requestServiceKeys = {
  youtube: "REQUEST_SERVICE_YOUTUBE",
  soundcloud: "REQUEST_SERVICE_SOUNDCLOUD",
  spotify: "REQUEST_SERVICE_SPOTIFY",
  audius: "REQUEST_SERVICE_AUDIUS",
  "apple-music": "REQUEST_SERVICE_APPLE_MUSIC",
};
const requestServiceDefaults = Object.fromEntries(
  Object.values(requestServiceKeys).map((key) => [key, "on"]),
);
const enabledRequestServices = (settings) =>
  Object.keys(requestServiceKeys).filter(
    (service) => settings[requestServiceKeys[service]] !== "off",
  );

function requestServiceHelp(settings, command, rewardsEnabled) {
  const enabled = enabledRequestServices(settings);
  if (!enabled.length) return "All song request services are disabled.";
  const prefixes = enabled.map((service) => service + ":").join(", ");
  const destination = rewardsEnabled
    ? "in the Channel Points reward"
    : "after " + command;
  let formats = "Paste a track link.";
  if (enabled.includes("youtube"))
    formats = "Paste a track link or enter a title for YouTube.";
  else if (enabled.some((service) => service !== "soundcloud"))
    formats = "Paste a track link or choose a service for title search.";
  const linkOnly = enabled.includes("soundcloud")
    ? " SoundCloud requires a full track link."
    : "";
  return `Enabled services: ${enabled.map((service) => serviceNames[service]).join(", ")}. ${formats} Use ${prefixes} ${destination}.${linkOnly}`;
}

const catalogProvider = (provider) =>
  provider === "audius" || provider === "apple-music";

async function soundCloudMetadata(track, fetcher) {
  try {
    const endpoint = new URL("https://soundcloud.com/oembed");
    endpoint.search = new URLSearchParams({ format: "json", url: track.url });
    const response = await fetcher(endpoint, {
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
    if (response.ok) {
      const data = await response.json();
      const title = typeof data.title === "string" ? data.title.trim() : "";
      const author =
        typeof data.author_name === "string" ? data.author_name.trim() : "";
      const parts = /^(.*) by (.+)$/.exec(title);
      const hasCredit = parts && (!author || parts[2] === author);
      const artist = author || (hasCredit ? parts[2] : "");
      if (title)
        return {
          ...track,
          title: hasCredit ? parts[1] : title,
          ...(artist ? { artists: [artist] } : {}),
        };
    } else {
      await discardBody(response);
    }
  } catch {
    // A metadata outage should not prevent playback of a public track link.
  }
  return track;
}

function createRequests(
  queue,
  youtube = createYouTube(),
  spotify,
  settings = requestDefaults,
  fetcher = fetch,
) {
  const catalog = createCatalogRequests(fetcher);
  const resolving = new Set();
  const failedSearches = createCooldowns();
  let activeViewerLookups = 0;
  const acceptedPositions = new WeakMap();

  function checkPolicy(track, requester) {
    if (requester.source === "desktop") return;
    const restriction = requestRestriction(track, settings);
    if (restriction) throw new Error(restriction);
  }

  function checkService(provider) {
    if (
      Object.hasOwn(requestServiceKeys, provider) &&
      settings[requestServiceKeys[provider]] === "off"
    )
      throw new Error(serviceNames[provider] + " requests are disabled.");
  }

  function addEligible(track, requester, original) {
    checkService(original?.provider ?? track.provider);
    checkPolicy(track, requester);
    if (original?.provider === "apple-music") checkPolicy(original, requester);
    const position = queue.state.pending.length + 1;
    const entry = queue.addTrack(track, requester, undefined, original);
    acceptedPositions.set(entry, position);
    return entry;
  }

  const queued = () =>
    new Set(
      [queue.state.current, ...queue.state.pending]
        .filter(Boolean)
        .flatMap((entry) => [entry.track.url, entry.original?.url]),
    );

  function eligibleAlternative(track, requester) {
    return (
      !track.embeddingBlocked &&
      !track.ageRestricted &&
      (requester.source === "desktop" || !requestRestriction(track, settings))
    );
  }

  function shouldAutoMatch(original, requester) {
    return (
      (original.provider === "apple-music" ||
        settings.SPOTIFY_YOUTUBE_AUTO === "on") &&
      eligibleAlternative(original, requester)
    );
  }

  async function verifiedAlternative(original, requester, ranked, signal) {
    if (!shouldAutoMatch(original, requester)) return;
    const candidates = ranked.filter(
      (match) => match.trusted && eligibleAlternative(match.track, requester),
    );
    for (const match of candidates.slice(
      0,
      original.provider === "apple-music" ? 2 : 1,
    )) {
      if (queued().has(match.track.url)) continue;
      const checked = await youtube
        .inspect(match.track, { lookupTitle: true })
        .catch(() => null);
      signal?.throwIfAborted();
      if (!shouldAutoMatch(original, requester)) return;
      if (
        checked &&
        eligibleAlternative(checked, requester) &&
        !queued().has(checked.url) &&
        rankCatalogMatches(original, [checked])[0].trusted
      )
        return checked;
    }
  }

  async function automaticMatch(original, requester, signal) {
    if (!shouldAutoMatch(original, requester)) return;
    const query = catalogQuery(original);
    if (!query || !original.artists?.length) return;
    const matches = await youtube.search(query);
    signal?.throwIfAborted();
    const used = queued();
    return verifiedAlternative(
      original,
      requester,
      rankCatalogMatches(
        original,
        matches.filter((match) => !used.has(match.url)),
      ),
      signal,
    );
  }

  async function addAppleTrack(original, requester, signal) {
    checkPolicy(original, requester);
    queue.checkCapacity(requester, original);
    const match = await automaticMatch(original, requester, signal);
    signal?.throwIfAborted();
    if (!match)
      throw new Error(
        "No suitable YouTube version was found for this Apple Music song. Try a direct playable link.",
      );
    return addEligible(match, requester, original);
  }

  function inspect(track, signal) {
    if (catalogProvider(track.provider)) return catalog.inspect(track, signal);
    if (track.provider === "soundcloud")
      return soundCloudMetadata(track, fetcher);
    if (track.provider === "spotify") {
      return spotifyMetadata(
        track,
        spotify,
        fetcher,
        settings.SPOTIFY_YOUTUBE_AUTO === "on" ||
          settings.REPLY_ARTIST === "on" ||
          Boolean(settings.BLOCKED_ARTISTS),
      );
    }
    return youtube.inspect(track, { lookupTitle: true });
  }

  async function add(input, requester, service = "auto", signal) {
    signal?.throwIfAborted();
    let query = typeof input === "string" ? input.trim() : "";
    const prefix =
      /^(youtube|spotify|soundcloud|audius|apple(?:[ -]?music)):\s*/i.exec(
        query,
      );
    if (prefix) {
      const typed = prefix[1].toLowerCase();
      const requested = typed.startsWith("apple") ? "apple-music" : typed;
      if (service !== "auto" && requested !== service)
        throw new Error("Choose one request service.");
      service = requested;
      query = query.slice(prefix[0].length);
    }
    if (service !== "auto" && !Object.hasOwn(serviceNames, service))
      throw new Error("Choose a supported request service.");
    if (!query) throw new Error("Enter a song title or a track link.");
    const link = looksLikeLink(query);
    const track = link ? parseTrack(query) : null;
    if (track && service !== "auto" && track.provider !== service)
      throw new Error(`Send a ${serviceNames[service]} track link.`);
    if (!enabledRequestServices(settings).length)
      throw new Error("All song request services are disabled.");
    if (
      !track &&
      service === "auto" &&
      settings.REQUEST_SERVICE_YOUTUBE === "off"
    ) {
      throw new Error(
        "YouTube title search is disabled. Choose an enabled request service or send a track link.",
      );
    }
    checkService(track?.provider ?? (service === "auto" ? "youtube" : service));
    if (!track && service === "soundcloud")
      throw new Error("Send a full SoundCloud track link.");
    queue.checkCapacity(requester, track);
    const key = `${requester.source}:${requester.id}`;
    if (resolving.has(key))
      throw new Error("A request is already being checked for you.");
    if (
      track?.provider === "soundcloud" &&
      settings.REPLY_ARTIST !== "on" &&
      !settings.BLOCKED_ARTISTS
    ) {
      return addEligible(track, requester);
    }

    const viewer = requester.source !== "desktop";
    if (!link && failedSearches.has(key))
      throw new Error(
        "Wait a moment before searching again, or send a track link.",
      );
    if (viewer && activeViewerLookups >= maxViewerLookups)
      throw new Error(
        "The player is checking several requests. Try again in a moment.",
      );

    resolving.add(key);
    if (viewer) activeViewerLookups++;
    try {
      if (track) {
        const inspected = await inspect(track, signal);
        signal?.throwIfAborted();
        if (track.provider === "apple-music")
          return await addAppleTrack(inspected, requester, signal);
        if (track.provider === "spotify") {
          const replacement = await automaticMatch(
            inspected,
            requester,
            signal,
          ).catch(() => null);
          signal?.throwIfAborted();
          if (replacement && !queued().has(replacement.url))
            return addEligible(replacement, requester, inspected);
        }
        return addEligible(inspected, requester);
      }
      if (service === "spotify" && !spotify)
        throw new Error("Connect Spotify in Song Request Player first.");
      const matches = await (catalogProvider(service)
        ? catalog.search(service, query, signal)
        : service === "spotify"
          ? spotify.search(query)
          : youtube.search(query));
      signal?.throwIfAborted();
      if (!matches.length)
        throw new Error(
          "No matching track found. Try the title with the artist, or send a track link.",
        );
      if (service === "apple-music")
        return await addAppleTrack(matches[0], requester, signal);
      return addEligible(matches[0], requester);
    } catch (error) {
      if (!signal?.aborted && !link && viewer && queue.limits.cooldownMs)
        failedSearches.set(key, queue.limits.cooldownMs);
      throw error;
    } finally {
      resolving.delete(key);
      if (viewer) activeViewerLookups--;
    }
  }

  async function alternatives(id, input = "", auto = false) {
    const current = queue.state.current;
    if (!current || current.id !== id)
      throw new Error("This request is no longer active.");
    const ensureCurrent = () => {
      if (queue.state.current !== current)
        throw new Error("The active playback source changed.");
    };
    const track =
      current.original?.provider === "youtube"
        ? current.original
        : current.track;
    let catalogTrack;
    let query = typeof input === "string" ? input.trim() : "";
    if (!query && ["spotify", "apple-music"].includes(track.provider)) {
      catalogTrack =
        track.provider === "spotify"
          ? await spotifyMetadata(track, spotify, fetcher, true)
          : track.songTitle && track.artists?.length
            ? track
            : await catalog.inspect(track);
      query = catalogQuery(catalogTrack);
    } else if (!query && track.provider === "youtube") {
      const checked = await youtube.inspect(track, {
        lookupTitle: true,
        checkCategory: false,
      });
      query =
        checked.title === parseTrack(track.url).title ? "" : checked.title;
    }
    ensureCurrent();
    if (!query) return { query: "", results: [] };
    const matches = await youtube.search(query);
    ensureCurrent();
    const used = queued();
    const available = matches.filter(
      (match) => !used.has(match.url) && !match.embeddingBlocked,
    );
    if (!catalogTrack) return { query, results: available.slice(0, 5) };

    const ranked = rankCatalogMatches(catalogTrack, available);
    if (auto === true && track.provider === "spotify") {
      const checked = await verifiedAlternative(
        catalogTrack,
        current.requester,
        ranked,
      );
      ensureCurrent();
      if (checked && !queued().has(checked.url)) {
        queue.replace(id, checked);
        return { query, results: [], applied: true };
      }
    }
    return { query, results: ranked.slice(0, 5).map((match) => match.track) };
  }

  async function resolveApplePlayback(id) {
    const current = queue.state.current;
    if (
      !current ||
      current.id !== id ||
      current.track.provider !== "apple-music"
    )
      return;
    const { track, requester } = current;
    const match = await (async () => {
      const original =
        track.songTitle && track.artists?.length
          ? track
          : await catalog.inspect(track);
      return automaticMatch(original, requester);
    })().catch(() => null);
    if (queue.state.current !== current) return;
    if (match && !queued().has(match.url)) {
      queue.replace(id, match);
    } else {
      queue.advance(id);
      return { skipped: true, title: track.title };
    }
  }

  async function replace(id, input) {
    const current = queue.state.current;
    if (!current || current.id !== id)
      throw new Error("This request is no longer active.");
    const replacement = parseTrack(input);
    if (
      replacement.provider === "apple-music" ||
      replacement.provider === "spotify"
    ) {
      throw new Error("Choose a playable source for the replacement.");
    }
    const track =
      replacement.provider === "audius"
        ? await catalog.inspect(replacement)
        : await youtube.inspect(replacement, { lookupTitle: true });
    if (track.embeddingBlocked)
      throw new Error(
        "YouTube reports that this replacement cannot be embedded for the configured region.",
      );
    if (queue.state.current !== current)
      throw new Error("The active playback source changed.");
    queue.replace(id, track);
  }

  return {
    add,
    alternatives,
    resolveApplePlayback,
    replace,
    confirmation: (entry) =>
      formatQueuedTrack(
        entry.track,
        settings,
        acceptedPositions.get(entry),
        entry.original,
      ),
  };
}

module.exports = {
  createRequests,
  requestServiceDefaults,
  enabledRequestServices,
  requestServiceHelp,
};
