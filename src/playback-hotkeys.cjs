const hotkeyDefaults = {
  HOTKEY_PLAY_PAUSE: "Ctrl+Alt+P",
  HOTKEY_NEXT: "Ctrl+Alt+Right",
  HOTKEY_PREVIOUS: "Ctrl+Alt+Left",
};

const actions = {
  HOTKEY_PLAY_PAUSE: "playPause",
  HOTKEY_NEXT: "next",
  HOTKEY_PREVIOUS: "previous",
};
const labels = {
  HOTKEY_PLAY_PAUSE: "Play/Pause",
  HOTKEY_NEXT: "Next Track",
  HOTKEY_PREVIOUS: "Previous Track",
};
const modifierNames = new Map([
  ["ctrl", "Ctrl"], ["control", "Ctrl"],
  ["alt", "Alt"], ["shift", "Shift"],
  ["super", "Super"], ["meta", "Super"], ["win", "Super"],
]);
const modifierOrder = ["Ctrl", "Alt", "Shift", "Super"];
const specialKeys = [
  "Space", "Up", "Down", "Left", "Right", "Home", "End",
  "PageUp", "PageDown", "Insert", "Delete", "Backspace",
  "Return", "Escape", "Tab", "MediaPlayPause", "MediaNextTrack",
  "MediaPreviousTrack", "Plus", "numadd", "numsub", "numdec",
  "nummult", "numdiv",
];
const keyNames = new Map(specialKeys.map((key) => [key.toLowerCase(), key]));
for (const [alias, key] of [
  ["enter", "Return"], ["esc", "Escape"], ["arrowleft", "Left"],
  ["arrowright", "Right"], ["arrowup", "Up"], ["arrowdown", "Down"],
]) keyNames.set(alias, key);

function normalizeHotkey(raw) {
  const invalid = () => new Error(
    "Choose a shortcut like Ctrl+Alt+P, F9, or MediaPlayPause. Use Ctrl, Alt, Shift, or Super plus a key, or use a function/media key by itself.",
  );
  if (typeof raw !== "string" || raw.length > 80) throw invalid();
  if (!raw.trim()) return "";
  const parts = raw.trim().split("+").map((value) => value.trim().toLowerCase());
  const last = parts.pop();
  const key = keyNames.get(last) ??
    (/^(?:[a-z0-9]|f(?:[1-9]|1[0-9]|2[0-4]))$/.test(last)
      ? last.toUpperCase()
      : /^num[0-9]$/.test(last) ? last : null);
  const modifiers = parts.map((part) => modifierNames.get(part));
  if (!key || modifiers.some((value) => !value) ||
      new Set(modifiers).size !== modifiers.length ||
      (!modifiers.length && !/^F\d+$|^Media/.test(key))) throw invalid();
  return [...modifierOrder.filter((value) => modifiers.includes(value)), key].join("+");
}

function validateHotkeys(settings) {
  const used = new Map();
  for (const name of Object.keys(actions)) {
    const value = settings[name];
    if (!value) continue;
    if (used.has(value))
      throw new Error(`${labels[name]} and ${used.get(value)} need different shortcuts.`);
    used.set(value, labels[name]);
  }
}

// The OS owns global registration. Keep a status per action even when
// another application reserves a requested combination.
function createHotkeys(registrar, dispatch) {
  const registered = new Map();
  let status = {};
  let currentSettings = {};
  let suspended = false;
  function clear() {
    for (const accelerator of registered.values()) registrar.unregister(accelerator);
    registered.clear();
  }
  function apply(settings) {
    currentSettings = { ...settings };
    clear();
    if (suspended) return;
    status = {};
    for (const [name, action] of Object.entries(actions)) {
      const accelerator = settings[name];
      if (!accelerator) {
        status[name] = "Not assigned";
        continue;
      }
      try {
        if (registrar.register(accelerator, () => {
          if (!suspended && registered.get(name) === accelerator) dispatch(action);
        })) {
          registered.set(name, accelerator);
          status[name] = "Active";
          continue;
        }
      } catch {
        // Some platforms reject unsupported accelerators.
      }
      status[name] = "Unavailable — choose another shortcut and save again.";
    }
  }
  function suspend() {
    if (suspended) return;
    suspended = true;
    clear();
  }
  function resume() {
    if (!suspended) return;
    suspended = false;
    apply(currentSettings);
  }
  return { apply, clear, suspend, resume, view: () => ({ ...status }) };
}

module.exports = { hotkeyDefaults, normalizeHotkey, validateHotkeys, createHotkeys };
