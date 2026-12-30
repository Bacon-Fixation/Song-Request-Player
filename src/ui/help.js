"use strict";

// The wizard distinguishes optional, incomplete setup from a failed connection.
// Saved credential flags are booleans; no secret values are sent to this UI.
function setupServiceSummary(view, state, service) {
  if (!view) return { text: "Checking saved settings", action: null };
  const { settings, savedCredentials } = view;
  const missing = {
    discord: !savedCredentials.DISCORD_BOT_TOKEN ? "Bot Token needed" :
      !settings.DISCORD_GUILD_ID ? "Server ID needed" : "",
    twitch: !savedCredentials.TWITCH_OAUTH_TOKEN ? "Access Token needed" :
      !settings.TWITCH_CHANNEL ? "Channel username needed" : "",
    youtube: !savedCredentials.YOUTUBE_API_KEY ? "API key needed" : "",
  };
  if (missing[service]) return { text: `Not set up — ${missing[service]}`, action: "setup" };
  if (service === "youtube" && !settings.YOUTUBE_LIVE_VIDEO)
    return { text: "API key saved — Live Chat optional", action: "setup" };
  const connection = state?.statuses?.[service];
  if (state?.serviceConnections?.[service]?.enabled === false)
    return { text: "Disconnected — settings saved", action: "connect" };
  if (!connection) return { text: "Checking connection", action: null };
  if (/^(Connected|Connecting|Reconnecting|Checking Twitch token|Signing in|Joining|Waiting for YouTube livestream chat)/.test(connection))
    return { text: connection, action: null };
  if (/token.*(?:invalid|expired|rejected|needed)|invalid.*token|replace the bot token|use a Twitch User Access Token|check the Twitch channel|check server and channel IDs|API key needed|check the URL|check the key and stream|check the token and scopes|revoked access|invalid.*command/i.test(connection))
    return { text: connection, action: "setup" };
  return { text: connection, action: "retry" };
}

{
  const panel = document.getElementById("help-panel");
  const form = document.getElementById("setup-form");
  const fields = Array.from(form.querySelectorAll("fieldset"));
  const steps = Array.from(panel.querySelectorAll("[data-step]"));
  const finish = document.getElementById("setup-finish");
  const save = document.getElementById("setup-save");
  const skip = document.getElementById("setup-next");
  const restart = document.getElementById("setup-restart");
  const copy = document.getElementById("copy-spotify-uri");
  const connect = document.getElementById("setup-connect-spotify");
  const status = document.getElementById("setup-status");
  const errorNotice = document.getElementById("setup-error");
  const spotifyStatus = document.getElementById("setup-spotify-status");
  const discordStatus = document.getElementById("setup-discord-status");
  const twitchStatus = document.getElementById("setup-twitch-status");
  const youtubeStatus = document.getElementById("setup-youtube-status");
  const retryButtons = Array.from(panel.querySelectorAll("[data-reconnect]"));
  document.getElementById("open-setup-wizard").addEventListener("click", () => {
    document.getElementById("help-tab").click();
    document.getElementById("setup-heading").scrollIntoView({ block: "start" });
  });
  let step = 0;
  let view;
  let playerState;
  let busy = false;
  let connecting = false;
  let stateRevision = 0;

  function render() {
    const provider = steps[step].dataset.step;
    for (const button of steps) {
      if (button.dataset.step === provider)
        button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
      button.disabled = busy;
    }
    for (const field of fields) {
      field.hidden = field.dataset.provider !== provider;
      field.disabled = field.hidden || !view || busy;
    }
    finish.hidden = provider !== "finish";
    save.hidden = !finish.hidden;
    save.disabled = !view || busy;
    skip.hidden = save.hidden;
    skip.disabled = busy;
    restart.hidden = !view?.restartRequired;
    restart.disabled = busy || connecting;
    copy.disabled = !view;
    const spotifyIdSaved = Boolean(view?.settings.SPOTIFY_CLIENT_ID);
    connect.disabled = !view || connecting || busy ||
      (spotifyIdSaved && (!view.spotifyReady || !!playerState?.spotifyConnected));
    connect.textContent = !spotifyIdSaved ? "Set Up Spotify" :
      !view?.spotifyReady ? "Restart Required" : "Connect Spotify";
    spotifyStatus.textContent =
      playerState?.spotifyConnected && view?.spotifyReady
        ? "Connected"
        : view?.spotifyReady
          ? playerState?.spotifySessionSaved
            ? "Disconnected — sign-in saved"
            : "Ready — click Connect Spotify"
          : view?.settings.SPOTIFY_CLIENT_ID
            ? "Client ID saved — restart to connect"
            : "Not set up — optional";
    const summaries = {
      discord: setupServiceSummary(view, playerState, "discord"),
      twitch: setupServiceSummary(view, playerState, "twitch"),
      youtube: setupServiceSummary(view, playerState, "youtube"),
    };
    discordStatus.textContent = summaries.discord.text;
    twitchStatus.textContent = summaries.twitch.text;
    youtubeStatus.textContent = summaries.youtube.text;
    for (const button of retryButtons) {
      const service = button.dataset.reconnect;
      const { action } = summaries[service];
      button.hidden = !action;
      button.disabled = busy;
      const name = {
        twitch: "Twitch",
        discord: "Discord",
        youtube: "YouTube Chat",
      }[service];
      button.textContent = action === "setup"
        ? `Set Up ${name}`
        : action === "connect"
          ? `Connect ${name}`
          : `Retry ${name}`;
    }
  }

  function showView(next) {
    view = next;
    for (const input of form.querySelectorAll("input")) {
      if (input.hasAttribute("data-credential")) {
        const saved = view.savedCredentials[input.name];
        input.value = "";
        input.required = !saved;
        input.placeholder = saved ? "Saved — leave blank to keep it" : "Paste the copied key or token";
      } else {
        input.value = view.settings[input.name];
      }
    }
    document.getElementById("setup-spotify-uri").textContent =
      view.spotifyRedirectUri;
    document.getElementById("help-discord-request-command").textContent =
      "/" + view.settings.DISCORD_REQUEST_COMMAND;
    document.getElementById("help-youtube-request-command").textContent =
      view.settings.YOUTUBE_REQUEST_COMMAND;
    const commands = {
      twitch: view.settings.TWITCH_QUEUE_COMMAND,
      discord: "/" + view.settings.DISCORD_QUEUE_COMMAND,
      youtube:
        view.settings.YOUTUBE_QUEUE_COMMAND ||
        (view.settings.YOUTUBE_REQUEST_COMMAND === "!songqueue"
          ? "^songqueue"
          : "!songqueue"),
    };
    for (const example of panel.querySelectorAll(
      "[data-twitch-request-args]",
    )) {
      example.textContent =
        view.settings.TWITCH_REQUEST_COMMAND +
        example.dataset.twitchRequestArgs;
    }
    for (const example of panel.querySelectorAll("[data-queue-platform]")) {
      const command = commands[example.dataset.queuePlatform];
      example.textContent = command + (example.dataset.queueArgs || "");
    }
  }

  function feedback(message = "") {
    status.textContent = [
      message,
      view?.restartRequired ? "Your changes are saved. Click Restart App when ready to apply them." : "",
    ]
      .filter(Boolean)
      .join(" ");
  }

  function showError(error) {
    errorNotice.textContent = error.message;
    errorNotice.hidden = false;
  }

  async function operate(task) {
    if (busy) return;
    busy = true;
    errorNotice.hidden = true;
    render();
    try {
      await task();
    } catch (error) {
      showError(error);
    } finally {
      busy = false;
      render();
    }
  }

  function selectStep(index, message = "", moveFocus = false) {
    step = index;
    if (view) showView(view);
    errorNotice.hidden = true;
    feedback(message);
    render();
    if (moveFocus) steps[index].focus();
  }

  steps.forEach((button, index) =>
    button.addEventListener("click", () => selectStep(index)),
  );
  skip.addEventListener("click", () => selectStep(step + 1, "", true));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const field = fields[step];
    if (!view || !field || busy) return;
    const settings = {};
    const credentials = {};
    for (const input of field.querySelectorAll("input")) {
      const value = input.value.trim();
      if (input.hasAttribute("data-credential")) {
        if (value) credentials[input.name] = value;
      } else {
        settings[input.name] = value;
      }
    }
    operate(async () => {
      const next = await songs.saveSettings({ settings, credentials });
      showView(next);
      document.dispatchEvent(new CustomEvent("setup-saved", { detail: next }));
      const savedProvider = steps[step].textContent;
      selectStep(step + 1, `${savedProvider.trim()} settings saved. You can check the connection on the Finish step.`);
    }).then(() => {
      if (fields[step] !== field && !panel.hidden) steps[step].focus();
    });
  });

  for (const button of panel.querySelectorAll("[data-help-link]")) {
    button.addEventListener("click", () => {
      errorNotice.hidden = true;
      songs.openHelpLink(button.dataset.helpLink).catch(showError);
    });
  }
  copy.addEventListener("click", () => {
    songs
      .copySpotifyRedirect()
      .then(() => feedback("Spotify redirect URI copied."), showError);
  });
  restart.addEventListener("click", () => operate(() => songs.restart()));
  for (const button of retryButtons) {
    button.addEventListener("click", () => {
      const service = button.dataset.reconnect;
      if (setupServiceSummary(view, playerState, service).action === "setup") {
        selectStep(
          steps.findIndex((step) => step.dataset.step === service),
          "",
          true,
        );
      } else {
        operate(() => songs.reconnectChat(service));
      }
    });
  }
  connect.addEventListener("click", async () => {
    if (connect.disabled) return;
    if (!view?.settings.SPOTIFY_CLIENT_ID) {
      selectStep(steps.findIndex((step) => step.dataset.step === "spotify"), "", true);
      return;
    }
    connecting = true;
    errorNotice.hidden = true;
    feedback(
      playerState?.spotifySessionSaved
        ? "Restoring saved Spotify sign-in..."
        : "Complete Spotify sign-in in your browser.",
    );
    render();
    try {
      await songs.connectSpotify();
      feedback("Spotify connected.");
    } catch (error) {
      feedback();
      showError(error);
    } finally {
      connecting = false;
      render();
    }
  });
  document.addEventListener("player-state", ({ detail: next }) => {
    stateRevision++;
    playerState = next;
    if (view) render();
  });
  document.addEventListener("open-help", () =>
    operate(async () => {
      const revision = stateRevision;
      const [next, state] = await Promise.all([
        songs.settings(),
        songs.state(),
      ]);
      if (revision === stateRevision) playerState = state;
      if (JSON.stringify(next) !== JSON.stringify(view)) showView(next);
      feedback();
    }),
  );
}
