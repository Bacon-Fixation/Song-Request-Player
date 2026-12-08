const rewardIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const eventType = "channel.channel_points_custom_reward_redemption.add";
const rewardKeys = [
  "TWITCH_REWARDS_ENABLED",
  "TWITCH_REWARD_IDS",
  "TWITCH_CHANNEL",
  "TWITCH_OAUTH_TOKEN",
  "TWITCH_MOD_TRACK_LIMIT",
  "TWITCH_VIP_TRACK_LIMIT",
];

const { discardBody } = require("./http-response.cjs");
const {
  connectEventSub,
  TwitchConfigurationError,
} = require("./twitch-eventsub.cjs");

async function rewardAuth(env, fetcher, signal) {
  const channel = env.TWITCH_CHANNEL?.trim().replace(/^#/, "").toLowerCase();
  const token = env.TWITCH_OAUTH_TOKEN?.trim().replace(/^oauth:/i, "");
  if (!channel)
    throw new TwitchConfigurationError("Set your Twitch channel first.");
  if (!/^[a-z\d]{1,256}$/i.test(token || ""))
    throw new TwitchConfigurationError(
      "Save a broadcaster User Access Token under Connections → Twitch.",
    );
  const response = await fetcher("https://id.twitch.tv/oauth2/validate", {
    headers: { Authorization: "OAuth " + token },
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    await discardBody(response);
    if (response.status === 401)
      throw new TwitchConfigurationError(
        "The broadcaster token is invalid or expired.",
      );
    throw new Error("Twitch token validation is temporarily unavailable.");
  }
  const {
    login,
    user_id: userId,
    client_id: clientId,
    scopes,
  } = await response.json();
  if (
    login?.toLowerCase() !== channel ||
    !/^\d+$/.test(userId || "") ||
    !/^[a-z\d]+$/i.test(clientId || "")
  ) {
    throw new TwitchConfigurationError(
      "Sign in as the Twitch broadcaster for this channel.",
    );
  }
  if (
    !Array.isArray(scopes) ||
    !scopes.some((scope) =>
      ["channel:read:redemptions", "channel:manage:redemptions"].includes(
        scope,
      ),
    )
  ) {
    throw new TwitchConfigurationError(
      "The saved Twitch token needs channel:read:redemptions.",
    );
  }
  return {
    userId,
    scopes,
    headers: { "Client-Id": clientId, Authorization: "Bearer " + token },
  };
}

async function rewardRole(id, auth, env, fetcher, signal) {
  if (id === auth.userId) return "owner";
  const roles = [
    [
      "moderator",
      "TWITCH_MOD_TRACK_LIMIT",
      "moderation/moderators",
      ["moderation:read", "channel:manage:moderators"],
    ],
    [
      "vip",
      "TWITCH_VIP_TRACK_LIMIT",
      "channels/vips",
      ["channel:read:vips", "channel:manage:vips"],
    ],
  ];
  for (const [role, key, endpoint, scopes] of roles) {
    if (
      typeof env[key] !== "number" ||
      !scopes.some((scope) => auth.scopes.includes(scope))
    )
      continue;
    const url = new URL("https://api.twitch.tv/helix/" + endpoint);
    url.search = new URLSearchParams({
      broadcaster_id: auth.userId,
      user_id: id,
    });
    try {
      const response = await fetcher(url, {
        headers: auth.headers,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
      });
      if (!response.ok) await discardBody(response);
      else if (
        (await response.json()).data?.some((user) => user.user_id === id)
      )
        return role;
    } catch {
      // The normal viewer limit applies when Twitch cannot verify membership.
    }
  }
}

async function listTwitchRewards(env, fetcher = fetch) {
  const signal = AbortSignal.timeout(8000);
  const { userId, headers } = await rewardAuth(env, fetcher, signal);
  const url = new URL(
    "https://api.twitch.tv/helix/channel_points/custom_rewards",
  );
  url.searchParams.set("broadcaster_id", userId);
  const response = await fetcher(url, { headers, redirect: "error", signal });
  if (!response.ok) {
    await discardBody(response);
    throw new Error("Twitch could not list custom rewards for this channel.");
  }
  const { data } = await response.json();
  return Array.isArray(data)
    ? data
        .filter(
          (reward) =>
            rewardIdPattern.test(reward.id || "") &&
            typeof reward.title === "string" &&
            reward.is_enabled &&
            reward.is_user_input_required,
        )
        .map(({ id, title }) => ({ id, title }))
        .sort((a, b) => a.title.localeCompare(b.title))
    : [];
}

function connectTwitchRewards(
  env,
  status,
  onReward,
  {
    fetcher = fetch,
    openSocket = (url) => new WebSocket(url),
    seen = new Set(),
  } = {},
) {
  if (env.TWITCH_REWARDS_ENABLED !== "on") {
    status("Disabled");
    return;
  }
  const rewards = new Set(
    (env.TWITCH_REWARD_IDS || "")
      .toLowerCase()
      .split(/\s+/)
      .filter((id) => rewardIdPattern.test(id)),
  );
  if (!rewards.size) {
    status("Choose at least one reward.");
    return;
  }
  async function receiveReward(event, auth, signal) {
    if (
      event?.broadcaster_user_id !== auth.userId ||
      !rewards.has(event.reward?.id?.toLowerCase()) ||
      !/^\d+$/.test(event.user_id || "") ||
      typeof event.id !== "string" ||
      !event.id ||
      seen.has(event.id) ||
      typeof event.user_input !== "string" ||
      !event.user_input.trim()
    )
      return;
    seen.add(event.id);
    if (seen.size > 2048) seen.delete(seen.values().next().value);
    const requester = {
      source: "twitch",
      id: event.user_id,
      name: event.user_name?.trim() || event.user_login || "Twitch viewer",
    };
    const role = await rewardRole(requester.id, auth, env, fetcher, signal);
    if (role) requester.role = role;
    if (signal.aborted) return;
    return onReward(
      event.user_input.trim(),
      requester,
      signal,
      event.user_login,
      auth,
    );
  }

  return connectEventSub({
    type: eventType,
    label: "rewards",
    ready: "Listening for redemptions",
    status,
    fetcher,
    openSocket,
    async authorize(signal) {
      const auth = await rewardAuth(env, fetcher, signal);
      const condition = { broadcaster_user_id: auth.userId };
      if (rewards.size === 1)
        condition.reward_id = rewards.values().next().value;
      return { ...auth, condition };
    },
    onEvent: receiveReward,
  });
}

module.exports = {
  connectTwitchRewards,
  listTwitchRewards,
  rewardIdPattern,
  rewardKeys,
};
