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
  let view;
  let busy = false;
  let revealingInvalid = false;

  function selectCategory(selected) {
    for (const button of categories) {
      const active = button === selected;
      button.setAttribute("aria-pressed", String(active));
      document.getElementById(button.getAttribute("aria-controls")).hidden =
        !active;
    }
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
    rewardPicker.hidden = true;
    rewardFeedback.textContent = "";
    for (const [name, value] of Object.entries(next.settings))
      form.elements.namedItem(name).value = value;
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
  }

  function showRestart(message = "") {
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
      if (input.value === String(view.settings[name])) input.value = value;
    }
    for (const input of credentialInputs) {
      const saved = next.savedCredentials[input.name];
      const clear = form.elements.namedItem("clear_" + input.name);
      input.placeholder = saved ? "Saved. Enter to replace." : "";
      clear.parentElement.hidden = !saved;
    }
    view = next;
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
    const settings = Object.fromEntries(
      Object.keys(view.settings).map((name) => [
        name,
        form.elements.namedItem(name).value,
      ]),
    );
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
