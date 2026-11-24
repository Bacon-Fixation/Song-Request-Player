const youtubeId = /^[\w-]{11}$/;
const spotifyId = /^[A-Za-z0-9]{22}$/;
const youtubePlaceholder = id => `YouTube · ${id}`;

function displayTrackTitle(track) {
  return track.provider === 'youtube' && track.title === youtubePlaceholder(track.mediaId) ? 'YouTube video' : track.title;
}

function parseTrack(input) {
  if (typeof input !== 'string' || input.length > 2048) {
    throw new Error('Send one HTTPS track link.');
  }
  let url;
  try {
    url = new URL(input.trim().replace(/^<(.*)>$/, '$1'));
  } catch {
    throw new Error('Send a YouTube, SoundCloud, or Spotify track link.');
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) {
    throw new Error('Use a public HTTPS track link.');
  }

  const parts = url.pathname.split('/').filter(Boolean);
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'].includes(url.hostname)) {
    let id;
    if (url.hostname === 'youtu.be' && parts.length === 1) id = parts[0];
    if (parts.length === 1 && parts[0] === 'watch') id = url.searchParams.get('v');
    if (parts.length === 2 && ['shorts', 'live', 'embed'].includes(parts[0])) id = parts[1];
    if (id && youtubeId.test(id)) {
      return { provider: 'youtube', title: youtubePlaceholder(id), url: `https://www.youtube.com/watch?v=${id}`, mediaId: id };
    }
  }

  if (url.hostname === 'open.spotify.com') {
    if (/^intl-[a-z-]+$/i.test(parts[0])) parts.shift();
    if (parts.length === 2 && parts[0] === 'track' && spotifyId.test(parts[1])) {
      return { provider: 'spotify', title: 'Spotify track', url: `https://open.spotify.com/track/${parts[1]}` };
    }
  }

  if (['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com'].includes(url.hostname)
      && parts.length === 2 && parts.every(part => /^[a-z0-9_-]+$/i.test(part))
      && !['you', 'discover', 'search', 'charts', 'settings', 'stream', 'upload', 'pages'].includes(parts[0].toLowerCase())
      && !['tracks', 'sets', 'albums', 'reposts', 'likes', 'popular-tracks', 'comments', 'followers', 'following', 'spotlight', 'releases'].includes(parts[1].toLowerCase())) {
    const slug = parts[1].replaceAll('-', ' ');
    return { provider: 'soundcloud', title: slug, url: `https://soundcloud.com/${parts.join('/')}` };
  }

  throw new Error('Use an individual YouTube video, full SoundCloud track URL, or Spotify track link.');
}

module.exports = { parseTrack, displayTrackTitle };
