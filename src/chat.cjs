const {
  connectionFlags,
  connectionEnabled,
} = require("./service-connections.cjs");
const { discardBody } = require("./http-response.cjs");
const { addAbortListener } = require("node:events");
const { setTimeout: sleep } = require("node:timers/promises");
const {
  connectEventSub,
  TwitchConfigurationError,
} = require("./twitch-eventsub.cjs");
const { randomUUID } = require("node:crypto");
const { formatQueuedTrack, formatConversion } = require("./track-policy.cjs");
const { safeAvatar } = require("./requester-avatar.cjs");
const {
  createRequests,
  requestServiceHelp,
  enabledRequestServices,
  requestServiceDefaults,
} = require("./requests.cjs");
const { connectTwitchRewards, rewardKeys } = require("./twitch-rewards.cjs");
const { connectYouTubeChat } = require("./youtube-live-chat.cjs");
const {
  queueActions,
  runQueueCommand,
  defaultTwitchQueueCommand,
  defaultDiscordQueueCommand,
  defaultDiscordRequestCommand,
  twitchCommandPattern,
  discordCommandPattern,
  parseQueueArguments,
  queueShortcutDefaults,
  queueShortcuts,
} = require("./chat-queue.cjs");

function queueReply(queue, requester, role, action, position, settings) {
  try {
    return runQueueCommand(queue, requester, role, action, position, settings);
  } catch (error) {
    console.error("Queue action failed:", error.code || error.name);
    return "The player could not update the queue.";
  }
}

async function submit(requests, input, requester, service, signal, accepted) {
  try {
    const entry = await requests.add(input, requester, service, signal);
    accepted?.(entry);
    return requests.confirmation
      ? requests.confirmation(entry)
      : formatQueuedTrack(entry.track);
  } catch (error) {
    if (signal?.aborted)
      return "The chat connection closed before the request was added.";
    if (error.code) {
      console.error("Queue write failed:", error.code);
      return "The player could not save your request.";
    }
    return error.message;
  }
}

function createTwitchReplies(fetcher = fetch) {
  const outgoing = [];
  let draining = false;
  let lastReply = 0;

  async function post(auth, signal, message, parent) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const wait = 1500 - (Date.now() - lastReply);
      if (wait > 0) await sleep(wait, undefined, { signal });
      signal.throwIfAborted();
      const { headers, condition } = auth;
      lastReply = Date.now();
      const response = await fetcher(
        "https://api.twitch.tv/helix/chat/messages",
        {
          method: "POST",
          redirect: "error",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            broadcaster_id: condition.broadcaster_user_id,
            sender_id: auth.userId ?? condition.user_id,
            message,
            ...(parent ? { reply_parent_message_id: parent } : {}),
          }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        },
      );
      if (!response.ok) {
        await discardBody(response);
        if (response.status === 429 && attempt === 0) {
          const reset =
            Number(response.headers.get("Ratelimit-Reset")) * 1000 - Date.now();
          if (reset <= 30_000) {
            await sleep(Math.max(1500, reset + 100), undefined, { signal });
            continue;
          }
        }
        if (response.status === 401)
          throw new Error(
            "Check the saved Twitch token and user:write:chat scope.",
          );
        if (response.status === 403)
          throw new Error("Twitch denied permission to send chat messages.");
        throw new Error("Twitch chat returned HTTP " + response.status + ".");
      }
      const result = (await response.json().catch(() => null))?.data?.[0];
      if (result?.is_sent === true) return;
      const reason = result?.drop_reason?.code;
      throw new Error(
        /^[a-z0-9_-]{1,64}$/i.test(reason || "")
          ? "Twitch dropped the chat message (" + reason + ")."
          : "Twitch did not confirm chat delivery.",
      );
    }
  }

  async function drain() {
    draining = true;
    while (outgoing.length) {
      const { auth, signal, message, parent, resolve, reject } =
        outgoing.shift();
      try {
        await post(auth, signal, message, parent);
        resolve();
      } catch (error) {
        reject(error);
      }
    }
    draining = false;
  }

  return async (auth, signal, text, login, parent) => {
    signal.throwIfAborted();
    if (outgoing.length >= 20)
      throw new Error("The Twitch reply queue is full.");
    const mention = /^[a-z\d_]{1,25}$/i.test(login || "")
      ? "@" + login + " "
      : "";
    const message = (mention + text)
      .replace(/[\r\n\0]/g, " ")
      .slice(0, 500)
      .toWellFormed();
    return new Promise((resolve, reject) => {
      outgoing.push({ auth, signal, message, parent, resolve, reject });
      if (!draining) void drain();
    });
  };
}

function connectTwitch(
  env,
  queue,
  status,
  requests = createRequests(queue),
  permissions = env,
  watchConversion,
  reply = createTwitchReplies(),
) {
  const channel = env.TWITCH_CHANNEL?.trim().toLowerCase().replace(/^#/, "");
  const token = env.TWITCH_OAUTH_TOKEN?.trim().replace(/^oauth:/i, "");
  const command = (env.TWITCH_REQUEST_COMMAND || "!sr").trim().toLowerCase();
  const queueCommand = env.TWITCH_QUEUE_COMMAND || defaultTwitchQueueCommand;
  const shortcuts = queueShortcuts(env);
  const rewardsEnabled = env.TWITCH_REWARDS_ENABLED === "on";
  const rewardIds = new Set(
    rewardsEnabled ? env.TWITCH_REWARD_IDS?.split(/\s+/) : [],
  );
  if (!channel && !token) {
    status("Disabled");
    return;
  }
  if (!token) {
    status("OAuth token needed");
    return;
  }
  if (!/^[a-z\d]{1,256}$/i.test(token)) {
    status("Invalid OAuth token format");
    return;
  }
  if (!/^[a-z0-9_]{1,25}$/.test(channel || "")) {
    status("Check the Twitch channel");
    return;
  }
  if (!twitchCommandPattern.test(command)) {
    status("Invalid request command");
    return;
  }
  if (!twitchCommandPattern.test(queueCommand) || command === queueCommand) {
    status("Invalid queue command");
    return;
  }

  const type = "channel.chat.message";
  const fetcher = fetch;
  let statusRevision = 0;

  async function lookupDisplayName(userId, headers, signal) {
    try {
      const url = new URL("https://api.twitch.tv/helix/users");
      url.searchParams.set("id", userId);
      const profile = await fetcher(url, {
        headers,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
      });
      if (profile.ok) {
        const { data } = await profile.json();
        return data?.find((user) => user.id === userId)?.display_name;
      }
      await discardBody(profile);
    } catch {
      // The login from token validation remains available if the profile lookup fails.
    }
  }

  async function authorize(signal) {
    const response = await fetcher("https://id.twitch.tv/oauth2/validate", {
      headers: { Authorization: "OAuth " + token },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await discardBody(response);
      if (response.status === 401)
        throw new TwitchConfigurationError(
          "Twitch token is invalid or expired.",
        );
      throw new Error("Twitch token validation is temporarily unavailable.");
    }
    const data = await response.json();
    const username = data.login?.toLowerCase();
    if (
      !/^\d+$/.test(data.user_id || "") ||
      !/^[a-z\d]+$/i.test(data.client_id || "") ||
      !username
    ) {
      throw new TwitchConfigurationError("Use a Twitch User Access Token.");
    }
    if (
      !["user:read:chat", "user:write:chat"].every((scope) =>
        data.scopes?.includes(scope),
      )
    ) {
      throw new TwitchConfigurationError(
        "Twitch chat requires user:read:chat and user:write:chat. Replace the bot token.",
      );
    }
    const headers = {
      Authorization: "Bearer " + token,
      "Client-Id": data.client_id,
    };
    let broadcasterId = data.user_id;
    if (channel !== username) {
      const url = new URL("https://api.twitch.tv/helix/users");
      url.searchParams.set("login", channel);
      const users = await fetcher(url, { headers, redirect: "error", signal });
      if (!users.ok) {
        await discardBody(users);
        throw new Error("Twitch channel lookup is temporarily unavailable.");
      }
      broadcasterId = (await users.json()).data?.[0]?.id;
      if (!/^\d+$/.test(broadcasterId || ""))
        throw new TwitchConfigurationError("Twitch channel not found.");
    }
    return {
      headers,
      condition: { broadcaster_user_id: broadcasterId, user_id: data.user_id },
      identity: {
        username,
        displayName: lookupDisplayName(data.user_id, headers, signal),
      },
    };
  }

  const seen = new Set();
  const stop = connectEventSub({
    type,
    label: "chat",
    ready: "Connected",
    status(value, identity) {
      const revision = ++statusRevision;
      status(value, identity && { displayName: identity.username });
      if (identity) {
        void identity.displayName.then((displayName) => {
          if (
            displayName &&
            displayName !== identity.username &&
            revision === statusRevision
          ) {
            status(value, { displayName });
          }
        });
      }
    },
    authorize,
    fetcher,
    async onEvent(event, auth, signal) {
      const { condition } = auth;
      const id = event?.chatter_user_id;
      const text = event?.message?.text;
      const local =
        !event?.source_broadcaster_user_id ||
        event.source_broadcaster_user_id === condition.broadcaster_user_id;
      if (
        event?.broadcaster_user_id !== condition.broadcaster_user_id ||
        !/^\d+$/.test(id || "") ||
        (id === condition.user_id && id !== condition.broadcaster_user_id) ||
        typeof text !== "string" ||
        (local &&
          rewardIds.has(event.channel_points_custom_reward_id?.toLowerCase()))
      )
        return;
      const [, typed, argument] = /^(\S+)(?:\s+(.+))?$/.exec(text.trim()) || [];
      const action = typed?.toLowerCase();
      const wantsServiceHelp =
        action === command &&
        (!argument || /^(help|services)$/i.test(argument.trim()));
      if (rewardsEnabled && action === command && !wantsServiceHelp) return;
      const shortcut = shortcuts.get(action);
      if (action !== command && action !== queueCommand && !shortcut) return;
      const messageId = event.message_id;
      if (typeof messageId !== "string" || !messageId || seen.has(messageId))
        return;
      seen.add(messageId);
      if (seen.size > 2048) seen.delete(seen.values().next().value);
      const badges = new Set(
        local && Array.isArray(event.badges)
          ? event.badges.map((badge) => badge.set_id)
          : [],
      );
      const role =
        local && id === condition.broadcaster_user_id
          ? "owner"
          : badges.has("moderator")
            ? "moderator"
            : badges.has("vip")
              ? "vip"
              : "viewer";
      const login = event.chatter_user_login;
      const requester = {
        source: "twitch",
        id,
        name: event.chatter_user_name?.trim() || login || "Twitch viewer",
        role,
      };
      const send = (response) =>
        reply(auth, signal, response, login, local ? messageId : undefined);
      if (
        wantsServiceHelp ||
        (action === queueCommand && /^services$/i.test(argument?.trim() ?? ""))
      ) {
        await send(requestServiceHelp(permissions, command, rewardsEnabled));
      } else if (action === command) {
        const response = await submit(
          requests,
          argument,
          requester,
          "auto",
          signal,
          (entry) => watchConversion?.(entry, signal, send),
        );
        if (!signal.aborted) await send(response);
      } else {
        const operation = parseQueueArguments(
          argument,
          action === queueCommand ? undefined : shortcut,
        );
        const response = queueReply(
          queue,
          requester,
          role,
          operation.action,
          operation.position,
          permissions,
        );
        await send(
          operation.action === "help" && operation.position === undefined
            ? response + ` Services: ${queueCommand} services.`
            : response,
        );
      }
    },
  });
  return () => {
    statusRevision++;
    stop();
  };
}

function connectDiscord(
  env,
  queue,
  status,
  requests = createRequests(queue),
  registration = { pending: Promise.resolve() },
  permissions = env,
  watchConversion,
  onClient = () => {},
  onVoiceChannelChange = () => {},
  onMemberVoiceChange = () => {},
) {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  const guild = env.DISCORD_GUILD_ID?.trim();
  const channel = env.DISCORD_CHANNEL_ID?.trim();
  const requestCommand =
    env.DISCORD_REQUEST_COMMAND || defaultDiscordRequestCommand;
  const queueCommand = env.DISCORD_QUEUE_COMMAND || defaultDiscordQueueCommand;
  if (!token && !guild && !channel) {
    status("Disabled");
    return;
  }
  if (!token) {
    status("Bot token needed");
    return;
  }
  if (
    !/^\d{17,20}$/.test(guild || "") ||
    (channel && !/^\d{17,20}$/.test(channel))
  ) {
    status("Check server and channel IDs");
    return;
  }
  if (
    ![requestCommand, queueCommand].every((command) =>
      discordCommandPattern.test(command),
    ) ||
    queueCommand === requestCommand
  ) {
    status("Invalid Discord command names");
    return;
  }
  const {
    Client,
    Events,
    GatewayIntentBits,
    MessageFlags,
    Routes,
    ApplicationCommandType,
    ApplicationCommandOptionType,
    PermissionFlagsBits,
  } = require("discord.js");
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  });
  const enabled = enabledRequestServices(env);
  const requestDefinition = {
    name: requestCommand,
    description: "Request a song by title or track link",
    options: [
      {
        name: "query",
        description: "Song title and artist, or a track URL",
        type: ApplicationCommandOptionType.String,
        required: true,
      },
      {
        name: "service",
        description: "Service to use for this request",
        type: ApplicationCommandOptionType.String,
        choices: [
          { name: "YouTube", value: "youtube" },
          { name: "SoundCloud (track link)", value: "soundcloud" },
          { name: "Spotify", value: "spotify" },
          { name: "Audius", value: "audius" },
          { name: "Apple Music (Auto-Match)", value: "apple-music" },
        ].filter((choice) => enabled.includes(choice.value)),
      },
    ],
  };
  const queueDefinition = {
    name: queueCommand,
    description: "View or manage the song request queue",
    options: [
      {
        name: "action",
        description: "Queue action (leave blank for a summary)",
        type: ApplicationCommandOptionType.String,
        choices: queueActions.map((value) => ({ name: value, value })),
      },
      {
        name: "position",
        description: "Waiting queue position for list, remove, or bump",
        type: ApplicationCommandOptionType.Integer,
        min_value: 1,
      },
    ],
  };
  let stopped = false;
  let registered = false;
  let intake = new AbortController();
  let connectionRevision = 0;
  const availableCommands = new Set();
  status("Connecting");

  function reportConnection() {
    const revision = ++connectionRevision;
    const server = client.guilds.cache.get(guild);
    const room = channel ? server?.channels.cache.get(channel) : undefined;
    const identity = (server, room) => ({
      displayName:
        server?.members.me?.displayName ||
        client.user?.displayName ||
        client.user?.username,
      guildName: server?.name,
      channelName: room?.guildId === guild ? room.name : undefined,
      channelRestricted: Boolean(channel),
    });
    status("Connected", identity(server, room));
    if (server && (!channel || room)) return;

    async function resolveNames() {
      const resolvedServer = server ?? (await client.guilds.fetch(guild));
      const resolvedRoom = channel
        ? (room ??
          (await resolvedServer.channels.fetch(channel).catch(() => null)))
        : undefined;
      if (!stopped && client.isReady() && revision === connectionRevision) {
        status("Connected", identity(resolvedServer, resolvedRoom));
      }
    }

    void resolveNames().catch(() => {});
  }

  function reportInterruption(message) {
    connectionRevision++;
    status(message);
  }

  async function registerCommands() {
    if (stopped) return;
    try {
      const app = client.application.id;
      const route = Routes.applicationGuildCommands(app, guild);
      const commands = (await client.rest.get(route)).filter(
        (command) => command.type === ApplicationCommandType.ChatInput,
      );
      if (stopped) return;
      // The descriptions and option names identify the commands after a rename.
      const updates = [];
      let conflict;
      for (const body of [requestDefinition, queueDefinition]) {
        const existing = commands.find((command) => command.name === body.name);
        const matches = commands.filter((command) => {
          const options = command.options ?? [];
          if (
            body === queueDefinition &&
            command.name === defaultDiscordQueueCommand &&
            command.description === "Show the current track and next request" &&
            !options.length
          )
            return true;
          if (command.description !== body.description) return false;
          if (
            body === requestDefinition &&
            command.name === defaultDiscordRequestCommand &&
            options.length === 1
          ) {
            return (
              options[0].name === "query" &&
              options[0].type === ApplicationCommandOptionType.String
            );
          }
          return (
            options.length === body.options.length &&
            body.options.every((option) =>
              options.some(
                (saved) =>
                  saved.name === option.name && saved.type === option.type,
              ),
            )
          );
        });
        if (matches.length > 1) {
          conflict = body.name;
          continue;
        }
        const previous = matches[0];
        if (existing && existing === previous)
          availableCommands.add(existing.name);
        updates.push({ body, id: previous?.id, name: previous?.name });
      }
      const ownedIds = new Set(
        updates.map((update) => update.id).filter(Boolean),
      );
      const occupied = new Map(
        commands.map((command) => [command.name, command.id]),
      );
      conflict ??= updates.find(
        ({ body }) =>
          occupied.has(body.name) && !ownedIds.has(occupied.get(body.name)),
      )?.body.name;
      if (conflict) {
        status(`Discord /${conflict} conflicts with an existing command`);
        return;
      }
      while (updates.length) {
        if (stopped) return;
        const index = updates.findIndex(
          ({ body, id }) =>
            !occupied.has(body.name) || occupied.get(body.name) === id,
        );
        if (index < 0) {
          // Both commands need the other's name. Move one aside while keeping its identity.
          const command = updates[0];
          let temporary;
          do {
            temporary = `srp-${randomUUID().replaceAll("-", "").slice(0, 20)}`;
          } while (
            occupied.has(temporary) ||
            updates.some((update) => update.body.name === temporary)
          );
          await client.rest.patch(
            Routes.applicationGuildCommand(app, guild, command.id),
            {
              body: { ...command.body, name: temporary },
            },
          );
          occupied.delete(command.name);
          occupied.set(temporary, command.id);
          command.name = temporary;
          continue;
        }
        const [{ body, id, name }] = updates.splice(index, 1);
        if (id) {
          await client.rest.patch(
            Routes.applicationGuildCommand(app, guild, id),
            { body },
          );
          occupied.delete(name);
          occupied.set(body.name, id);
        } else {
          await client.rest.post(route, { body });
        }
        availableCommands.add(body.name);
      }
      registered = true;
      if (!stopped && client.isReady()) reportConnection();
    } catch (error) {
      if (!stopped)
        status(
          [10004, 50001, 50013].includes(error.code)
            ? "Check bot installation and server ID"
            : "Command registration failed",
        );
    }
  }
  client.once(Events.ClientReady, () => {
    if (stopped) return;
    onClient(client);
    registration.pending = registration.pending.then(registerCommands);
  });
  client.on(Events.VoiceStateUpdate, (previous, next) => {
    if (next.guild.id !== guild || previous.channelId === next.channelId)
      return;
    if (next.id === client.user?.id) onVoiceChannelChange(next.channelId);
    else onMemberVoiceChange(next.id);
  });
  client.on(Events.ShardReconnecting, () => {
    intake.abort();
    reportInterruption("Reconnecting");
  });
  client.on(Events.ShardResume, () => {
    if (intake.signal.aborted) intake = new AbortController();
    if (registered) reportConnection();
    else status("Commands unavailable");
  });
  client.on(Events.ShardError, () =>
    reportInterruption("Connection interrupted"),
  );
  client.on(Events.Error, () => reportInterruption("Connection interrupted"));
  client.on(Events.InteractionCreate, async (interaction) => {
    const { signal } = intake;
    if (
      stopped ||
      signal.aborted ||
      !interaction.isChatInputCommand() ||
      interaction.guildId !== guild ||
      !availableCommands.has(interaction.commandName)
    )
      return;
    try {
      const allowedMentions = { parse: [] };
      const reply = (content) =>
        interaction.reply({
          content,
          flags: MessageFlags.Ephemeral,
          allowedMentions,
        });
      if (channel && interaction.channelId !== channel) {
        await reply("Use the configured song request channel.");
        return;
      }
      const requester = {
        source: "discord",
        id: interaction.user.id,
        name:
          interaction.member?.displayName ||
          interaction.member?.nick ||
          interaction.user.globalName ||
          interaction.user.username,
      };
      const avatar = safeAvatar(
        "discord",
        interaction.member?.displayAvatarURL?.({ size: 64 }) ||
          interaction.user.displayAvatarURL?.({ size: 64 }),
      );
      if (avatar) requester.avatar = avatar;
      if (interaction.commandName === queueCommand) {
        const role =
          interaction.guild?.ownerId === interaction.user.id
            ? "owner"
            : interaction.memberPermissions?.has(
                  PermissionFlagsBits.ManageMessages,
                )
              ? "moderator"
              : "viewer";
        const action = interaction.options.getString("action");
        const position = interaction.options.getInteger("position");
        await reply(
          queueReply(queue, requester, role, action, position, permissions),
        );
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (signal.aborted) return;
      const input =
        interaction.options.getString("query") ??
        interaction.options.getString("link");
      const deadline =
        (interaction.createdTimestamp ?? Date.now()) + 14 * 60_000;
      const content = await submit(
        requests,
        input,
        requester,
        interaction.options.getString("service") ?? "auto",
        signal,
        (entry) => {
          watchConversion?.(
            entry,
            signal,
            (text) =>
              interaction.followUp({
                content: text,
                flags: MessageFlags.Ephemeral,
                allowedMentions,
              }),
            deadline,
          );
        },
      );
      if (!signal.aborted)
        await interaction.editReply({ content, allowedMentions });
    } catch {
      if (!signal.aborted)
        console.error("Discord could not send a command reply.");
    }
  });
  client.login(token).catch((error) => {
    if (!stopped)
      status(
        error.code === "TokenInvalid" || error.status === 401
          ? "Bot token rejected"
          : "Could not connect to Discord",
      );
  });
  return () => {
    stopped = true;
    onClient(undefined);
    intake.abort();
    client
      .destroy()
      .catch(() => console.warn("Discord connection cleanup failed."));
  };
}

function createChatConnections(
  queue,
  requests,
  status,
  permissions,
  onVoiceChannelChange,
  onMemberVoiceChange,
) {
  let discordClient;
  const registration = { pending: Promise.resolve() };
  const conversions = new Map();
  const seenRedemptions = new Set();
  const reply = createTwitchReplies();

  async function submitReward(
    input,
    requester,
    signal,
    login,
    auth,
    reportReply,
  ) {
    const send = async (text) => {
      try {
        if (!auth.scopes.includes("user:write:chat")) {
          throw new Error(
            "Add user:write:chat to the saved broadcaster token.",
          );
        }
        await reply(auth, signal, text, login);
        if (!signal.aborted) reportReply("");
      } catch (error) {
        if (!signal.aborted)
          reportReply(error.message || "Twitch chat delivery failed.");
      }
    };
    const response = await submit(
      requests,
      input,
      requester,
      "auto",
      signal,
      (entry) => watchConversion(entry, signal, send),
    );
    if (!signal.aborted) await send(response);
  }

  function watchConversion(entry, signal, deliver, deadline = Infinity) {
    const remaining = deadline - Date.now();
    if (entry.track.provider !== "spotify" || signal.aborted || remaining <= 0)
      return;
    forgetConversion(entry.id);
    const cleanup = addAbortListener(signal, () => forgetConversion(entry.id));
    const timer = Number.isFinite(remaining)
      ? setTimeout(() => forgetConversion(entry.id), remaining)
      : undefined;
    timer?.unref();
    conversions.set(entry.id, { signal, deliver, deadline, cleanup, timer });
  }

  function forgetConversion(id) {
    const notice = conversions.get(id);
    if (!notice) return;
    conversions.delete(id);
    notice.cleanup[Symbol.dispose]();
    clearTimeout(notice.timer);
  }

  function queueChanged(previous) {
    if (!conversions.size) return;
    const { current, pending } = queue.state;
    const active = new Set([current?.id, ...pending.map((entry) => entry.id)]);
    const now = Date.now();
    for (const [id, notice] of conversions) {
      if (notice.signal.aborted || notice.deadline <= now || !active.has(id))
        forgetConversion(id);
    }
    if (
      previous?.id !== current?.id ||
      previous?.track.provider !== "spotify" ||
      current?.track.provider !== "youtube"
    )
      return;
    const notice = conversions.get(current.id);
    if (!notice) return;
    forgetConversion(current.id);
    Promise.resolve()
      .then(() => {
        if (!notice.signal.aborted)
          return notice.deliver(formatConversion(permissions));
      })
      .catch(() => {});
  }

  const platforms = {
    twitch: {
      connect: (env, queue, status, requests) =>
        connectTwitch(
          env,
          queue,
          status,
          requests,
          permissions,
          watchConversion,
          reply,
        ),
      keys: [
        "TWITCH_CHANNEL",
        "TWITCH_OAUTH_TOKEN",
        "TWITCH_REQUEST_COMMAND",
        "TWITCH_QUEUE_COMMAND",
        "TWITCH_REWARDS_ENABLED",
        "TWITCH_REWARD_IDS",
        ...Object.keys(queueShortcutDefaults),
      ],
    },
    twitchRewards: {
      connect(env, _queue, status) {
        let connection;
        let replyError = "";
        const refresh = () =>
          status(
            replyError && connection === "Listening for redemptions"
              ? connection + " — Chat reply failed. " + replyError
              : connection,
          );
        return connectTwitchRewards(
          env,
          (value) => {
            connection = value;
            refresh();
          },
          (input, requester, signal, login, auth) =>
            submitReward(input, requester, signal, login, auth, (error) => {
              if (replyError === error) return;
              replyError = error;
              refresh();
            }),
          { seen: seenRedemptions },
        );
      },
      keys: rewardKeys,
    },
    discord: {
      connect: (env, queue, status, requests) =>
        connectDiscord(
          env,
          queue,
          status,
          requests,
          registration,
          permissions,
          watchConversion,
          (client) => {
            discordClient = client;
            if (!client) onVoiceChannelChange?.(undefined);
          },
          onVoiceChannelChange,
          onMemberVoiceChange,
        ),
      keys: [
        "DISCORD_BOT_TOKEN",
        "DISCORD_GUILD_ID",
        "DISCORD_CHANNEL_ID",
        "DISCORD_REQUEST_COMMAND",
        "DISCORD_QUEUE_COMMAND",
        ...Object.keys(requestServiceDefaults),
      ],
    },
    youtube: {
      connect: (env, queue, status, requests) =>
        connectYouTubeChat(env, status, requests, {
          moderate: (requester, role, action, position) =>
            queueReply(queue, requester, role, action, position, permissions),
        }),
      keys: [
        "YOUTUBE_API_KEY",
        "YOUTUBE_LIVE_VIDEO",
        "YOUTUBE_REQUEST_COMMAND",
        "YOUTUBE_QUEUE_COMMAND",
        ...Object.keys(queueShortcutDefaults),
      ],
    },
  };

  function apply(active, saved, retry) {
    const previous = active && { ...active };
    for (const [name, platform] of Object.entries(platforms)) {
      const flag = connectionFlags[name === "twitchRewards" ? "twitch" : name];
      const keys = [...platform.keys, flag];
      if (
        active &&
        name !== retry &&
        !keys.some((key) => previous[key] !== saved[key])
      )
        continue;
      stop(platform);
      if (active) {
        for (const key of keys) active[key] = saved[key];
      }
      if (!connectionEnabled(saved, name)) {
        status(name, "Disconnected (settings saved)");
        continue;
      }
      const attempt = {};
      platform.attempt = attempt;
      try {
        platform.stop = platform.connect(
          saved,
          queue,
          (value, identity) => {
            if (platform.attempt === attempt) status(name, value, identity);
          },
          requests,
        );
      } catch (error) {
        console.error(
          `Could not start ${name} connection:`,
          error.code || error.name,
        );
        status(name, "Could not start connection");
      }
    }
  }

  function stop(platform) {
    platform.attempt = undefined;
    platform.stop?.();
    platform.stop = undefined;
  }

  return {
    apply,
    queueChanged,
    memberInVoiceChannel(guildId, channelId, userId) {
      if (!userId || !channelId || !discordClient?.isReady()) return false;
      const guild = discordClient.guilds.cache?.get(guildId);
      return guild?.voiceStates?.cache?.get(userId)?.channelId === channelId;
    },
    async voiceChannel(guildId, channelId) {
      const client = discordClient;
      if (!client?.isReady())
        throw new Error("Connect the Discord bot before joining voice.");
      const server = await client.guilds.fetch(guildId);
      const channel = await server.channels.fetch(channelId).catch(() => null);
      if (discordClient !== client || !client.isReady()) {
        throw new Error(
          "The Discord bot connection changed. Try joining again.",
        );
      }
      if (
        channel?.type !== require("discord.js").ChannelType.GuildVoice ||
        channel.guildId !== guildId
      ) {
        throw new Error("Choose a voice channel in the saved Discord server.");
      }
      if (!channel.joinable || !channel.speakable) {
        throw new Error(
          "Allow the bot to connect and speak in this voice channel.",
        );
      }
      return channel;
    },
    close() {
      for (const id of conversions.keys()) forgetConversion(id);
      Object.values(platforms).forEach(stop);
    },
  };
}

module.exports = { connectTwitch, connectDiscord, createChatConnections };
