const { join } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { parseTrack } = require("./links.cjs");
const {
  twitchCommandPattern,
  parseQueueArguments,
  queueShortcuts,
  youtubeQueueCommand,
} = require("./chat-queue.cjs");
const { safeAvatar } = require("./requester-avatar.cjs");

function parseLiveVideo(input) {
  if (/^[\w-]{11}$/.test(input)) return input;
  try {
    const track = parseTrack(input);
    if (track.provider === "youtube") return track.mediaId;
  } catch {}
  throw new Error("Enter a YouTube livestream URL or video ID.");
}

async function lookupLiveChat(videoId, key, signal) {
  const url = new URL("https://www.googleapis.com/youtube/v3/videos");
  url.search = new URLSearchParams({
    id: videoId,
    part: "liveStreamingDetails",
    fields: "items(liveStreamingDetails(activeLiveChatId,actualEndTime))",
  });
  const response = await fetch(url, {
    headers: { "X-Goog-Api-Key": key },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  const body = await response.json();
  if (!response.ok) {
    const reason = body.error?.errors?.[0]?.reason;
    const quota = ["quotaExceeded", "dailyLimitExceeded"].includes(reason);
    const credentialError = [400, 401, 403].includes(response.status);
    throw Object.assign(
      new Error(
        quota
          ? "YouTube API quota exceeded"
          : credentialError
            ? "Check the YouTube API key and enabled API"
            : "YouTube API unavailable",
      ),
      {
        stopRetrying: quota || credentialError,
      },
    );
  }
  const video = body.items?.[0];
  return {
    available: Boolean(video),
    ended: Boolean(video?.liveStreamingDetails?.actualEndTime),
    chatId: video?.liveStreamingDetails?.activeLiveChatId,
  };
}

let LiveChatService;
function openLiveChat(chatId, key, pageToken) {
  const grpc = require("@grpc/grpc-js");
  const { loadSync } = require("@grpc/proto-loader");
  LiveChatService ??= grpc.loadPackageDefinition(
    loadSync(join(__dirname, "youtube-live-chat.proto")),
  ).youtube.api.v3.V3DataLiveChatMessageService;
  const client = new LiveChatService(
    "youtube.googleapis.com:443",
    grpc.credentials.createSsl(),
  );
  const metadata = new grpc.Metadata();
  metadata.set("x-goog-api-key", key);
  const stream = client.StreamList(
    {
      liveChatId: chatId,
      part: ["id", "snippet", "authorDetails"],
      ...(pageToken ? { pageToken } : {}),
    },
    metadata,
  );
  return {
    stream,
    close: () => {
      stream.cancel();
      client.close();
    },
  };
}

function connectYouTubeChat(
  env,
  onStatus,
  requests,
  {
    lookup = lookupLiveChat,
    openStream = openLiveChat,
    sleep = wait,
    now = Date.now,
    moderate,
  } = {},
) {
  let lastStatus;
  function status(value) {
    if (lastStatus === value) return;
    lastStatus = value;
    onStatus(value);
  }
  const video = env.YOUTUBE_LIVE_VIDEO?.trim();
  const key = env.YOUTUBE_API_KEY?.trim();
  const command = env.YOUTUBE_REQUEST_COMMAND || "!sr";
  const queueCommand = youtubeQueueCommand(env);
  const shortcuts = queueShortcuts(env);
  if (!video) {
    status("Disabled");
    return;
  }
  if (!key) {
    status("YouTube API key needed");
    return;
  }
  if (!twitchCommandPattern.test(command)) {
    status("Invalid request command");
    return;
  }
  const videoId = parseLiveVideo(video);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const startedAt = now();
  let lastRequestAt = startedAt;
  const seen = new Set();
  let connection;
  let chatId;
  let pageToken;
  let retryDelay = 3000;

  async function addRequest(item) {
    const snippet = item.snippet;
    const timestamp = Date.parse(snippet?.publishedAt);
    const id = item.authorDetails?.channelId || snippet?.authorChannelId;
    const name = item.authorDetails?.displayName?.trim();
    const [, typed, query] =
      /^(\S+)(?:\s+(.+))?$/s.exec(
        snippet?.textMessageDetails?.messageText?.trim() || "",
      ) || [];
    const alias = typed?.toLowerCase();
    const request = alias === command && Boolean(query);
    const shortcut = shortcuts.get(alias);
    const operation =
      alias === queueCommand || (alias !== command && shortcut)
        ? parseQueueArguments(
            query,
            alias === queueCommand ? undefined : shortcut,
          )
        : null;
    const moderating =
      moderate &&
      ["remove", "skip", "open", "close", "bump"].includes(operation?.action);
    if (
      (!request && !moderating) ||
      !item.id ||
      !id ||
      !name ||
      !Number.isFinite(timestamp) ||
      timestamp < lastRequestAt ||
      seen.has(item.id)
    )
      return;
    lastRequestAt = timestamp;
    seen.add(item.id);
    if (seen.size > 2000) seen.delete(seen.values().next().value);
    const avatar = safeAvatar("youtube", item.authorDetails?.profileImageUrl);
    const requester = {
      source: "youtube",
      id,
      name,
      ...(avatar ? { avatar } : {}),
    };
    if (moderating) {
      const role =
        item.authorDetails?.isChatOwner === true
          ? "owner"
          : item.authorDetails?.isChatModerator === true
            ? "moderator"
            : "viewer";
      moderate(requester, role, operation.action, operation.position);
    } else {
      await requests.add(query, requester, "auto", signal).catch(() => {});
    }
  }

  async function run() {
    status("Connecting to YouTube chat");
    while (!signal.aborted) {
      try {
        if (!chatId) {
          const live = await lookup(videoId, key, signal);
          signal.throwIfAborted();
          if (!live.available) {
            status("YouTube stream unavailable. Check the URL");
            return;
          }
          if (live.ended) {
            status("YouTube stream ended");
            return;
          }
          if (!live.chatId) {
            status("Waiting for YouTube livestream chat");
            await sleep(60_000, undefined, { signal });
            continue;
          }
          chatId = live.chatId;
        }
        connection = openStream(chatId, key, pageToken);
        for await (const batch of connection.stream) {
          signal.throwIfAborted();
          if (!batch.offlineAt) status("Connected");
          retryDelay = 3000;
          // A batch can contain messages with different publication times.
          // Keep the replay watermark monotonic without losing earlier messages
          // from the same batch when they arrive out of order.
          const items = [...(batch.items ?? [])].sort((a, b) =>
            (Date.parse(a.snippet?.publishedAt) || 0) -
            (Date.parse(b.snippet?.publishedAt) || 0),
          );
          for (const item of items) {
            signal.throwIfAborted();
            await addRequest(item);
          }
          pageToken = batch.nextPageToken || pageToken;
          if (batch.offlineAt) {
            status("YouTube stream ended");
            return;
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error.stopRetrying) {
          status(error.message);
          return;
        }
        if (error.code === "MODULE_NOT_FOUND") {
          status("Install the YouTube chat dependencies and restart");
          return;
        }
        if ([7, 16].includes(error.code)) {
          status("YouTube chat access denied. Check the key and stream");
          return;
        }
        if ([5, 9].includes(error.code)) {
          status("YouTube chat ended or is disabled");
          return;
        }
        if (error.code === 3 && pageToken) pageToken = undefined;
        else if (error.code === 3) {
          status("YouTube rejected the live chat connection");
          return;
        } else if (error.code === 8) retryDelay = Math.max(retryDelay, 60_000);
      } finally {
        connection?.close();
        connection = undefined;
      }
      if (signal.aborted) return;
      status("Reconnecting to YouTube chat");
      await sleep(retryDelay, undefined, { signal });
      retryDelay = Math.min(retryDelay * 2, 60_000);
    }
  }

  run().catch(() => {
    if (!signal.aborted) status("Could not connect to YouTube chat");
  });
  return () => {
    lifetime.abort();
    connection?.close();
    connection = undefined;
  };
}

module.exports = { connectYouTubeChat, parseLiveVideo };
