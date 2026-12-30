const test = require("node:test");
const assert = require("node:assert/strict");
const {
  connectYouTubeChat,
  parseLiveVideo,
} = require("../src/youtube-live-chat.cjs");

const videoId = "abcdefghijk";
const now = Date.parse("2026-11-23T12:00:00Z");
const config = {
  YOUTUBE_LIVE_VIDEO: `https://www.youtube.com/live/${videoId}?feature=share`,
  YOUTUBE_API_KEY: "test-key",
  YOUTUBE_REQUEST_COMMAND: "^song",
  YOUTUBE_QUEUE_COMMAND: "^queue",
  CHAT_SHORTCUT_SKIP: "!next",
  CHAT_SHORTCUT_REMOVE: "^withdraw",
};

function message(id, text, offset) {
  return {
    id,
    snippet: {
      publishedAt: new Date(now + offset).toISOString(),
      textMessageDetails: { messageText: text },
    },
    authorDetails: {
      channelId: "viewer-channel",
      displayName: "Viewer Name",
      profileImageUrl: "https://yt3.ggpht.com/viewer",
    },
  };
}

test("YouTube accepts a broadcast URL or ID and reports a missing API key", () => {
  assert.equal(parseLiveVideo(config.YOUTUBE_LIVE_VIDEO), videoId);
  assert.equal(parseLiveVideo(videoId), videoId);
  assert.throws(
    () => parseLiveVideo("https://www.youtube.com/@some-channel/live"),
    /livestream URL or video ID/,
  );
  const statuses = [];
  connectYouTubeChat(
    { ...config, YOUTUBE_API_KEY: "" },
    (status) => statuses.push(status),
    {},
  );
  assert.deepEqual(statuses, ["YouTube API key needed"]);
});

test(
  "YouTube queues new commands with their author, resumes the stream and ignores replayed messages",
  { timeout: 2000 },
  async (t) => {
    const done = Promise.withResolvers();
    const calls = [];
    const statuses = [];
    const add = t.mock.fn(async () => {});
    const moderate = t.mock.fn();
    const stop = connectYouTubeChat(
      config,
      (status) => {
        statuses.push(status);
        if (status === "YouTube stream ended") done.resolve();
      },
      { add },
      {
        now: () => now,
        lookup: async (...args) => {
          assert.deepEqual(args.slice(0, 2), [videoId, "test-key"]);
          return { available: true, chatId: "live-chat-id" };
        },
        sleep: async () => {},
        moderate,
        openStream: (chatId, key, pageToken) => {
          calls.push([chatId, key, pageToken]);
          async function* batches() {
            if (pageToken) {
              yield {
                items: [
                  message("later", "^SONG Song Two", 2000),
                  message("middle", "^song Song Middle", 1500),
                  message("new", "^song Song One", 1000),
                ],
              };
              const removal = message("remove", "^withdraw 2", 2500);
              removal.authorDetails.isChatOwner = true;
              const skip = message("skip", "!NEXT", 2600);
              skip.authorDetails.isChatModerator = true;
              const ownerSkip = message("owner-skip", "^queue skip", 2700);
              ownerSkip.authorDetails.isChatOwner = true;
              yield {
                offlineAt: "ended",
                items: [
                  removal,
                  skip,
                  ownerSkip,
                  message("final", "^song Last Song", 3000),
                ],
              };
            } else {
              yield {
                nextPageToken: "resume-from-here",
                items: [
                  message("history", "^song History", -1000),
                  message("unrelated", "!sr Other song", 900),
                  message("new", "^song Song One", 1000),
                ],
              };
            }
          }
          return { stream: batches(), close() {} };
        },
      },
    );
    t.after(stop);
    await done.promise;
    assert.deepEqual(calls, [
      ["live-chat-id", "test-key", undefined],
      ["live-chat-id", "test-key", "resume-from-here"],
    ]);
    assert.deepEqual(statuses, [
      "Connecting to YouTube chat",
      "Connected",
      "Reconnecting to YouTube chat",
      "Connected",
      "YouTube stream ended",
    ]);
    assert.deepEqual(
      moderate.mock.calls.map((call) => call.arguments.slice(1)),
      [
        ["owner", "remove", 2],
        ["moderator", "skip", undefined],
        ["owner", "skip", undefined],
      ],
    );
    assert.deepEqual(
      add.mock.calls.map((call) => call.arguments.slice(0, 3)),
      ["Song One", "Song Middle", "Song Two", "Last Song"].map((title) => [
        title,
        {
          source: "youtube",
          id: "viewer-channel",
          name: "Viewer Name",
          avatar: "https://yt3.ggpht.com/viewer",
        },
        "auto",
      ]),
    );
  },
);
