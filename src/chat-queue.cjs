const defaultTwitchQueueCommand = "!songqueue";
const defaultDiscordQueueCommand = "songqueue";
const defaultDiscordRequestCommand = "songrequest";
const twitchCommandPattern = /^[!^][a-z0-9_-]+$/;
const discordCommandPattern = /^[a-z0-9_-]{1,32}$/;
const queueActions = [
  "help",
  "now",
  "list",
  "mine",
  "remove",
  "recent",
  "status",
  "open",
  "close",
  "skip",
  "bump",
];
const queueShortcutDefaults = Object.fromEntries(
  queueActions.map((action) => [
    "CHAT_SHORTCUT_" + action.toUpperCase(),
    ["skip", "remove"].includes(action) ? "!" + action : "",
  ]),
);

function queueShortcuts(settings) {
  return new Map(
    queueActions.flatMap((action) => {
      const key = "CHAT_SHORTCUT_" + action.toUpperCase();
      const command = settings[key] ?? queueShortcutDefaults[key];
      return command ? [[command, action]] : [];
    }),
  );
}

function youtubeQueueCommand(settings) {
  return (
    settings.YOUTUBE_QUEUE_COMMAND ||
    (settings.YOUTUBE_REQUEST_COMMAND === defaultTwitchQueueCommand
      ? "^songqueue"
      : defaultTwitchQueueCommand)
  );
}

const moderatorActions = ["open", "close", "skip", "bump"];
const queuePermissionOptions = {
  QUEUE_REMOVE_OWN: ["everyone", "moderators", "owners", "off"],
  QUEUE_REMOVE_ANY: ["moderators", "owners", "off"],
  QUEUE_MANAGE: ["moderators", "owners", "off"],
  QUEUE_SKIP: ["inherit", "moderators", "owners", "off"],
};
const queuePermissionDefaults = Object.fromEntries(
  Object.entries(queuePermissionOptions).map(([key, values]) => [
    key,
    values[0],
  ]),
);

function permits(access, role) {
  return (
    access === "everyone" ||
    (access === "moderators" && ["moderator", "owner"].includes(role)) ||
    (access === "owners" && role === "owner")
  );
}

function parseQueueArguments(argument, shortcut) {
  const args =
    argument?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  const action = shortcut ?? args.shift();
  const position = !args.length
    ? undefined
    : args.length === 1 && /^\d+$/.test(args[0])
      ? Number(args[0])
      : NaN;
  return { action, position };
}

function shortTitle(title, length = 27) {
  const clean = title.replace(/[\x00-\x1f\x7f]/g, " ").trim();
  return clean.length > length
    ? clean.slice(0, length - 1).toWellFormed() + "…"
    : clean;
}

function titleOf(entry, length) {
  return entry.track.provider === "local"
    ? "Local audio"
    : shortTitle(entry.track.title, length);
}

function runQueueCommand(
  queue,
  requester,
  role,
  action,
  position,
  settings = queuePermissionDefaults,
) {
  const { current, pending, recent, requestsOpen } = queue.state;
  const access = (key) => settings[key] ?? queuePermissionDefaults[key];
  const can = (key) => permits(access(key), role);
  const skipAccess =
    access("QUEUE_SKIP") === "inherit"
      ? access("QUEUE_MANAGE")
      : access("QUEUE_SKIP");
  if (action && !queueActions.includes(action))
    return "Unknown action. Choose the help action for available commands.";
  if (moderatorActions.includes(action)) {
    const required = action === "skip" ? skipAccess : access("QUEUE_MANAGE");
    if (!permits(required, role)) {
      return required === "moderators"
        ? "This action requires a chat moderator."
        : "Queue management is restricted by the host.";
    }
  }
  if (
    position != null &&
    (!Number.isSafeInteger(position) ||
      position < 1 ||
      !["list", "remove", "bump"].includes(action))
  ) {
    return "Use a positive queue position with list, remove, or bump.";
  }
  const owns = (entry) =>
    entry.requester.source === requester.source &&
    entry.requester.id === requester.id;
  switch (action) {
    case "help":
      return (
        "Queue: now, list [pos], mine, recent, status." +
        (can("QUEUE_REMOVE_OWN") || can("QUEUE_REMOVE_ANY")
          ? " remove [pos]."
          : "") +
        (can("QUEUE_MANAGE") ? " Manage: open, close, bump <pos>." : "") +
        (permits(skipAccess, role) ? " skip." : "")
      );
    case "now":
      if (current?.fallback)
        return "Fallback playlist: " + titleOf(current, 90) + ".";
      return current
        ? `Current request: ${titleOf(current, 90)}.`
        : "No active song request.";
    case "list": {
      if (!pending.length) return "No requests are waiting.";
      const start = position ?? 1;
      const shown = pending
        .slice(start - 1, start + 2)
        .map((entry, index) => `#${start + index} ${titleOf(entry, 20)}`);
      if (!shown.length) return "No request is waiting at that position.";
      const next = start + shown.length;
      return (
        shown.join(" | ") +
        (next <= pending.length ? ` | More: list ${next}` : "")
      );
    }
    case "mine": {
      const positions = pending.flatMap((entry, index) =>
        owns(entry) ? [`#${index + 1}`] : [],
      );
      const active =
        current && owns(current) ? "You requested the current track. " : "";
      const more =
        positions.length > 10 ? ` and ${positions.length - 10} more` : "";
      return (
        active +
        (positions.length
          ? `Your waiting requests: ${positions.slice(0, 10).join(", ")}${more}.`
          : "You have no waiting requests.")
      );
    }
    case "remove": {
      const own = can("QUEUE_REMOVE_OWN");
      const any = can("QUEUE_REMOVE_ANY");
      if (!own && !any)
        return "You do not have permission to remove queued tracks.";
      if (!own && position == null)
        return "Specify a queue position to remove a track.";
      const entry =
        position == null ? pending.findLast(owns) : pending[position - 1];
      if (!entry)
        return position == null
          ? "You have no waiting requests to remove."
          : "No request is waiting at that position.";
      if (!owns(entry) && !any)
        return "You can only remove your own waiting requests.";
      queue.remove(entry.id);
      return `Removed ${titleOf(entry, 90)}.`;
    }
    case "recent":
      return recent.length
        ? `Recent: ${recent
            .slice(0, 3)
            .map((title) => shortTitle(title))
            .join(" | ")}`
        : "No recent tracks yet.";
    case "status":
      return `Chat song requests are ${requestsOpen ? "open" : "closed"}. ${pending.length} waiting.`;
    case "open":
    case "close": {
      const open = action === "open";
      queue.setRequestsOpen(open);
      return `Chat song requests are ${open ? "open" : "closed"}.`;
    }
    case "skip":
      if (!current) return "No active song request to skip.";
      queue.advance(current.id);
      return `Skipped ${titleOf(current, 90)}.`;
    case "bump": {
      if (position == null)
        return "Choose a queue position to move to the front.";
      const entry = pending[position - 1];
      if (!entry) return "No request is waiting at that position.";
      queue.moveToFront(entry.id);
      return `Next in line: ${titleOf(entry, 90)}.`;
    }
    default: {
      if (!current && !pending.length) return "The song queue is empty.";
      const playing = current ? `Current: ${titleOf(current)}. ` : "";
      const next = pending.length ? ` Next: ${titleOf(pending[0])}.` : "";
      return `${playing}${pending.length} waiting.${next}`;
    }
  }
}

module.exports = {
  queueActions,
  runQueueCommand,
  defaultTwitchQueueCommand,
  defaultDiscordQueueCommand,
  defaultDiscordRequestCommand,
  twitchCommandPattern,
  discordCommandPattern,
  queuePermissionOptions,
  queuePermissionDefaults,
  parseQueueArguments,
  queueShortcutDefaults,
  queueShortcuts,
  youtubeQueueCommand,
};
