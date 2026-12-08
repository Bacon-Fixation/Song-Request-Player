const { readFile, rm } = require("node:fs/promises");
const { writeJson } = require("./settings.cjs");

function spotifySessionStore(file, safeStorage, clientId) {
  let pending = Promise.resolve();

  function enqueue(action) {
    const result = pending.then(action);
    pending = result.catch(() => {});
    return result;
  }

  return {
    async load() {
      if (!clientId) return;
      try {
        const { encrypted } = JSON.parse(await readFile(file, "utf8"));
        if (
          typeof encrypted !== "string" ||
          !encrypted ||
          encrypted.length > 65536
        )
          return;
        const { result } = await safeStorage.decryptStringAsync(
          Buffer.from(encrypted, "base64"),
        );
        const saved = JSON.parse(result);
        if (
          saved.clientId === clientId &&
          typeof saved.refreshToken === "string" &&
          saved.refreshToken
        ) {
          return saved.refreshToken;
        }
      } catch (error) {
        if (error.code !== "ENOENT")
          console.warn("Could not restore the saved Spotify session.");
      }
    },
    save(refreshToken) {
      return enqueue(async () => {
        try {
          if (!(await safeStorage.isAsyncEncryptionAvailable()))
            throw new Error("Encryption unavailable");
          const encrypted = await safeStorage.encryptStringAsync(
            JSON.stringify({ clientId, refreshToken }),
          );
          await writeJson(file, { encrypted: encrypted.toString("base64") });
        } catch {
          throw new Error(
            "Could not save the Spotify sign-in securely on this computer.",
          );
        }
      });
    },
    clear() {
      return enqueue(() =>
        rm(file, { force: true }).catch(() => {
          throw new Error(
            "Could not remove the saved Spotify sign-in. Try Disconnect again.",
          );
        }),
      );
    },
  };
}

module.exports = { spotifySessionStore };
