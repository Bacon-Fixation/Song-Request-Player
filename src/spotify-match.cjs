const { discardBody } = require("./http-response.cjs");
const { parseTrack } = require("./links.cjs");

const entities = {
  amp: "&",
  apos: "'",
  quot: '"',
  lt: "<",
  gt: ">",
  nbsp: " ",
};

function decodeTitle(text) {
  return text
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, value) => {
      if (!value.startsWith("#")) return entities[value] ?? entity;
      const point =
        value[1].toLowerCase() === "x"
          ? parseInt(value.slice(2), 16)
          : Number(value.slice(1));
      return point > 0 && point <= 0x10ffff
        ? String.fromCodePoint(point)
        : entity;
    })
    .trim();
}

async function readPublic(url, fetcher, read) {
  try {
    const response = await fetcher(url, {
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
    if (response.ok) return await read(response);
    await discardBody(response);
  } catch {
    // Public metadata is optional and can be unavailable for individual tracks.
  }
}

async function spotifyMetadata(track, spotify, fetcher, includeArtist) {
  const inspected =
    (!track.songTitle || !track.artists?.length) && spotify?.connected()
      ? await spotify.inspect(track)
      : track;
  if (inspected.songTitle && (inspected.artists?.length || !includeArtist))
    return inspected;
  const link = parseTrack(inspected.url);
  if (link.provider !== "spotify") return inspected;
  const embed = new URL("/embed" + new URL(link.url).pathname, link.url);
  const oembed = new URL("/oembed", link.url);
  oembed.searchParams.set("url", link.url);
  const [publicTitle, embedTitle] = await Promise.all([
    inspected.songTitle ||
      readPublic(oembed, fetcher, async (response) => {
        const { title } = await response.json();
        return typeof title === "string" ? title.trim() : "";
      }),
    includeArtist && !inspected.artists?.length
      ? readPublic(embed, fetcher, async (response) => {
          const match = /<title\b[^>]*>([^<]{1,4096})<\/title\s*>/i.exec(
            await response.text(),
          );
          return match && decodeTitle(match[1]);
        })
      : null,
  ]);
  if (!publicTitle) return inspected;
  const prefix = publicTitle + " - ";
  const suffix = " | Spotify";
  const artist =
    embedTitle?.startsWith(prefix) && embedTitle.endsWith(suffix)
      ? embedTitle.slice(prefix.length, -suffix.length).trim().slice(0, 512)
      : "";
  const songTitle = publicTitle.slice(0, 512);
  return {
    ...inspected,
    songTitle,
    title: artist
      ? artist + " - " + songTitle
      : inspected.songTitle
        ? inspected.title
        : songTitle,
    ...(artist ? { artists: [artist] } : {}),
  };
}

function catalogQuery(track) {
  const artist = track.artists?.join(" ").trim().slice(0, 64).trim();
  const title = track.songTitle
    ?.trim()
    .slice(0, artist ? 159 - artist.length : 160)
    .trim();
  return title ? [artist, title].filter(Boolean).join(" ") : "";
}

function normalize(value) {
  return value
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .trim();
}

function rankCatalogMatches(track, matches) {
  const title = normalize(track.songTitle || "");
  const artists = (track.artists || []).map(normalize).filter(Boolean);
  return matches
    .map((match) => {
      const videoTitle = match.title.replace(
        /\s*[(\[]\s*(?:official (?:music )?(?:audio|video)|lyrics?(?: video)?|audio|music video|visuali[sz]er|hd|4k)\s*[)\]]/gi,
        "",
      );
      const channel = normalize(
        (match.channel || "").replace(
          /\s*(?:-\s*Topic|VEVO|\s+Official)$/i,
          "",
        ),
      );
      const channelMatches = artists.includes(channel);
      const parts = videoTitle.split(/\s+[-–—:|]\s+/).map(normalize);
      const titleMatches =
        Boolean(title) &&
        (normalize(videoTitle) === title ||
          (artists.includes(parts[0]) && parts.slice(1).join(" ") === title) ||
          (artists.includes(parts.at(-1)) &&
            parts.slice(0, -1).join(" ") === title));
      const trusted = titleMatches && channelMatches;
      const quality = /-\s*Topic$/i.test(match.channel || "")
        ? 2
        : /VEVO$/i.test(match.channel || "")
          ? 1
          : 0;
      return {
        track: match,
        trusted,
        score: (titleMatches ? 8 : 0) + (channelMatches ? 4 : 0) + quality,
      };
    })
    .sort((a, b) => b.score - a.score);
}

module.exports = { spotifyMetadata, catalogQuery, rankCatalogMatches };
