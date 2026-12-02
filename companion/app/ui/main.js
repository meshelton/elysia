// The page shows whatever status the Rust side reports and sends button
// presses back. It decides nothing itself.
//
// Window titles and site names come from outside, so they are only ever put
// on the page as text (textContent), never as HTML.

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
const phases = ["idle", "confirmSite", "working", "choose", "live", "ended", "failed"];

const steps = {
  claiming: "Asking the site…",
  findingObs: "Looking for OBS…",
  startingObs: "Starting OBS…",
  preparing: "Getting OBS ready…",
  goingLive: "Going live…",
  stopping: "Stopping…",
};

// After "OK" on an ended or failed feed the page goes back to waiting, even
// though the last status from the Rust side is still that ending.
let dismissed = null;

function clock(seconds) {
  const two = (n) => String(n).padStart(2, "0");
  return `${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
}

function show(status) {
  if (dismissed && JSON.stringify(status) === dismissed) status = { phase: "idle" };
  else dismissed = null;

  for (const phase of phases) $(phase).hidden = phase !== status.phase;

  const feed = status.feed;
  $("feed").hidden = !feed;
  if (feed) $("feed").textContent = `${feed.label} · ${feed.ownerName} · ${feed.siteHost}`;

  if (status.phase === "confirmSite") {
    $("host").textContent = status.host;
  } else if (status.phase === "working") {
    $("step").textContent = steps[status.step] ?? "Working…";
  } else if (status.phase === "choose") {
    const list = $("targets");
    list.replaceChildren(
      ...status.targets.map((target) => {
        const button = document.createElement("button");
        button.textContent = target.label;
        button.addEventListener("click", () => invoke("pick", { value: target.value, audio: $("audio").checked }));
        const item = document.createElement("li");
        item.append(button);
        return item;
      }),
    );
    $("none").hidden = status.targets.length > 0;
    // Where the game's sound cannot be sent, say why instead of offering a
    // box that does nothing.
    $("audioRow").hidden = Boolean(status.audioNote);
    $("audioNote").hidden = !status.audioNote;
    $("audioNote").textContent = status.audioNote ?? "";
  } else if (status.phase === "live") {
    const health = status.health;
    $("liveTarget").textContent = `${status.target} · ${status.audio ? "with the game's sound" : "picture only"}`;
    // What OBS has of the picture: said when the feed is black, or shows a
    // part of the screen in place of the window.
    $("pictureNote").hidden = !status.picture.note;
    $("pictureNote").textContent = status.picture.note ?? "";
    // On Linux the game's sound may not have been found from the window:
    // say so, and offer the applications that are playing sound.
    $("soundNote").hidden = !status.audioNote;
    $("soundNote").textContent = status.audioNote ?? "";
    $("soundApps").hidden = status.soundApps.length === 0;
    $("soundApps").replaceChildren(
      ...status.soundApps.map((name) => {
        const button = document.createElement("button");
        button.textContent = name;
        button.addEventListener("click", () => invoke("sound_app", { name }));
        const item = document.createElement("li");
        item.append(button);
        return item;
      }),
    );
    $("connection").textContent = health.reconnecting ? "Reconnecting…" : "Connected";
    $("connection").className = health.reconnecting ? "warn" : "good";
    $("bitrate").textContent = health.bitrateKbps ? `${(health.bitrateKbps / 1000).toFixed(1)} Mbit/s` : "…";
    const share = health.totalFrames ? (100 * health.droppedFrames) / health.totalFrames : 0;
    $("dropped").textContent = `${health.droppedFrames} (${share.toFixed(1)}%)`;
    $("dropped").className = share > 1 ? "warn" : "";
    $("time").textContent = clock(health.seconds);
  } else if (status.phase === "ended") {
    $("endedMessage").textContent = status.message;
  } else if (status.phase === "failed") {
    $("failedMessage").textContent = status.message;
  }
}

let latest = { phase: "idle" };
function update(status) {
  latest = status;
  show(status);
}

$("paste").addEventListener("submit", (event) => {
  event.preventDefault();
  const link = $("link").value.trim();
  if (link) invoke("open_link", { link });
  $("link").value = "";
});
$("yes").addEventListener("click", () => invoke("confirm_site", { yes: true }));
$("no").addEventListener("click", () => invoke("confirm_site", { yes: false }));
$("refresh").addEventListener("click", () => invoke("refresh"));
$("cancel").addEventListener("click", () => invoke("stop"));
$("stop").addEventListener("click", () => invoke("stop"));
for (const button of document.querySelectorAll(".again")) {
  button.addEventListener("click", () => {
    dismissed = JSON.stringify(latest);
    show(latest);
  });
}

listen("status", (event) => update(event.payload));
// The first statuses may have been sent before this page was listening.
invoke("status").then(update);
