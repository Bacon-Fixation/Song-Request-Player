const card = document.getElementById("queue-card");
const list = document.getElementById("songs");
const heading = document.getElementById("queue-heading");
let previous;
let previousOrder;

function render({ appearance, entries, showHeader, truncateTitles }) {
  const signature = JSON.stringify([
    appearance,
    entries,
    showHeader,
    truncateTitles,
  ]);
  if (signature === previous) return;
  previous = signature;
  const order = JSON.stringify(entries.map((entry) => entry.id));
  card.hidden = !entries.length;
  heading.hidden = !showHeader;
  card.classList.toggle("truncate-titles", truncateTitles);
  if (!entries.length) {
    previousOrder = order;
    return;
  }

  const {
    background,
    opacity,
    text,
    accent,
    width,
    titleSize,
    padding,
    radius,
    artworkSize,
    avatarSize,
    transitionMs,
  } = appearance;
  const properties = {
    background:
      background +
      Math.round(opacity * 255)
        .toString(16)
        .padStart(2, "0"),
    text,
    accent,
    width: width + "px",
    "title-size": titleSize + "px",
    padding: padding + "px",
    radius: radius + "px",
    "artwork-size": artworkSize + "px",
    "avatar-size": avatarSize + "px",
    "transition-duration": transitionMs + "ms",
  };
  for (const [name, value] of Object.entries(properties))
    card.style.setProperty("--" + name, value);

  const fragment = document.createDocumentFragment();
  for (const [index, entry] of entries.entries()) {
    const item = document.createElement("li");
    const row = document.createElement("div");
    row.className = "queue-row";
    if (entry.artwork) row.append(image(entry.artwork, "track-artwork"));
    const details = document.createElement("div");
    details.className = "details";
    const title = document.createElement("div");
    title.className = "queue-title";
    title.textContent = entry.title;
    const position = document.createElement("div");
    position.className = "queue-position";
    position.textContent = index === 0 ? "Next" : "#" + (index + 1);
    details.append(position, title);
    if (entry.avatar || entry.requester) {
      const requester = document.createElement("div");
      requester.className = "requester-row";
      if (entry.avatar)
        requester.append(image(entry.avatar, "requester-avatar"));
      if (entry.requester) {
        const name = document.createElement("span");
        name.className = "requester-name";
        const label = document.createElement("bdi");
        label.textContent = entry.requester;
        name.append(label);
        requester.append(name);
      }
      details.append(requester);
    }
    row.append(details);
    item.append(row);
    fragment.append(item);
  }
  list.replaceChildren(fragment);
  if (order !== previousOrder) {
    card.classList.remove("fade-in");
    if (appearance.transition === "crossfade") {
      void card.offsetWidth;
      card.classList.add("fade-in");
    }
    previousOrder = order;
  }
}

function image(url, className) {
  const element = document.createElement("img");
  element.src = url;
  element.alt = "";
  element.className = className;
  element.addEventListener("error", () => {
    element.hidden = true;
  });
  return element;
}

async function update() {
  try {
    const response = await fetch("song-queue.json", {
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error("Queue unavailable");
    render(await response.json());
  } catch {
    card.hidden = true;
    previous = undefined;
  } finally {
    setTimeout(update, 750);
  }
}
void update();
