const $ = (id) => document.getElementById(id);
const decks = [$("audio"), $("audio-next")];
let audio = decks[0];
const normalizers = new WeakMap();
let audioContext;
let streamOutput;
let outgoingAudio;
const labels = {
  youtube: "YouTube",
  soundcloud: "SoundCloud",
  spotify: "Spotify",
  audius: "Audius",
  "apple-music": "Apple Music",
  local: "Audio file",
};
let state;
let playerUrl;
let frame;
let active;
let armed = false;
let busy = false;
let queueFileBusy = false;
let phase = "Ready";
let watchdog;
let searchAttempt = 0;
let spotifyBusy = false;
let spotifyError = "";
const serviceBusy = new Set();
const serviceErrors = new Map();
const chatServiceNames = {
  twitch: "Twitch",
  discord: "Discord",
  youtube: "YouTube Chat",
};
let spotifyPlaylist;
let audioNormalizer;
let telemetryTimer;
let telemetryPending = false;

function notice(message = "") {
  $("notice").textContent = message;
  $("notice").hidden = !message;
}

async function action(task) {
  try {
    notice();
    return await task();
  } catch (error) {
    notice(error.message);
  }
}

function uiButton(text, callback, label = text) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = text;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", callback);
  return button;
}

const requesterAvatars =
  typeof IntersectionObserver === "function"
    ? new IntersectionObserver((entries) => {
        for (const { target, isIntersecting } of entries) {
          if (!isIntersecting) continue;
          requesterAvatars.unobserve(target);
          songs
            .requesterAvatar(target.dataset.entryId)
            .then((url) => {
              if (url && target.isConnected) target.src = url;
              else target.remove();
            })
            .catch(() => target.remove());
        }
      })
    : null;

function requesterBadge(id, requester) {
  const badge = document.createElement("span");
  badge.className = "requester-badge";
  if (requester.avatar || (requester.source === "twitch" && requesterAvatars)) {
    const image = document.createElement("img");
    image.alt = "";
    image.referrerPolicy = "no-referrer";
    image.hidden = true;
    image.addEventListener(
      "load",
      () => {
        image.hidden = false;
      },
      { once: true },
    );
    image.addEventListener("error", () => image.remove(), { once: true });
    badge.append(image);
    if (requester.avatar) image.src = requester.avatar;
    else {
      image.className = "requester-avatar-pending";
      image.hidden = false;
      image.dataset.entryId = id;
      requesterAvatars.observe(image);
      image.addEventListener(
        "load",
        () => image.classList.remove("requester-avatar-pending"),
        { once: true },
      );
    }
  }
  badge.append(requester.name);
  return badge;
}

const needsPlayableSource = (provider) =>
  provider === "spotify" || provider === "apple-music";
let requesterKey;

function render() {
  if (!state) return;
  $("setup-shortcut").hidden = !state.serviceConnections ||
    Object.values(state.serviceConnections).some((service) => service.configured);
  renderHostMonitor();
  const { current, pending, statuses } = state;
  const provider = current?.track.provider;
  const embeddingBlocked = phase === "Embedding Blocked";
  const needsSource = needsPlayableSource(provider) || embeddingBlocked;
  for (const [name, text] of Object.entries(statuses))
    $(name).textContent = text;
  renderServiceControls();
  $("title").textContent = current?.track.title ?? "Queue is empty";
  const nextRequester = current
    ? JSON.stringify([
        current.id,
        current.requester,
        provider,
        current.original?.provider,
      ])
    : "";
  if (requesterAvatars && requesterKey !== nextRequester) {
    for (const image of $("requester").querySelectorAll(
      ".requester-avatar-pending",
    ))
      requesterAvatars.unobserve(image);
  }
  $("fallback-status").textContent =
    state.fallbackPlaylist?.status ||
    (state.fallbackPlaylist?.loading ? "Loading fallback playlist..." : "");
  if (!current)
    $("requester").textContent = armed ? "Waiting for requests" : "";
  else if (current.fallback) $("requester").textContent = "Fallback playlist";
  else if (requesterKey !== nextRequester) {
    $("requester").replaceChildren(
      `${labels[provider]} · Requested by `,
      requesterBadge(current.id, current.requester),
      ` via ${current.requester.source}${current.original ? ` · Originally requested on ${labels[current.original.provider]}` : ""}`,
    );
  }
  requesterKey = nextRequester;
  $("phase").textContent = phase;
  $("match").hidden = !needsSource;
  $("spotify").hidden = provider !== "spotify";
  $("suggestions").hidden = !needsSource;
  $("match-message").textContent = embeddingBlocked
    ? "YouTube reports that this video cannot be embedded here. Choose an alternative, enter another track link, or skip this request."
    : provider === "apple-music"
      ? "The player looks for a YouTube version when playback starts."
      : "Open this track in Spotify, create a Spotify playlist from the queue, or search YouTube for a version to play here.";
  $("embed").hidden = !frame;
  for (const deck of decks) deck.hidden = deck !== audio || !active?.audioUrl;
  $("empty").hidden = needsSource || !!frame || Boolean(active?.audioUrl);
  $("empty").textContent =
    active?.preparing && phase === "Loading"
      ? "Preparing YouTube audio with yt-dlp…"
      : current
        ? "Playback is ready to start."
        : "Add a track link or an audio file to get started.";
  $("skip").disabled = !current || busy;
  $("previous").disabled = !state.previousAvailable || busy;
  $("play").disabled =
    busy ||
    ["Loading", "Finding a Version"].includes(phase) ||
    (needsSource && provider !== "apple-music") ||
    (!current &&
      !pending.length &&
      (!state.fallbackPlaylist?.status || state.fallbackPlaylist.loading));
  $("play").textContent =
    phase === "Playing"
      ? "Pause"
      : phase === "Paused"
        ? "Resume"
        : phase === "Playback Failed"
          ? "Retry Playback"
          : "Start Playback";
  const hasSpotify = [current, ...pending].some(
    (entry) =>
      !entry?.fallback &&
      (entry?.track.provider === "spotify" ||
        entry?.original?.provider === "spotify"),
  );
  const spotifyConfigured = state.serviceConnections?.spotify?.configured;
  const spotifyStatus = state.spotifyConnected
    ? "Connected"
    : state.spotifySessionSaved
      ? "Disconnected (sign-in saved)"
      : "Disconnected";
  $("spotify-status").textContent = spotifyStatus;
  $("spotify-service-status").textContent = spotifyBusy
    ? "Working..."
    : spotifyError ||
      (spotifyConfigured === false ? "Save Client ID first" : spotifyStatus);
  $("spotify-connect").disabled = spotifyBusy || spotifyConfigured === false;
  $("spotify-connect").textContent = state.spotifyConnected
    ? "Disconnect Spotify"
    : "Connect Spotify";
  $("spotify-forget").hidden = !state.spotifySessionSaved;
  $("spotify-forget").disabled = spotifyBusy || !state.spotifySessionSaved;
  $("spotify-export").disabled =
    spotifyBusy || !state.spotifyConnected || !hasSpotify;
  for (const id of ["normalize-volume", "settings-normalize-volume"]) {
    $(id).disabled = false;
    $(id).checked = state.normalizeVolume !== false;
  }
  $("chat-requests-open").disabled = false;
  const serviceSelect = $("request-service");
  if (state.enabledRequestServices && serviceSelect.options) {
    const enabled = state.enabledRequestServices;
    for (const option of serviceSelect.options) {
      const available =
        option.value === "auto" || enabled.includes(option.value);
      option.hidden = option.disabled = !available;
      if (!available && serviceSelect.value === option.value)
        serviceSelect.value = "auto";
    }
    serviceSelect.disabled =
      $("link").disabled =
      $("add-request").disabled =
        !enabled.length;
    const linksOnly =
      serviceSelect.value === "auto" && !enabled.includes("youtube");
    $("link").placeholder = !enabled.length
      ? "All request services are disabled"
      : serviceSelect.value === "soundcloud"
        ? "Full SoundCloud track URL"
        : linksOnly
          ? "Track URL, or select a service for title search"
          : "Title and artist, or a track URL";
  }
  $("chat-requests-open").checked = state.requestsOpen !== false;
  $("save-queue").disabled =
    queueFileBusy || ((!current || current.fallback) && !pending.length);
  $("load-queue").disabled = queueFileBusy;
  $("queue-recovery").hidden = !state.queueRecoveryFile;
  $("queue-recovery").textContent = state.queueRecoveryFile
    ? `The damaged queue was preserved as ${state.queueRecoveryFile} in the app's data folder. Use Load Queue to restore a backup.`
    : "";
  $("copy-obs-overlay").disabled = !state.overlayAvailable;
  $("copy-obs-queue").disabled = !state.overlayAvailable;
  $("obs-overlay-error").textContent = state.overlayError || "";
}

function supportsStreamAudio(entry) {
  return (
    entry?.track.provider === "local" ||
    (entry?.track.provider === "youtube" && state.youtubePlayback === "yt-dlp")
  );
}

function renderServiceControls() {
  for (const [service, label] of Object.entries(chatServiceNames)) {
    const connection = state.serviceConnections?.[service];
    const toggle = $(service + "-connection-toggle");
    const retry = $(service + "-connection-retry");
    const busy = serviceBusy.has(service);
    const configured = Boolean(connection?.configured);
    const enabled = Boolean(connection?.enabled);
    const status = state.statuses[service];
    toggle.disabled = busy || !configured;
    toggle.textContent =
      (enabled && configured ? "Disconnect " : "Connect ") + label;
    retry.hidden =
      !configured ||
      !enabled ||
      /^(Connected|Listening|Connecting|Reconnecting|Checking|Signing in|Joining)/.test(
        status || "",
      );
    retry.disabled = busy;
    $(service + "-service-status").textContent = busy
      ? "Working..."
      : serviceErrors.get(service) ||
        (!configured ? "Save connection settings first" : status);
  }
  $("retry-twitch-rewards").disabled =
    state.serviceConnections?.twitch?.enabled === false;
}

function renderHostMonitor() {
  const button = $("mute-host");
  const copyAudio = $("copy-obs-audio");
  const status = $("obs-audio-status");
  const useCable = Boolean(state.useVirtualCable);
  button.hidden = useCable;
  copyAudio.hidden = useCable;
  $("open-audio-mixer").hidden = !useCable || !state.windowsVolumeMixer;
  const { listening, muted, failed } = streamOutput?.state() ?? {};
  const supported = !state.current || supportsStreamAudio(state.current);
  const monitor = state.discordMonitoring;
  const discordConfigured = state.discordVoice?.configured === true;
  $("discord-trim-control").hidden = !discordConfigured;
  $("discord-monitor-controls").hidden = !discordConfigured;
  $("discord-volume").disabled = !discordConfigured;
  $("discord-monitor").disabled = !discordConfigured;
  const discordMuted = Boolean(
    discordConfigured && monitor?.active && supported && !useCable,
  );
  streamOutput?.muteDiscord?.(discordMuted);
  // With no Web Audio graph, native media can be muted directly (Discord uses a separate encode).
  for (const deck of decks)
    if (!normalizers.get(deck)) deck.muted = discordMuted;
  const monitorStatus = $("discord-monitor-status");
  let monitorMessage = "Normal monitoring";
  if (state.discordMonitor === "auto" && !monitor?.userConfigured)
    monitorMessage =
      "Save My Discord User ID in Connections to enable automatic switching.";
  else if (monitor?.active) {
    monitorMessage = useCable
      ? "Discord monitoring selected; the cable feed stays on."
      : "Listening through Discord; player speakers off.";
    if (monitor.obs?.error) monitorMessage += " " + monitor.obs.error;
    else if (monitor.obs?.busy)
      monitorMessage += " Updating OBS music monitoring...";
    else if (monitor.obs?.status) monitorMessage += " " + monitor.obs.status;
    else if (!monitor.obs?.configured)
      monitorMessage += useCable
        ? " Configure the OBS music source in Connections to stop its duplicate monitoring."
        : " If OBS also monitors music, configure its source in Connections.";
  } else if (state.discordMonitor !== "normal" && state.discordMonitor) {
    monitorMessage = monitor?.requested
      ? "Waiting for Discord audio; normal monitoring remains active."
      : "Normal monitoring until you join the bot's channel.";
    if (monitor?.obs?.error) monitorMessage += " " + monitor.obs.error;
  }
  if (state.discordMonitor === "normal" && monitor?.obs?.error)
    monitorMessage += " " + monitor.obs.error;
  if (monitorStatus.textContent !== monitorMessage)
    monitorStatus.textContent = monitorMessage;
  button.disabled =
    useCable ||
    (!muted &&
      (!listening || !supported || Boolean(state.current && !audioNormalizer)));
  button.setAttribute("aria-pressed", String(Boolean(muted)));
  button.textContent = muted ? "Unmute Player" : "Mute Player";
  copyAudio.disabled = !state.obsAudioPublisher;
  status.hidden = !state.obsAudioPublisher && !useCable;
  let message;
  if (useCable)
    message =
      "Send the player’s Windows output to the virtual cable and listen through your monitored OBS source.";
  else if (!supported)
    message =
      "Use the Windows virtual audio cable route in Playback settings to listen to this source through OBS.";
  else if (muted)
    message = listening
      ? "Player speakers muted. OBS audio feed connected."
      : "Player speakers muted. Waiting for OBS audio feed.";
  else if (failed)
    message = "OBS stream audio could not start. Player audio is still on.";
  else if (listening)
    message = "OBS audio feed connected. Mute Player to listen through OBS.";
  else
    message =
      "Add the OBS Stream Audio Browser Source and play a supported track to enable Mute Player.";
  if (status.textContent !== message) status.textContent = message;
}

function renderQueue() {
  const { pending } = state;
  $("count").textContent = `${pending.length} waiting`;
  $("empty-queue").hidden = !!pending.length;
  if (requesterAvatars) {
    for (const image of $("queue").querySelectorAll(
      ".requester-avatar-pending",
    ))
      requesterAvatars.unobserve(image);
  }
  $("queue").replaceChildren(
    ...pending.map(({ id, track, requester }, index) => {
      const row = document.createElement("li");
      const details = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = `#${index + 1} · ${track.title}`;
      const source = document.createElement("small");
      source.append(
        `${labels[track.provider]} · `,
        requesterBadge(id, requester),
        ` · ${requester.source}${track.embeddingBlocked ? " · Needs an alternative" : ""}`,
      );
      details.append(name, source);
      const controls = document.createElement("div");
      controls.className = "row-controls";
      const move = uiButton(
        "Move Up",
        () => action(() => songs.moveUp(id)),
        `Move up ${track.title}`,
      );
      move.disabled = index === 0;
      controls.append(
        move,
        uiButton(
          "Remove",
          () => action(() => songs.remove(id)),
          `Remove ${track.title}`,
        ),
      );
      row.append(details, controls);
      return row;
    }),
  );
}

function setPhase(value) {
  phase = value;
  render();
}

function resetDeck(deck) {
  const normalizer = normalizers.get(deck);
  normalizer?.stop();
  normalizer?.fade(1);
  if (deck.hasAttribute("src")) {
    deck.pause();
    deck.removeAttribute("src");
    deck.load();
  }
}

function releaseOutgoing() {
  if (!outgoingAudio) return;
  const { deck, timer } = outgoingAudio;
  outgoingAudio = undefined;
  clearTimeout(timer);
  resetDeck(deck);
  audioNormalizer?.fade(1);
}

function canBlend(next) {
  return (
    state.audioCrossfade > 0 &&
    audioNormalizer &&
    active?.audioUrl &&
    phase === "Playing" &&
    !audio.paused &&
    !audio.ended &&
    (next?.track.provider === "local" ||
      (next?.track.provider === "youtube" &&
        state.youtubePlayback === "yt-dlp"))
  );
}

function releasePlayer(blend = false) {
  clearTimeout(watchdog);
  clearOverlay();
  releaseOutgoing();
  active = null;
  frame?.remove();
  frame = null;
  if (blend) {
    const deck = audio;
    const normalizer = audioNormalizer;
    outgoingAudio = {
      deck,
      normalizer,
      timer: setTimeout(releaseOutgoing, 8000),
    };
    audio = decks.find((candidate) => candidate !== deck);
    audioNormalizer = normalizers.get(audio);
  } else {
    resetDeck(audio);
  }
}

function startAudioBlend() {
  if (!outgoingAudio || outgoingAudio.started) return;
  const { deck, normalizer } = outgoingAudio;
  const remaining =
    (deck.duration - deck.currentTime) / (deck.playbackRate || 1);
  const duration = Math.min(state.audioCrossfade, remaining);
  if (
    !audioNormalizer ||
    deck.ended ||
    !Number.isFinite(duration) ||
    duration <= 0
  ) {
    releaseOutgoing();
    return;
  }
  outgoingAudio.started = true;
  clearTimeout(outgoingAudio.timer);
  normalizer.fade(0, duration);
  audioNormalizer.fade(1, duration);
  outgoingAudio.timer = setTimeout(releaseOutgoing, duration * 1000);
}

function fail(message) {
  if (!active || phase === "Playback Failed") return;
  if (skipFailedTrack(message)) return;
  clearTimeout(watchdog);
  clearOverlay();
  releaseOutgoing();
  if (active.audioUrl) {
    active.audioUrl = undefined;
    resetDeck(audio);
  }
  notice(message);
  setPhase("Playback Failed");
}

async function findAlternatives(input = "", auto = false) {
  if (!state?.current) return;
  const { id } = state.current;
  const attempt = ++searchAttempt;
  const status = $("search-status");
  const list = $("alternative-results");
  status.textContent = "Searching YouTube…";
  list.replaceChildren();
  try {
    const { query, results, applied } = await songs.alternatives(
      id,
      input,
      auto,
    );
    if (attempt !== searchAttempt || applied) return;
    if (!$("alternative-title").value || !input)
      $("alternative-title").value = query.slice(0, 160);
    status.textContent = !query
      ? "Enter the song title and artist to search."
      : results.length
        ? ""
        : "No alternatives found. Try a different title or include the artist.";
    list.replaceChildren(
      ...results.map((track) => {
        const row = document.createElement("li");
        const details = document.createElement("div");
        const name = document.createElement("strong");
        name.textContent = track.title;
        const channel = document.createElement("small");
        channel.textContent = track.channel || "YouTube";
        details.append(name, channel);
        row.append(
          details,
          uiButton(
            "Use Version",
            () => action(() => songs.replace(id, track.url)),
            `Use ${track.title}`,
          ),
        );
        return row;
      }),
    );
  } catch (error) {
    if (attempt === searchAttempt) status.textContent = error.message;
  }
}

function embeddingBlocked() {
  if (skipFailedTrack("YouTube blocked embedding for this track.")) return;
  releasePlayer();
  setPhase("Embedding Blocked");
  findAlternatives();
}

function skipFailedTrack(message) {
  const entry = state.current;
  if (
    !armed ||
    !entry ||
    (!entry.fallback &&
      (entry.track.provider !== "youtube" ||
        entry.original?.provider !== "apple-music"))
  )
    return false;
  releasePlayer();
  setPhase("Loading");
  const completion = entry.fallback
    ? songs.advance(entry.id, null, entry.track.url, message)
    : songs.advance(entry.id, null, entry.track.url);
  completion
    .then((skipped) => {
      if (skipped && !entry.fallback)
        notice(
          `Skipped "${entry.original.title}" because its YouTube version could not play.`,
        );
    })
    .catch((error) => {
      if (
        state.current?.id === entry.id &&
        state.current.track.url === entry.track.url
      ) {
        notice(error.message);
        setPhase("Playback Failed");
      }
    });
  return true;
}

function send(type, values = {}) {
  frame?.contentWindow.postMessage({ type, ...values }, playerUrl.origin);
}

function setVolume(value) {
  $("volume-value").value = `${value}%`;
  if (audioNormalizer) audioNormalizer.volume(value / 100);
  else audio.volume = value / 100;
  outgoingAudio?.normalizer.volume(value / 100);
  if (!normalizers.get(audio))
    audio.muted = Boolean(
      state?.discordVoice?.configured &&
      state.discordMonitoring?.active &&
      !state.useVirtualCable &&
      state.current &&
      supportsStreamAudio(state.current),
    );
  if (active?.ready) send("volume", { value });
}

function watchStart() {
  clearTimeout(watchdog);
  watchdog = setTimeout(
    () =>
      fail(
        "Playback did not start. Try the embedded play button, retry, or skip this track.",
      ),
    30000,
  );
}

async function playAudio(loading, url) {
  if (active !== loading) return;
  if (!audioNormalizer && typeof AudioContext === "function") {
    try {
      const canStream =
        state.obsAudioPublisher && typeof AudioWorkletNode === "function";
      audioContext ??= new AudioContext(
        canStream ? { sampleRate: 48000 } : undefined,
      );
      if (
        !streamOutput &&
        !state.useVirtualCable &&
        typeof createStreamAudioOutput === "function"
      ) {
        try {
          streamOutput = createStreamAudioOutput(
            audioContext,
            canStream ? state.obsAudioPublisher : undefined,
            renderHostMonitor,
          );
        } catch (error) {
          console.warn("Could not connect OBS stream audio:", error.name);
        }
      }
      audioNormalizer = createVolumeNormalizer(
        audio,
        audioContext,
        Number($("volume").value) / 100,
        streamOutput,
      );
      normalizers.set(audio, audioNormalizer);
      audio.muted = false;
      audio.volume = 1;
      audio.classList.add("normalized-output");
    } catch (error) {
      console.warn("Could not initialize volume normalization:", error.name);
    }
  }
  loading.audioUrl = url;
  audio.controls = true;
  const volume = Number($("volume").value) / 100;
  if (audioNormalizer) {
    audioNormalizer.volume(volume);
    audioNormalizer.fade(outgoingAudio ? 0 : 1);
  } else {
    releaseOutgoing();
    audio.volume = volume;
  }
  audio.src = url;
  watchStart();
  render();
  try {
    audioNormalizer?.configure(
      state.normalizationTarget,
      state.normalizationMaxBoost,
      state.normalizationMaxCut,
      state.normalizationAttack,
      state.normalizationRelease,
      state.normalizationKnee,
    );
    audioNormalizer?.start(state.normalizeVolume !== false);
    await audioNormalizer?.resume();
    if (active === loading && loading.audioUrl) await audio.play();
  } catch {
    if (active === loading)
      fail("The audio could not start. Retry playback or skip this track.");
  }
}

function loadCurrent(blend = false) {
  releasePlayer(blend);
  const entry = state.current;
  if (!entry) return setPhase("Ready");
  if (!supportsStreamAudio(entry) && streamOutput?.state().muted)
    streamOutput.mute(false);
  if (entry.track.provider === "apple-music") {
    setPhase("Finding a Version");
    songs
      .resolveApplePlayback(entry.id)
      .then((result) => {
        if (result?.skipped)
          notice(
            `Skipped "${result.title}" because no suitable YouTube version was found.`,
          );
      })
      .catch((error) => {
        if (
          state.current?.id === entry.id &&
          state.current.track.provider === "apple-music"
        ) {
          notice(error.message);
          setPhase("Playback Failed");
        }
      });
    return;
  }
  if (needsPlayableSource(entry.track.provider))
    return setPhase("Needs a Source");
  if (entry.track.embeddingBlocked) return embeddingBlocked();
  active = { id: entry.id, track: entry.track, ready: false };
  setPhase("Loading");
  if (
    entry.track.provider === "youtube" &&
    state.youtubePlayback === "yt-dlp"
  ) {
    const loading = active;
    loading.preparing = true;
    songs
      .youtubeAudio(entry.id)
      .then((url) => playAudio(loading, url))
      .catch((error) => {
        if (active === loading) fail(error.message);
      });
  } else if (entry.track.provider === "local") {
    playAudio(active, entry.track.url);
  } else {
    watchStart();
    frame = document.createElement("iframe");
    frame.title = labels[entry.track.provider] + " player";
    frame.allow = "autoplay; fullscreen";
    frame.sandbox = "allow-scripts allow-same-origin allow-presentation";
    frame.src =
      entry.track.provider === "audius"
        ? new URL("audius.html" + playerUrl.search, playerUrl).href
        : playerUrl.href;
    $("embed").replaceChildren(frame);
  }
  render();
}

function requestStart() {
  if (busy) return;
  busy = true;
  render();
  action(async () => {
    try {
      await songs.start();
    } catch (error) {
      armed = false;
      throw error;
    } finally {
      busy = false;
      render();
    }
  });
}

function applyState(next) {
  const previous = state;
  const changed =
    previous?.current?.id !== next.current?.id ||
    previous?.current?.track.url !== next.current?.track.url;
  state = next;
  if (
    next.current?.fallback ||
    (!next.current && next.fallbackPlaylist?.enabled)
  )
    armed = true;
  for (const normalizer of [audioNormalizer, outgoingAudio?.normalizer]) {
    normalizer?.configure(
      next.normalizationTarget,
      next.normalizationMaxBoost,
      next.normalizationMaxCut,
      next.normalizationAttack,
      next.normalizationRelease,
      next.normalizationKnee,
    );
  }
  if (next.appVersion && previous?.appVersion !== next.appVersion) {
    document.title = $("app-title").textContent =
      `Song Request Player v${next.appVersion}`;
  }
  if (!next.audioCrossfade) releaseOutgoing();
  if (
    next.autoplayRequestId &&
    !next.current &&
    next.pending[0]?.id === next.autoplayRequestId
  )
    armed = true;
  document.dispatchEvent(new CustomEvent("player-state", { detail: next }));
  if (previous?.volume !== next.volume) {
    $("volume").value = next.volume;
    setVolume(next.volume);
  }
  if (previous?.discordMonitor !== next.discordMonitor || !previous)
    $("discord-monitor").value = next.discordMonitor ?? "normal";
  if (previous?.discordVolume !== next.discordVolume || !previous) {
    const trim = next.discordVolume ?? 75;
    $("discord-volume").value = trim;
    $("discord-volume-value").value = `${trim}%`;
  }
  if (previous?.normalizeVolume !== next.normalizeVolume && active?.audioUrl) {
    audioNormalizer?.start(next.normalizeVolume !== false);
  }
  const tracks = next.fallbackPlaylist?.tracks ?? [];
  $("fallback-tracks").hidden = !next.fallbackPlaylist?.enabled;
  if (
    !previous ||
    JSON.stringify(previous.fallbackPlaylist?.tracks) !== JSON.stringify(tracks)
  ) {
    $("fallback-tracks-summary").textContent =
      "Fallback Playlist (" + tracks.length + ")";
    $("fallback-track-list").replaceChildren(
      ...tracks.map((track) => {
        const row = document.createElement("li");
        row.textContent = track.title;
        return row;
      }),
    );
  }
  if (
    !previous ||
    JSON.stringify(previous.pending) !== JSON.stringify(next.pending)
  )
    renderQueue();
  if (
    telemetryTimer !== undefined &&
    previous?.overlayVisualization !== next.overlayVisualization
  )
    startOverlayTelemetry();
  if (changed) {
    searchAttempt++;
    $("alternative-title").value = "";
    $("search-status").textContent = "";
    $("alternative-results").replaceChildren();
    $("replacement-link").value = "";
    if (armed)
      loadCurrent(
        previous?.current?.id !== next.current?.id && canBlend(next.current),
      );
    else if (next.current?.track.embeddingBlocked) embeddingBlocked();
    else {
      releasePlayer();
      setPhase(
        needsPlayableSource(next.current?.track.provider)
          ? "Needs a Source"
          : "Ready",
      );
    }
  }
  render();
  if (
    (changed || !previous?.spotifyYouTubeAuto) &&
    next.spotifyYouTubeAuto &&
    next.current?.track.provider === "spotify"
  ) {
    findAlternatives("", true);
  }
  if (armed && !state.current && state.pending.length) requestStart();
}

async function advance(expectedNext) {
  if (!state.current || busy) return;
  const { id, track } = state.current;
  busy = true;
  render();
  await action(async () => {
    try {
      await songs.advance(id, expectedNext ?? null, track.url);
    } catch (error) {
      fail("The queue could not advance. Use Next Track to try again.");
      throw error;
    } finally {
      busy = false;
      render();
      if (armed && !state.current && state.pending.length) requestStart();
    }
  });
}

async function previousTrack() {
  if (!state?.previousAvailable || busy) return;
  const current = state.current;
  busy = true;
  armed = true;
  render();
  await action(async () => {
    try {
      await songs.previous(current?.id ?? null, current?.track.url);
    } finally {
      busy = false;
      render();
    }
  });
}

function clearOverlay() {
  clearInterval(telemetryTimer);
  telemetryTimer = undefined;
  if (active)
    songs.playbackStopped(active.id, active.track.url).catch(() => {});
}

function reportOverlayTelemetry() {
  if (
    telemetryPending ||
    !active ||
    phase !== "Playing" ||
    !state.overlayAvailable
  )
    return;
  const { id, track, audioUrl, telemetry } = active;
  const sample =
    audioUrl && audio.currentSrc === audioUrl
      ? {
          elapsed: audio.currentTime,
          duration: audio.duration,
          level: state.overlayMeter ? audioNormalizer?.level() : undefined,
          visualization:
            state.overlayVisualization === "spectrum" ||
            state.overlayVisualization === "waveform"
              ? audioNormalizer?.visualize(state.overlayVisualization)
              : undefined,
        }
      : telemetry;
  if (sample) {
    telemetryPending = true;
    songs
      .playbackTelemetry(id, track.url, sample)
      .catch(() => {})
      .finally(() => {
        telemetryPending = false;
      });
  }
}

function startOverlayTelemetry() {
  clearInterval(telemetryTimer);
  const fast =
    active?.audioUrl &&
    ["spectrum", "waveform"].includes(state.overlayVisualization);
  telemetryTimer = setInterval(reportOverlayTelemetry, fast ? 60 : 125);
}

function playbackEvent(type, error) {
  if (type === "embedding-blocked") {
    embeddingBlocked();
  }
  if (type === "playing") {
    clearTimeout(watchdog);
    notice();
    setPhase("Playing");
    startAudioBlend();
    if (active) {
      const elapsed =
        active.audioUrl && audio.currentSrc === active.audioUrl
          ? audio.currentTime
          : active.telemetry?.elapsed;
      songs
        .playbackStarted(active.id, active.track.url, elapsed)
        .catch(() => {});
      reportOverlayTelemetry();
      if (state.overlayAvailable && telemetryTimer === undefined)
        startOverlayTelemetry();
    }
  }
  if (type === "paused" && phase === "Playing") {
    releaseOutgoing();
    clearOverlay();
    setPhase("Paused");
  }
  if (type === "ended") {
    clearOverlay();
    advance();
  }
  if (type === "error") fail(error);
}

window.addEventListener("message", ({ source, origin, data }) => {
  if (
    !active ||
    !frame ||
    source !== frame.contentWindow ||
    origin !== playerUrl.origin ||
    !data
  )
    return;
  if (data.type === "ready" && !active.ready) {
    active.ready = true;
    send("load", { track: active.track, volume: Number($("volume").value) });
  }
  if (data.type === "status")
    playbackEvent(
      data.status,
      typeof data.message === "string"
        ? data.message
        : "The provider could not play this track.",
    );
  if (
    data.type === "telemetry" &&
    data.sample &&
    typeof data.sample === "object"
  ) {
    const previous = active.telemetry || {};
    const {
      elapsed = previous.elapsed,
      duration = previous.duration,
      artwork = previous.artwork,
      waveformUrl = previous.waveformUrl,
    } = data.sample;
    active.telemetry = { elapsed, duration, artwork, waveformUrl };
  }
});

window.addEventListener("pagehide", () => streamOutput?.stop(), { once: true });

for (const deck of decks) {
  for (const [event, type] of [
    ["playing", "playing"],
    ["pause", "paused"],
    ["ended", "ended"],
    ["error", "error"],
  ]) {
    deck.addEventListener(event, () => {
      if (
        deck === outgoingAudio?.deck &&
        (type === "ended" || type === "error")
      ) {
        if (!outgoingAudio.started) releaseOutgoing();
        return;
      }
      if (
        deck === audio &&
        active?.audioUrl &&
        deck.currentSrc === active.audioUrl
      ) {
        if (type !== "paused" || !deck.ended)
          playbackEvent(
            type,
            "The audio file is missing or could not be decoded.",
          );
      }
    });
  }
  deck.addEventListener("timeupdate", () => {
    if (deck !== audio || !state || outgoingAudio || deck.seeking ||
        deck.currentSrc !== active?.audioUrl) return;
    const next = state.pending[0];
    if (!canBlend(next)) return;
    const remaining =
      (deck.duration - deck.currentTime) / (deck.playbackRate || 1);
    if (
      remaining > 0 &&
      remaining <= Math.min(state.audioCrossfade, deck.duration / 2)
    )
      advance(next.id);
  });
  deck.addEventListener("volumechange", () => {
    if (deck !== audio || !active?.audioUrl || audioNormalizer) return;
    const value = Math.round(deck.volume * 100);
    if (Number($("volume").value) !== value) {
      $("volume").value = value;
      $("volume-value").value = `${value}%`;
      action(() => songs.volume(value));
    }
  });
}

function togglePlayback() {
  if (!state || $("play").disabled) return;
  notice();
  armed = true;
  if (phase === "Playing") {
    if (active.audioUrl) audio.pause();
    else send("pause");
  } else if (phase === "Paused") {
    setPhase("Loading");
    watchStart();
    if (active.audioUrl) {
      const loading = active;
      audio.play().catch(() => {
        if (active === loading) fail("The audio could not resume.");
      });
    } else send("play");
  } else if (state.current) loadCurrent();
  else requestStart();
}
$("play").addEventListener("click", togglePlayback);
$("skip").addEventListener("click", () => advance());
$("previous").addEventListener("click", previousTrack);
$("copy-obs-queue").addEventListener("click", () =>
  action(async () => {
    await songs.copyOverlayUrl(true);
    $("obs-overlay-status").textContent = "Song Queue overlay URL copied.";
  }),
);
$("copy-obs-overlay").addEventListener("click", () =>
  action(async () => {
    await songs.copyOverlayUrl();
    $("obs-overlay-status").textContent = "Overlay URL copied.";
  }),
);
$("volume").addEventListener("input", (event) => {
  const value = Number(event.target.value);
  setVolume(value);
  songs.previewDiscordGain(value, undefined).catch(() => {});
});
$("discord-monitor").addEventListener("change", (event) => {
  if (state?.discordVoice?.configured)
    action(() => songs.discordMonitor(event.target.value));
});
$("discord-volume").addEventListener("input", (event) => {
  if (!state?.discordVoice?.configured) return;
  const value = Number(event.target.value);
  $("discord-volume-value").value = `${value}%`;
  songs.previewDiscordGain(undefined, value).catch(() => {});
});
$("discord-volume").addEventListener("change", (event) => {
  if (state?.discordVoice?.configured)
    action(() => songs.discordVolume(Number(event.target.value)));
});
$("mute-host").addEventListener("click", () => {
  if (!$("mute-host").disabled && streamOutput)
    streamOutput.mute(!streamOutput.state().muted);
});
$("open-audio-mixer").addEventListener("click", () =>
  action(() => songs.openWindowsVolumeMixer()),
);
$("copy-obs-audio").addEventListener("click", () =>
  action(async () => {
    await songs.copyObsAudioUrl();
    $("obs-overlay-status").textContent = "OBS Stream Audio URL copied.";
  }),
);
$("volume").addEventListener("change", (event) =>
  action(() => songs.volume(Number(event.target.value))),
);
for (const id of ["normalize-volume", "settings-normalize-volume"]) {
  $(id).addEventListener("change", (event) => {
    action(() => songs.normalizeVolume(event.target.checked)).finally(render);
  });
}
$("chat-requests-open").addEventListener("change", (event) => {
  action(() => songs.setRequestsOpen(event.target.checked)).finally(render);
});

async function queueFileAction(task) {
  if (queueFileBusy) return;
  queueFileBusy = true;
  render();
  const status = $("queue-file-status");
  status.textContent = "";
  try {
    await action(async () => {
      status.textContent = (await task()) ?? "";
    });
  } finally {
    queueFileBusy = false;
    render();
  }
}

$("save-queue").addEventListener("click", () =>
  queueFileAction(async () => {
    const result = await songs.saveQueue();
    if (result) {
      const { saved, skippedNetwork } = result;
      return (
        `Saved ${saved} ${saved === 1 ? "song" : "songs"}.` +
        (skippedNetwork
          ? ` Skipped ${skippedNetwork} from network shares.`
          : "")
      );
    }
  }),
);
$("load-queue").addEventListener("click", () =>
  queueFileAction(async () => {
    const result = await songs.loadQueue();
    if (result) {
      const { added, duplicates } = result;
      return (
        `Added ${added} ${added === 1 ? "song" : "songs"}.` +
        (duplicates ? ` Skipped ${duplicates} already in the queue.` : "")
      );
    }
  }),
);
$("add").addEventListener("submit", (event) => {
  event.preventDefault();
  action(async () => {
    await songs.add($("link").value, $("request-service").value);
    $("link").value = "";
  });
});
$("request-service").addEventListener("change", () => {
  render();
});
for (const service of Object.keys(chatServiceNames)) {
  const perform = async (task) => {
    if (serviceBusy.has(service)) return;
    serviceBusy.add(service);
    serviceErrors.delete(service);
    render();
    try {
      await task();
    } catch (error) {
      serviceErrors.set(service, error.message);
    } finally {
      serviceBusy.delete(service);
      render();
    }
  };
  $(service + "-connection-toggle").addEventListener("click", () => {
    const connection = state?.serviceConnections?.[service];
    if (!connection?.configured) return;
    void perform(() =>
      songs.setServiceConnection(service, !connection.enabled),
    );
  });
  $(service + "-connection-retry").addEventListener("click", () => {
    if (state?.serviceConnections?.[service]?.enabled)
      void perform(() => songs.reconnectChat(service));
  });
}

function spotifyAction(task) {
  if (spotifyBusy) return;
  spotifyBusy = true;
  spotifyError = "";
  render();
  Promise.resolve()
    .then(task)
    .catch((error) => {
      spotifyError = error.message;
      notice(error.message);
    })
    .finally(() => {
      spotifyBusy = false;
      render();
    });
}
$("spotify-forget").addEventListener("click", () =>
  spotifyAction(() => songs.forgetSpotify()),
);
$("spotify-connect").addEventListener("click", () =>
  spotifyAction(async () => {
    const message = $("spotify-connection-message");
    message.hidden = true;
    try {
      if (state.spotifyConnected) await songs.disconnectSpotify();
      else await songs.connectSpotify();
    } catch (error) {
      message.textContent = error.message;
      message.hidden = false;
    }
  }),
);
$("spotify-export").addEventListener("click", () =>
  spotifyAction(async () => {
    const result = await songs.exportSpotify();
    spotifyPlaylist = result.id;
    $("spotify-open-playlist").hidden = false;
    const omitted = result.omitted
      ? ` Skipped ${result.omitted} without a Spotify track.`
      : "";
    $("spotify-playlist-result").textContent =
      `Added ${result.added} of ${result.total} Spotify tracks.${omitted}`;
    if (result.warning) notice(result.warning);
  }),
);
$("spotify-open-playlist").addEventListener("click", () =>
  action(() => songs.openSpotifyPlaylist(spotifyPlaylist)),
);
$("local").addEventListener("click", () =>
  action(async () => {
    const result = await songs.local();
    if (!result) return;
    const { added, duplicates } = result;
    notice(
      "Added " +
        added +
        (added === 1 ? " audio file." : " audio files.") +
        (duplicates
          ? " Skipped " + duplicates + " already in the queue or selection."
          : ""),
    );
  }),
);
$("spotify").addEventListener("click", () =>
  action(() => songs.openSpotify(state.current.id)),
);
$("alternative-search").addEventListener("submit", (event) => {
  event.preventDefault();
  findAlternatives($("alternative-title").value);
});
$("replacement-file").addEventListener("click", () =>
  action(() => songs.local(state.current.id)),
);
$("replacement").addEventListener("submit", (event) => {
  event.preventDefault();
  action(() => songs.replace(state.current.id, $("replacement-link").value));
});

function receiveState(next) {
  if (!playerUrl) {
    playerUrl = new URL(next.playerUrl);
    notice();
  }
  applyState(next);
}

songs.onState(receiveState);
songs.onHotkey((command) => {
  if (!state) return;
  if (command === "playPause") togglePlayback();
  else if (command === "next") void advance();
  else if (command === "previous") void previousTrack();
});
songs
  .state()
  .then((initial) => {
    if (!state) receiveState(initial);
  })
  .catch((error) => {
    if (!state) notice(`Could not load the player state. ${error.message}`);
  });
