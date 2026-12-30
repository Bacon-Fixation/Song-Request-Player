"use strict";

{
  const form = document.getElementById("settings-form");
  const controls = document.getElementById("settings-controls");
  const status = document.getElementById("settings-status");
  const errorNotice = document.getElementById("settings-error");
  const restart = document.getElementById("restart-app");
  const rewardPicker = document.getElementById("reward-picker");
  const rewardOptions = document.getElementById("available-twitch-rewards");
  const rewardFeedback = document.getElementById("reward-picker-status");
  const rewardIds = form.elements.namedItem("TWITCH_REWARD_IDS");
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  const categories = Array.from(
    form.querySelectorAll("[data-settings-category]"),
  );
  const credentialInputs = Array.from(
    form.querySelectorAll("[data-credential]"),
  );
  const playlistRows = document.getElementById("saved-fallback-playlists");
  const playlistTemplate = document.getElementById("fallback-playlist-row");
  const playlistOff = document.getElementById("fallback-playlist-off");
  const addPlaylistButton = document.getElementById("add-fallback-playlist");
  const twitchDetails = document.getElementById("twitch-connection-details");
  const discordDetails = document.getElementById("discord-connection-details");
  const joinVoice = document.getElementById("join-discord-voice");
  const leaveVoice = document.getElementById("leave-discord-voice");
  const voiceStatus = document.getElementById("discord-voice-status");
  const voiceError = document.getElementById("discord-voice-error");
  const discordMonitorSetup = document.getElementById("discord-monitor-setup");
  const hostMonitorMode = form.elements.namedItem("HOST_MONITOR_MODE");
  const obsHostMonitorFields = document.getElementById(
    "obs-host-monitor-fields",
  );
  let view;
  let busy = false;
  let revealingInvalid = false;
  const hotkeyRows = Array.from(form.querySelectorAll("[data-hotkey]"));
  const hotkeyDialog = document.getElementById("hotkey-capture-dialog");
  const captureTitle = document.getElementById("hotkey-capture-title");
  const capturePrompt = document.getElementById("hotkey-capture-prompt");
  let recording = null;

  function hotkeyInput(row) {
    return form.elements.namedItem(row.dataset.hotkey);
  }

  function showHotkeys() {
    if (!view) return;
    for (const row of hotkeyRows) {
      const name = row.dataset.hotkey;
      const value = hotkeyInput(row).value;
      row.querySelector("[data-hotkey-value]").textContent = value || "Not assigned";
      row.querySelector("[data-hotkey-clear]").disabled = !value;
      row.querySelector("[data-hotkey-status]").textContent =
        value !== view.settings[name]
          ? "Unsaved — select Save Settings to apply."
          : view.hotkeys?.[name] ?? "";
    }
  }

  async function startCapture(row, button) {
    if (!view || recording || busy) return;
    errorNotice.hidden = true;
    const session = { row, button, pressed: new Set(), ready: false, finishing: false };
    recording = session;
    captureTitle.textContent = "Change " + row.querySelector("strong").textContent + " Hotkey";
    capturePrompt.textContent = "Preparing to record...";
    hotkeyDialog.showModal();
    session.started = songs.beginHotkeyCapture();
    try {
      await session.started;
      if (recording !== session || session.finishing) return;
      session.ready = true;
      capturePrompt.textContent = "Press your desired key combination.";
    } catch (error) {
      if (recording === session && !session.finishing)
        await finishCapture(undefined, error);
    }
  }

  async function finishCapture(value, error) {
    const session = recording;
    if (!session || session.finishing) return;
    session.finishing = true;
    capturePrompt.textContent = "Restoring playback shortcuts...";
    try {
      await session.started;
    } catch (failure) {
      error ??= failure;
    }
    try {
      const statuses = await songs.endHotkeyCapture();
      if (view) view.hotkeys = statuses;
    } catch (failure) {
      error ??= failure;
    }
    if (!error && value !== undefined) hotkeyInput(session.row).value = value;
    recording = null;
    hotkeyDialog.close();
    session.button.focus();
    showHotkeys();
    if (error) {
      errorNotice.textContent = error.message;
      errorNotice.hidden = false;
    }
  }

  function interceptCapture(event) {
    if (!recording) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  }

  document.addEventListener("keydown", (event) => {
    if (!interceptCapture(event)) return;
    const session = recording;
    if (session.finishing) return;
    if (event.key === "Escape" && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
      void finishCapture();
      return;
    }
    if (!session.ready || event.repeat || event.isComposing) return;
    session.pressed.add(event.code || event.key);
    if (session.candidate) return;
    const value = capturedHotkey(event);
    if (value === null) return;
    if (!value) {
      capturePrompt.textContent = "Use Ctrl, Alt, Shift, or Windows with another key, or a function/media key. Try again.";
      return;
    }
    const duplicate = hotkeyRows.find((row) => row !== session.row && hotkeyInput(row).value === value);
    if (duplicate) {
      capturePrompt.textContent = value + " is already assigned to " + duplicate.querySelector("strong").textContent + ". Try another combination.";
      return;
    }
    session.candidate = value;
    capturePrompt.textContent = value + " — release the keys to finish.";
  }, true);

  document.addEventListener("keyup", (event) => {
    if (!interceptCapture(event)) return;
    const session = recording;
    session.pressed.delete(event.code || event.key);
    // Restore OS shortcuts only after the keys are released, so holding the
    // old binding cannot accidentally pause or skip during recording.
    if (session.candidate && !session.pressed.size &&
        !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey)
      void finishCapture(session.candidate);
  }, true);

  hotkeyDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    void finishCapture();
  });
  document.getElementById("hotkey-capture-cancel").addEventListener("click", () => void finishCapture());
  window.addEventListener("blur", () => void finishCapture());
  for (const row of hotkeyRows) {
    const button = row.querySelector("[data-hotkey-change]");
    button.addEventListener("click", () => void startCapture(row, button));
    row.querySelector("[data-hotkey-clear]").addEventListener("click", () => {
      hotkeyInput(row).value = "";
      showHotkeys();
    });
  }
  document.getElementById("hotkey-reset-defaults").addEventListener("click", () => {
    for (const row of hotkeyRows)
      hotkeyInput(row).value = view.hotkeyDefaults[row.dataset.hotkey];
    showHotkeys();
  });

  // Size cards by content rather than by the tallest card in each row.
  const cardSelector = ":scope > section, :scope > .settings-stack > section";
  const grids = Array.from(form.querySelectorAll(".settings-grid"));
  function layoutGrid(grid) {
    if (!grid.clientWidth) return;
    const cards = Array.from(grid.querySelectorAll(cardSelector));
    // Read all dimensions before updating placement to avoid repeated reflows.
    const spans = cards.map((card) =>
      Math.ceil((card.getBoundingClientRect().height + 10) / 4),
    );
    cards.forEach((card, index) => {
      const value = "span " + spans[index];
      if (card.style.gridRowEnd !== value) card.style.gridRowEnd = value;
    });
    grid.classList.add("compact-layout");
  }
  function layoutVisibleGrid() {
    for (const grid of grids) if (!grid.hidden) layoutGrid(grid);
  }
  // Observe changing credentials, reward lists, and responsive widths.
  if (typeof ResizeObserver === "function") {
    const layout = new ResizeObserver((entries) => {
      const changed = new Set(
        entries.map(({ target }) => target.closest(".settings-grid")),
      );
      for (const grid of changed) if (grid) layoutGrid(grid);
    });
    for (const grid of grids)
      for (const card of grid.querySelectorAll(cardSelector))
        layout.observe(card);
  }

  function showHostMonitorFields() {
    obsHostMonitorFields.hidden = hostMonitorMode.value !== "obs";
  }

  hostMonitorMode.addEventListener("change", showHostMonitorFields);

  document.addEventListener("player-state", ({ detail }) => {
    const { twitch, discord } = detail.chatIdentities ?? {};
    const twitchText = twitch?.displayName
      ? "Connected as " + twitch.displayName
      : "";
    const discordParts = [];
    if (discord?.displayName)
      discordParts.push("Connected as " + discord.displayName);
    if (discord?.guildName) discordParts.push("Server: " + discord.guildName);
    if (discord) {
      if (discord.channelName)
        discordParts.push("Channel: #" + discord.channelName);
      else if (!discord.channelRestricted)
        discordParts.push("All channels in this server");
      else discordParts.push("Configured channel name unavailable");
    }
    for (const [element, text] of [
      [twitchDetails, twitchText],
      [discordDetails, discordParts.join(" · ")],
    ]) {
      if (element.textContent !== text) element.textContent = text;
      element.hidden = !text;
    }
    const voice = detail.discordVoice;
    if (voice) {
      discordMonitorSetup.hidden = !voice.configured;
      joinVoice.disabled =
        !voice.configured || !voice.available || voice.active;
      leaveVoice.disabled = !voice.active;
      const message = !voice.configured
        ? "Save your Discord bot token, server ID and voice channel ID to enable voice controls."
        : voice.status === "Not joined" && !voice.available
          ? "Connect the Discord bot to join voice."
          : voice.status;
      if (voiceStatus.textContent !== message)
        voiceStatus.textContent = message;
    }
  });

  for (const [button, action] of [
    [joinVoice, () => songs.joinDiscordVoice()],
    [leaveVoice, () => songs.leaveDiscordVoice()],
  ]) {
    button.addEventListener("click", async () => {
      voiceError.hidden = true;
      try {
        await action();
      } catch (error) {
        voiceError.textContent = error.message;
        voiceError.hidden = false;
      }
    });
  }
  function addPlaylist({ name = "", url = "" }, active) {
    const row = playlistTemplate.content.firstElementChild.cloneNode(true);
    const nameInput = row.querySelector("[data-playlist-name]");
    const urlInput = row.querySelector("[data-playlist-url]");
    const activeInput = row.querySelector("[data-playlist-active]");
    nameInput.value = name;
    urlInput.value = url;
    row
      .querySelector("[data-playlist-remove]")
      .addEventListener("click", () => {
        if (activeInput.checked) playlistOff.checked = true;
        row.remove();
        addPlaylistButton.focus();
      });
    playlistRows.append(row);
    activeInput.checked = active;
    return urlInput;
  }

  addPlaylistButton.addEventListener("click", () => {
    addPlaylist({}, playlistRows.children.length === 0).focus();
  });

  function selectCategory(selected) {
    for (const button of categories) {
      const active = button === selected;
      button.setAttribute("aria-pressed", String(active));
      document.getElementById(button.getAttribute("aria-controls")).hidden =
        !active;
    }
    layoutVisibleGrid();
  }

  for (const button of categories) {
    button.addEventListener("click", () => selectCategory(button));
  }
  form.addEventListener(
    "invalid",
    (event) => {
      if (revealingInvalid) return;
      const category = categories.find((button) =>
        document
          .getElementById(button.getAttribute("aria-controls"))
          .contains(event.target),
      );
      if (!category) return;
      revealingInvalid = true;
      selectCategory(category);
      setTimeout(() => {
        revealingInvalid = false;
      }, 0);
    },
    true,
  );

  function showSettings(next, message = "") {
    view = next;
    discordMonitorSetup.hidden = !next.discordVoiceConfigured;
    rewardPicker.hidden = true;
    rewardFeedback.textContent = "";
    for (const [name, value] of Object.entries(next.settings)) {
      const input = form.elements.namedItem(name);
      if (input) input.value = value;
    }
    showHostMonitorFields();
    playlistRows.replaceChildren();
    playlistOff.checked = true;
    for (const playlist of next.settings.FALLBACK_PLAYLISTS) {
      addPlaylist(
        playlist,
        playlist.url === next.settings.FALLBACK_PLAYLIST_URL,
      );
    }
    for (const input of credentialInputs) {
      const clear = form.elements.namedItem("clear_" + input.name);
      const saved = next.savedCredentials[input.name];
      input.value = "";
      input.disabled = false;
      input.placeholder = saved ? "Saved. Enter to replace." : "";
      clear.checked = false;
      clear.parentElement.hidden = !saved;
    }
    showRestart(message);
    layoutVisibleGrid();
  }

  function showRestart(message = "") {
    showHotkeys();
    restart.hidden = !view.restartRequired;
    status.textContent = [
      message,
      view.restartRequired ? "Restart to apply changes." : "",
    ]
      .filter(Boolean)
      .join(" ");
  }

  document.addEventListener("setup-saved", ({ detail: next }) => {
    if (!view) return;
    for (const [name, value] of Object.entries(next.settings)) {
      const input = form.elements.namedItem(name);
      if (input && input.value === String(view.settings[name]))
        input.value = value;
    }
    for (const input of credentialInputs) {
      const saved = next.savedCredentials[input.name];
      const clear = form.elements.namedItem("clear_" + input.name);
      input.placeholder = saved ? "Saved. Enter to replace." : "";
      clear.parentElement.hidden = !saved;
    }
    view = next;
    discordMonitorSetup.hidden = !next.discordVoiceConfigured;
    showRestart("Setup settings saved.");
  });

  async function operate(task) {
    if (busy) return;
    busy = true;
    controls.disabled = true;
    errorNotice.hidden = true;
    try {
      await task();
    } catch (error) {
      errorNotice.textContent = error.message;
      errorNotice.hidden = false;
    } finally {
      busy = false;
      controls.disabled = !view;
    }
  }

  function selectTab(selected) {
    for (const tab of tabs) {
      const active = tab === selected;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      document.getElementById(tab.getAttribute("aria-controls")).hidden =
        !active;
    }
    if (selected.id === "settings-tab" && !view)
      operate(async () => showSettings(await songs.settings()));
    if (selected.id === "help-tab")
      document.dispatchEvent(new Event("open-help"));
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => selectTab(tab));
    tab.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
        return;
      event.preventDefault();
      const offset = event.key === "ArrowLeft" ? -1 : 1;
      const selected =
        event.key === "Home"
          ? tabs[0]
          : event.key === "End"
            ? tabs.at(-1)
            : tabs[(tabs.indexOf(tab) + offset + tabs.length) % tabs.length];
      selectTab(selected);
      selected.focus();
    });
  }

  for (const input of credentialInputs) {
    const clear = form.elements.namedItem("clear_" + input.name);
    clear.addEventListener("change", () => {
      input.disabled = clear.checked;
    });
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!view) return;
    const settings = {};
    for (const name of Object.keys(view.settings)) {
      const input = form.elements.namedItem(name);
      if (input) settings[name] = input.value;
    }
    settings.FALLBACK_PLAYLIST_URL = "";
    settings.FALLBACK_PLAYLISTS = Array.from(playlistRows.children, (row) => {
      const name = row.querySelector("[data-playlist-name]").value;
      const url = row.querySelector("[data-playlist-url]").value;
      if (row.querySelector("[data-playlist-active]").checked) {
        settings.FALLBACK_PLAYLIST_URL = url;
      }
      return { name, url };
    });
    const credentials = {};
    for (const input of credentialInputs) {
      if (form.elements.namedItem("clear_" + input.name).checked)
        credentials[input.name] = "";
      else if (input.value.trim()) credentials[input.name] = input.value;
    }
    operate(async () =>
      showSettings(
        await songs.saveSettings({ settings, credentials }),
        "Settings saved.",
      ),
    );
  });

  document
    .getElementById("retry-twitch-rewards")
    .addEventListener("click", () =>
      operate(() => songs.reconnectChat("twitchRewards")),
    );

  document.getElementById("load-twitch-rewards").addEventListener("click", () =>
    operate(async () => {
      rewardPicker.hidden = true;
      rewardFeedback.textContent =
        "Loading rewards from the saved Twitch connection.";
      try {
        const rewards = await songs.listTwitchRewards();
        rewardOptions.replaceChildren(
          ...rewards.map(({ id, title }) => {
            const option = document.createElement("option");
            option.value = id;
            option.textContent = title;
            return option;
          }),
        );
        rewardPicker.hidden = rewards.length === 0;
        rewardFeedback.textContent = rewards.length
          ? "Choose a text-input reward to add."
          : "No enabled text-input rewards found.";
      } catch (error) {
        rewardFeedback.textContent = error.message;
      }
    }),
  );

  document.getElementById("add-twitch-reward").addEventListener("click", () => {
    const selected = rewardOptions.value;
    if (!selected) return;
    const ids = new Set(
      rewardIds.value
        .toLowerCase()
        .split(/[\s,]+/)
        .filter(Boolean),
    );
    ids.add(selected.toLowerCase());
    rewardIds.value = [...ids].join("\n");
    rewardFeedback.textContent = "Reward selected. Save Settings to apply.";
  });

  document.getElementById("settings-import").addEventListener("click", () =>
    operate(async () => {
      const next = await songs.importSettings();
      if (next) showSettings(next, "Settings imported.");
    }),
  );
  document.getElementById("settings-export").addEventListener("click", () =>
    operate(async () => {
      const include = document.getElementById("export-credentials");
      if (await songs.exportSettings(include.checked)) {
        status.textContent = view.restartRequired
          ? "Saved settings exported. Restart to apply changes."
          : "Saved settings exported.";
        include.checked = false;
      }
    }),
  );
  restart.addEventListener("click", () => operate(() => songs.restart()));
}
