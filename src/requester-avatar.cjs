const { discardBody } = require("./http-response.cjs");

const avatarHosts = {
  twitch: ["static-cdn.jtvnw.net"],
  discord: ["cdn.discordapp.com", "media.discordapp.net"],
  youtube: ["yt3.ggpht.com", "yt3.googleusercontent.com"],
};
const cspAvatarHosts = Object.values(avatarHosts)
  .flat()
  .map((host) => `https://${host}`)
  .join(" ");

function safeAvatar(source, value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  const url = URL.parse(value);
  if (
    url?.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !Object.hasOwn(avatarHosts, source) ||
    !avatarHosts[source].includes(url.hostname)
  )
    return null;
  return url.href;
}

function createRequesterAvatarLookup(
  readToken,
  fetcher = fetch,
  now = Date.now,
) {
  let activeToken;
  let client;
  const cache = new Map();

  async function json(url, headers) {
    const response = await fetcher(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      await discardBody(response);
      return null;
    }
    return response.json();
  }

  function clientIdFor(token) {
    if (client && client.expires > now()) return client.result;
    const session = { expires: now() + 60_000 };
    session.result = json("https://id.twitch.tv/oauth2/validate", {
      Authorization: `OAuth ${token}`,
    })
      .then((data) => {
        const id = data?.client_id;
        if (typeof id !== "string" || !/^[a-z0-9]{1,64}$/i.test(id))
          return null;
        session.expires = now() + 600_000;
        return id;
      })
      .catch(() => null);
    client = session;
    return session.result;
  }

  return function avatarFor(requester, waitForResult = false) {
    if (requester.source !== "twitch")
      return safeAvatar(requester.source, requester.avatar);
    const token = readToken()
      ?.trim()
      .replace(/^oauth:/i, "");
    if (activeToken !== token) {
      activeToken = token;
      client = undefined;
      cache.clear();
    }
    if (!/^[a-z0-9]+$/i.test(token || "") || !/^\d{1,32}$/.test(requester.id))
      return null;
    const cached = cache.get(requester.id);
    if (cached?.pending || cached?.expires > now())
      return waitForResult && cached.pending ? cached.result : cached.avatar;
    cache.delete(requester.id);
    if (cache.size >= 100) cache.delete(cache.keys().next().value);
    const pending = { pending: true, avatar: null, expires: 0 };
    cache.set(requester.id, pending);
    pending.result = clientIdFor(token)
      .then(async (clientId) => {
        if (!clientId || token !== activeToken) return null;
        const url = new URL("https://api.twitch.tv/helix/users");
        url.searchParams.set("id", requester.id);
        const data = await json(url, {
          Authorization: `Bearer ${token}`,
          "Client-Id": clientId,
        });
        return safeAvatar(
          "twitch",
          data?.data?.find((user) => user.id === requester.id)
            ?.profile_image_url,
        );
      })
      .catch(() => null)
      .then((avatar) => {
        Object.assign(pending, {
          avatar,
          pending: false,
          expires: now() + (avatar ? 600_000 : 60_000),
        });
        return token === activeToken ? avatar : null;
      });
    return waitForResult ? pending.result : null;
  };
}

module.exports = { safeAvatar, cspAvatarHosts, createRequesterAvatarLookup };
