const { displayTrackTitle } = require('./links.cjs');

const originLabels = { youtube: 'from YouTube', spotify: 'for Spotify', soundcloud: 'from SoundCloud' };

const requestDefaults = {
  AUTO_PLAY_REQUESTS: 'off', REPLY_TITLE: 'on', REPLY_ARTIST: 'off', REPLY_ALBUM: 'off',
  EXPLICIT_REQUESTS: 'allow', BLOCKED_ARTISTS: '', REPLY_QUEUE_POSITION: 'on', SPOTIFY_YOUTUBE_AUTO: 'off', REPLY_ORIGINAL_SERVICE: 'on'
};

function artistNames(track) {
  if (Array.isArray(track.artists) && track.artists.length) return track.artists;
  const topic = track.provider === 'youtube' && /^(.*?)\s*-\s*Topic$/i.exec(track.channel || '');
  return topic?.[1] ? [topic[1]] : [];
}

function normalizeArtist(name) {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function requestRestriction(track, settings) {
  const policy = settings.EXPLICIT_REQUESTS || 'allow';
  const explicit = track.explicit === true || track.ageRestricted === true
    || /\[\s*explicit\s*\]|\(\s*explicit\s*\)/i.test(track.title);
  if (policy !== 'allow' && explicit) return 'Explicit or age-restricted tracks are disabled.';
  if (policy === 'require-flag' && track.explicit !== false) {
    return 'This track has no non-explicit rating from its provider.';
  }
  if (!settings.BLOCKED_ARTISTS) return;
  const blocked = new Set(settings.BLOCKED_ARTISTS.split('\n').map(normalizeArtist).filter(Boolean));
  const names = artistNames(track);
  const uploader = track.channel?.replace(/\s*-\s*Topic$|VEVO$/i, '');
  const titlePrefix = track.provider === 'youtube' ? track.title.split(/\s+[-–—]\s+/, 2) : [];
  const candidates = [...names, uploader, titlePrefix.length > 1 ? titlePrefix[0] : undefined];
  if (candidates.some(name => name && blocked.has(normalizeArtist(name)))) {
    return 'This artist is blocked by the host.';
  }
}

function formatConversion(settings = requestDefaults) {
  return (settings.REPLY_ORIGINAL_SERVICE ?? requestDefaults.REPLY_ORIGINAL_SERVICE) === 'on'
    ? 'Spotify link converted to a YouTube alternative.' : 'Converted to a YouTube alternative.';
}

function formatQueuedTrack(track, settings = requestDefaults, position, original) {
  const metadata = original ?? track;
  const showOrigin = (settings.REPLY_ORIGINAL_SERVICE ?? requestDefaults.REPLY_ORIGINAL_SERVICE) === 'on';
  const fields = [
    settings.REPLY_TITLE === 'on' ? metadata.songTitle || displayTrackTitle(metadata) : null,
    settings.REPLY_ARTIST === 'on' ? artistNames(metadata).join(', ') : null,
    settings.REPLY_ALBUM === 'on' && metadata.album ? `Album: ${metadata.album}` : null
  ].filter(Boolean);
  const summary = fields.join(' · ') || 'your request';
  const prefix = settings.REPLY_QUEUE_POSITION === 'on' && position > 0 ? `Queued #${position}: ` : 'Queued ';
  if (original?.provider === 'spotify' && track.provider === 'youtube') {
    const conversion = formatConversion(settings);
    const maxTitle = 137 - prefix.length - conversion.length;
    const label = summary.length > maxTitle ? summary.slice(0, maxTitle).toWellFormed() + '…' : summary;
    return `${prefix}${label}. ${conversion}`;
  }
  if (track.embeddingBlocked) return `${prefix}${summary}. YouTube blocks playback here, so the host can choose an alternative.`;
  const origin = showOrigin ? originLabels[metadata.provider] : null;
  return `${prefix}${summary}${origin ? ' ' + origin : ''}.`;
}

module.exports = { requestDefaults, requestRestriction, formatQueuedTrack, formatConversion };
