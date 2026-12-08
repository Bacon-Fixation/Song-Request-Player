function createCooldowns() {
  const expirations = new Map();
  let cleanup;

  return {
    has(key, now = Date.now()) {
      const expires = expirations.get(key);
      if (expires > now) return true;
      expirations.delete(key);
      return false;
    },
    set(key, duration, now = Date.now()) {
      expirations.set(key, now + duration);
      if (cleanup) return;
      cleanup = setInterval(() => {
        const now = Date.now();
        for (const [key, expires] of expirations) {
          if (expires <= now) expirations.delete(key);
        }
        if (!expirations.size) {
          clearInterval(cleanup);
          cleanup = undefined;
        }
      }, 30_000);
      cleanup.unref();
    },
  };
}

module.exports = { createCooldowns };
