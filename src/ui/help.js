"use strict";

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
    connect.disabled =
      !view?.spotifyReady ||
      !!playerState?.spotifyConnected ||
      connecting ||
      busy;
    spotifyStatus.textContent =
      playerState?.spotifyConnected && view?.spotifyReady
        ? "Connected"
        : view?.spotifyReady
          ? playerState?.spotifySessionSaved
            ? "Disconnected (sign-in saved)"
            : "Ready to connect"
          : view?.settings.SPOTIFY_CLIENT_ID
            ? "Restart to apply Client ID"
            : "Client ID needed";
    discordStatus.textContent =
      playerState?.statuses.discord || "Checking connection";
    twitchStatus.textContent =
      playerState?.statuses.twitch || "Checking connection";
    youtubeStatus.textContent =
      playerState?.statuses.youtube || "Checking connection";
    for (const button of retryButtons) {
      const service = button.dataset.reconnect;
      const connection = playerState?.statuses[service];
      button.hidden =
        !connection ||
        connection === "Disabled" ||
        /^(Connected|Connecting|Reconnecting|Checking Twitch token|Signing in|Joining)/.test(
          connection,
        );
      button.disabled = busy;
      const name = {
        twitch: "Twitch",
        discord: "Discord",
        youtube: "YouTube Chat",
      }[service];
      button.textContent = connection?.endsWith("token needed")
        ? `Set Up ${name}`
        : playerState?.serviceConnections?.[service]?.enabled === false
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
        input.placeholder = saved ? "Saved. Enter to replace." : "";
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
      view?.restartRequired ? "Restart App to apply saved changes." : "",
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
      selectStep(step + 1, `${savedProvider} settings saved.`);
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
      if (playerState?.statuses[service]?.endsWith("token needed")) {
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
