"use strict";

// Convert a keyboard event into the same accelerator format used by the
// main process. null means a modifier by itself, "" means unsupported.
function capturedHotkey(event) {
  const { key, code, ctrlKey, altKey, shiftKey, metaKey } = event;
  if (["Control", "Alt", "Shift", "Meta", "AltGraph"].includes(key)) return null;
  const special = {
    " ": "Space", Spacebar: "Space",
    ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
    Enter: "Return", Escape: "Escape",
    Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
    Insert: "Insert", Delete: "Delete", Backspace: "Backspace", Tab: "Tab",
    MediaPlayPause: "MediaPlayPause", MediaTrackNext: "MediaNextTrack",
    MediaTrackPrevious: "MediaPreviousTrack", MediaNextTrack: "MediaNextTrack",
    MediaPreviousTrack: "MediaPreviousTrack", "+": "Plus",
  };
  const keypad = {
    NumpadAdd: "numadd", NumpadSubtract: "numsub", NumpadDecimal: "numdec",
    NumpadMultiply: "nummult", NumpadDivide: "numdiv",
  };
  let base = Object.hasOwn(keypad, code) ? keypad[code]
    : /^Numpad[0-9]$/.test(code) ? "num" + code.slice(-1)
    : Object.hasOwn(special, key) ? special[key]
    : /^[a-z0-9]$/i.test(key) || /^F(?:[1-9]|1[0-9]|2[0-4])$/.test(key)
      ? key.toUpperCase()
      : /^Digit[0-9]$/.test(code) ? code.slice(-1)
      : /^Key[A-Z]$/.test(code) && (ctrlKey || altKey || metaKey) ? code.slice(-1)
      : "";
  if (!base) return "";
  const modifiers = [
    ctrlKey && "Ctrl", altKey && "Alt", shiftKey && "Shift", metaKey && "Super",
  ].filter(Boolean);
  if (!modifiers.length && !/^F\d+$|^Media/.test(base)) return "";
  return [...modifiers, base].join("+");
}

if (typeof module !== "undefined") module.exports = { capturedHotkey };
