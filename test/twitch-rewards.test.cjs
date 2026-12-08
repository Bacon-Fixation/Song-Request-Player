const { getEventListeners } = require("node:events");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  connectTwitchRewards,
  listTwitchRewards,
} = require("../src/twitch-rewards.cjs");
const { createChatConnections } = require("../src/chat.cjs");
const { createRequests } = require("../src/requests.cjs");
const { parseTrack } = require("../src/links.cjs");

const id = "1094f905-7651-45e3-9a9a-bb0f98b6848d";
const other = "1094f905-7651-45e3-9a9a-bb0f98b6848e";
const type = "channel.channel_points_custom_reward_redemption.add";
const settings = {
  TWITCH_CHANNEL: "caster",
  TWITCH_OAUTH_TOKEN: "token123",
  TWITCH_REWARDS_ENABLED: "on",
  TWITCH_REWARD_IDS: id,
};
const access = {
  login: "caster",
  user_id: "100",
  client_id: "srpclient123",
  scopes: ["channel:read:redemptions"],
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("loads only enabled text-input rewards with the broadcaster token", async () => {
  const fetcher = async (url, options) => {
    if (url === "https://id.twitch.tv/oauth2/validate") {
      assert.equal(options.headers.Authorization, "OAuth token123");
      return Response.json(access);
    }
    assert.equal(
      url.toString(),
      "https://api.twitch.tv/helix/channel_points/custom_rewards?broadcaster_id=100",
    );
    assert.equal(options.headers["Client-Id"], access.client_id);
    return Response.json({
      data: [
        {
          id,
          title: "Request a Song",
          is_enabled: true,
          is_user_input_required: true,
        },
        {
          id: other,
          title: "No Text",
          is_enabled: true,
          is_user_input_required: false,
        },
        {
          id: other,
          title: "Disabled",
          is_enabled: false,
          is_user_input_required: true,
        },
      ],
    });
  };
  assert.deepEqual(await listTwitchRewards(settings, fetcher), [
    { id, title: "Request a Song" },
  ]);
  await assert.rejects(
    listTwitchRewards(settings, async () =>
      Response.json({ ...access, login: "bot" }),
    ),
    /broadcaster/,
  );
  await assert.rejects(
    listTwitchRewards(settings, async () =>
      Response.json({ ...access, scopes: ["chat:read"] }),
    ),
    /channel:read:redemptions/,
  );
});

class FakeSocket extends EventTarget {
  sendToClient(messageType, payload, subscriptionType = type) {
    this.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          metadata: {
            message_type: messageType,
            subscription_type: subscriptionType,
          },
          payload,
        }),
      }),
    );
  }
  close() {
    this.closed = true;
  }
}

test("routes selected Twitch redemptions through request intake and deduplicates during migration", async (t) => {
  const calls = [];
  const peers = [];
  const states = [];
  const completed = [];
  const queue = {
    state: { pending: [] },
    limits: {},
    checkCapacity() {
      if (this.closed) throw new Error("Chat song requests are closed.");
    },
    addTrack(track, requester) {
      const entry = { track, requester };
      this.state.pending.push(entry);
      return entry;
    },
  };
  const track = parseTrack("https://youtu.be/abcdefghijk");
  const requests = createRequests(queue, { search: async () => [track] });
  const stop = connectTwitchRewards(
    settings,
    (state) => states.push(state),
    async (input, requester, signal) => {
      try {
        const entry = await requests.add(input, requester, "auto", signal);
        completed.push(requests.confirmation(entry));
      } catch (error) {
        completed.push(error.message);
      }
    },
    {
      fetcher: async (url, options) => {
        if (url.includes("/validate")) return Response.json(access);
        assert.equal(url, "https://api.twitch.tv/helix/eventsub/subscriptions");
        assert.equal(options.headers.Authorization, "Bearer token123");
        calls.push(JSON.parse(options.body));
        return new Response(null, { status: 202 });
      },
      openSocket(url) {
        const peer = new FakeSocket();
        peers.push({ peer, url });
        return peer;
      },
    },
  );
  t.after(stop);
  await tick();
  const original = peers[0].peer;
  original.sendToClient("session_welcome", {
    session: { id: "session", keepalive_timeout_seconds: 30 },
  });
  await tick();
  assert.equal(states.at(-1), "Listening for redemptions");
  assert.deepEqual(calls, [
    {
      type,
      version: "1",
      condition: { broadcaster_user_id: "100", reward_id: id },
      transport: { method: "websocket", session_id: "session" },
    },
  ]);
  const event = {
    id: "first",
    broadcaster_user_id: "100",
    reward: { id },
    user_id: "42",
    user_name: "Viewer Name",
    user_login: "viewer",
    user_input: "Test Song",
  };
  for (const candidate of [
    { ...event, reward: { id: other } },
    { ...event, broadcaster_user_id: "200" },
    { ...event, user_input: " " },
    event,
    event,
  ])
    original.sendToClient("notification", { event: candidate });
  await tick();
  assert.deepEqual(queue.state.pending, [
    { track, requester: { source: "twitch", id: "42", name: "Viewer Name" } },
  ]);
  assert.match(completed[0], /^Queued #1/);

  const reconnectUrl = "wss://eventsub.wss.twitch.tv/ws?reconnect=test";
  original.sendToClient("session_reconnect", {
    session: { reconnect_url: reconnectUrl },
  });
  assert.equal(peers[1].url, reconnectUrl);
  assert.equal(original.closed, undefined);
  const migrated = peers[1].peer;
  migrated.sendToClient("session_welcome", { session: { id: "migrated" } });
  assert.equal(original.closed, true);
  assert.equal(getEventListeners(original, "message").length, 0);
  assert.equal(getEventListeners(original, "close").length, 0);
  assert.equal(calls.length, 1);
  queue.closed = true;
  migrated.sendToClient("notification", { event });
  migrated.sendToClient("notification", { event: { ...event, id: "second" } });
  await tick();
  assert.equal(queue.state.pending.length, 1);
  assert.equal(completed.length, 2);
  assert.match(completed[1], /requests are closed/);
  stop();
  assert.equal(getEventListeners(migrated, "message").length, 0);
  assert.equal(getEventListeners(migrated, "close").length, 0);
});

test("one Twitch token handles rewards and queue commands while suppressing chat song requests", async (t) => {
  const sockets = [];
  const replies = [];
  t.mock.method(globalThis, "WebSocket", function (url) {
    assert.equal(url, "wss://eventsub.wss.twitch.tv/ws");
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url instanceof URL) {
      if (url.pathname.endsWith("/moderators")) {
        assert.equal(url.searchParams.get("broadcaster_id"), "100");
        assert.equal(url.searchParams.get("user_id"), "42");
        assert.equal(options.headers.Authorization, "Bearer token123");
        return Response.json({ data: [{ user_id: "42" }] });
      }
      return Response.json({ data: [{ id: "100" }] });
    }
    if (url.includes("/validate")) {
      assert.equal(options.headers.Authorization, "OAuth token123");
      return Response.json({
        ...access,
        scopes: [
          ...access.scopes,
          "moderation:read",
          "user:read:chat",
          "user:write:chat",
        ],
      });
    }
    assert.equal(options.headers.Authorization, "Bearer token123");
    if (url.endsWith("/chat/messages")) {
      replies.push(JSON.parse(options.body));
      return Response.json({ data: [{ is_sent: true }] });
    }
    return new Response(null, { status: 202 });
  });
  const submit = t.mock.fn(async () => ({
    id: "request",
    track: parseTrack("https://youtu.be/abcdefghijk"),
  }));
  const queue = {
    state: { current: null, pending: [], requestsOpen: true },
    setRequestsOpen(open) {
      this.state.requestsOpen = open;
    },
  };
  const chat = createChatConnections(
    queue,
    { add: submit, confirmation: () => "Queued #1: Song." },
    () => {},
  );
  t.after(chat.close);
  const active = { ...settings, TWITCH_MOD_TRACK_LIMIT: 0 };
  chat.apply(null, active);
  await tick();
  assert.equal(sockets.length, 2);
  const [chatSocket, rewards] = sockets;
  chatSocket.sendToClient("session_welcome", {
    session: { id: "chat-session" },
  });
  rewards.sendToClient("session_welcome", {
    session: { id: "reward-session" },
  });
  const message = (text, id, fields = {}) =>
    chatSocket.sendToClient(
      "notification",
      {
        event: {
          broadcaster_user_id: "100",
          chatter_user_id: "42",
          chatter_user_login: "viewer",
          message_id: id,
          message: { text },
          ...fields,
        },
      },
      "channel.chat.message",
    );
  message("!SR Artist Song", "chat-request");
  message("!sr Artist Song", "reward-chat-echo", {
    channel_points_custom_reward_id: id,
  });
  await tick();
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(replies.length, 0);
  rewards.sendToClient("notification", {
    event: {
      id: "redemption",
      broadcaster_user_id: "100",
      reward: { id },
      user_id: "42",
      user_name: "Viewer Name",
      user_login: "viewer",
      user_input: "Artist Song",
    },
  });
  await tick();
  assert.deepEqual(submit.mock.calls[0].arguments.slice(0, 3), [
    "Artist Song",
    { source: "twitch", id: "42", name: "Viewer Name", role: "moderator" },
    "auto",
  ]);
  assert.equal(submit.mock.callCount(), 1);
  assert.deepEqual(replies, [
    {
      broadcaster_id: "100",
      sender_id: "100",
      message: "@viewer Queued #1: Song.",
    },
  ]);
  const broadcaster = { chatter_user_id: "100", chatter_user_login: "caster" };
  message("!songqueue close", "reward-command-echo", {
    ...broadcaster,
    channel_points_custom_reward_id: id,
  });
  await tick();
  assert.equal(queue.state.requestsOpen, true);
  message("!songqueue close", "queue-command", broadcaster);
  await tick();
  assert.equal(queue.state.requestsOpen, false);
  assert.equal(submit.mock.callCount(), 1);
  chat.apply(active, { ...active, TWITCH_REWARDS_ENABLED: "off" });
  await tick();
  assert.equal(sockets.length, 3);
  const reconnected = sockets[2];
  reconnected.sendToClient("session_welcome", {
    session: { id: "chat-only-session" },
  });
  reconnected.sendToClient(
    "notification",
    {
      event: {
        broadcaster_user_id: "100",
        chatter_user_id: "42",
        chatter_user_login: "viewer",
        message_id: "chat-only-request",
        message: { text: "!sr Another Song" },
      },
    },
    "channel.chat.message",
  );
  await tick();
  assert.equal(submit.mock.callCount(), 2);
});

test(
  "reward confirmations use broadcaster authorization even without chat intake",
  { timeout: 4000 },
  async (t) => {
    const sockets = [];
    const replies = [];
    const failed = Promise.withResolvers();
    const queue = { state: { current: null, pending: [], requestsOpen: true } };
    const request = t.mock.fn(async () => ({
      track: parseTrack("https://youtu.be/abcdefghijk"),
    }));
    t.mock.method(globalThis, "WebSocket", function () {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (url.endsWith("/validate"))
        return Response.json({
          ...access,
          scopes: [...access.scopes, "user:write:chat"],
        });
      assert.equal(options.headers.Authorization, "Bearer token123");
      if (url.endsWith("/chat/messages")) {
        replies.push(JSON.parse(options.body));
        return Response.json({
          data: [
            replies.length === 1
              ? { is_sent: true }
              : { is_sent: false, drop_reason: { code: "automod_held" } },
          ],
        });
      }
      assert.equal(url, "https://api.twitch.tv/helix/eventsub/subscriptions");
      return new Response(null, { status: 202 });
    });
    const statuses = {};
    const chat = createChatConnections(
      queue,
      { add: request, confirmation: () => "Queued #1: Song." },
      (name, value) => {
        statuses[name] = value;
        if (name === "twitchRewards" && value.includes("Chat reply failed"))
          failed.resolve(value);
      },
    );
    t.after(chat.close);
    chat.apply(null, { ...settings });
    await tick();
    assert.equal(sockets.length, 1);
    assert.match(statuses.twitch, /user:read:chat/);
    sockets[0].sendToClient("session_welcome", {
      session: { id: "reward-session" },
    });
    const redeem = (suffix) =>
      sockets[0].sendToClient("notification", {
        event: {
          id: "redemption-" + suffix,
          broadcaster_user_id: "100",
          reward: { id },
          user_id: "42",
          user_name: "Viewer",
          user_login: "viewer",
          user_input: "Artist Song",
        },
      });
    redeem("one");
    await tick();
    assert.deepEqual(replies, [
      {
        broadcaster_id: "100",
        sender_id: "100",
        message: "@viewer Queued #1: Song.",
      },
    ]);
    assert.equal(statuses.twitchRewards, "Listening for redemptions");
    redeem("two");
    assert.match(await failed.promise, /automod_held/);
    assert.equal(request.mock.callCount(), 2);
  },
);
