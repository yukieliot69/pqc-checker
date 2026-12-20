import { DEFAULT_SETTINGS, kindOf, originOf, scanKey, siteKey } from "./shared.js";

const els = {
  scanBtn: document.getElementById("scan-btn"),
  autoToggle: document.getElementById("auto-toggle"),
  notifyToggle: document.getElementById("notify-toggle"),
  banner: document.getElementById("status-banner"),
  bannerTitle: document.querySelector("#status-banner strong"),
  bannerDetail: document.querySelector("#status-banner span"),
  details: document.getElementById("details"),
  subSection: document.getElementById("subresources-section"),
  subList: document.getElementById("sub-list"),
  subCount: document.getElementById("sub-count"),
  meta: document.getElementById("scan-meta"),
};
const IDLE = { title: els.bannerTitle.textContent, detail: els.bannerDetail.textContent };
const IDLE_AUTO = { title: "Auto mode is on", detail: "Nothing recorded for this site yet. It should appear in a moment, or click Scan Page for a deep scan." };

const HTTPS_REQUIRED = "PQC check requires an active https:// tab.";
// Requested only when the user turns auto mode on (see the toggle handler below)
const AUTO_PERMISSIONS = { permissions: ["webNavigation", "notifications"] };

let tab = null;
let settings = DEFAULT_SETTINGS;
let autoOn = false; // auto mode is on and has its permission

function setBanner(type, title, detail) {
  els.banner.className = `banner ${type}`;
  els.bannerTitle.textContent = title;
  els.bannerDetail.textContent = detail;
}

// "pqc", "classic", "unknown", or "mixed" when more than one kind was seen
function classify(groups) {
  const kinds = new Set(groups.map(kindOf));
  return kinds.size > 1 ? "mixed" : [...kinds][0] ?? "unknown";
}

// Same page, ignoring the fragment, which single-page apps change without loading
function samePage(a, b) {
  return a.split("#")[0] === b.split("#")[0];
}

// CDP reports "QUIC" (rather than "TLS 1.3") for HTTP/3 connections; make that explicit.
function protocolLabel(protocol) {
  if (!protocol) return "—";
  return /^QUIC$|^h3$/i.test(protocol) ? `${protocol} (HTTP/3)` : protocol;
}

function render(state, source) {
  const running = state?.status === "running";
  els.scanBtn.disabled = running;
  els.scanBtn.textContent = running ? "Scanning…" : "Scan Page";
  els.details.classList.add("hidden");
  els.subSection.classList.add("hidden");
  els.meta.classList.add("hidden");
  els.meta.textContent = "";
  els.subList.replaceChildren();

  if (!state) {
    const idle = autoOn ? IDLE_AUTO : IDLE;
    setBanner("neutral", idle.title, idle.detail);
    return;
  }
  if (state.status === "error") {
    setBanner("error", "Inspection failed", state.error);
    return;
  }
  if (!state.main) {
    setBanner("neutral", "Scanning…", "Reloading the page and reading its TLS metadata.");
    return;
  }

  // Rendered as soon as the main document responds, while subresources are still being collected
  const { keyExchangeGroup: group } = state.main;
  const kind = classify([group]);
  if (kind === "pqc") {
    setBanner("pqc", "Post-Quantum Protected", `Negotiated ${group}.`);
  } else if (kind === "classic") {
    setBanner("classic", "Classical TLS Only", `Negotiated ${group}; no PQC key exchange.`);
  } else {
    setBanner("unknown", "PQC Status Unknown", "Chrome did not report a key-exchange group for this connection.");
  }

  document.getElementById("protocol").textContent = protocolLabel(state.main.protocol);
  document.getElementById("kex-group").textContent = group || "not reported";
  document.getElementById("kex").textContent = state.main.keyExchange || "—";
  document.getElementById("cipher").textContent = state.main.cipher || "—";
  els.details.classList.remove("hidden");

  if (running) return;

  if (state.origins.length) {
    els.subCount.textContent = state.origins.length;
    els.subList.replaceChildren(
      ...state.origins.map(({ host, groups }) => {
        const li = document.createElement("li");
        const hostSpan = document.createElement("span");
        hostSpan.className = "host";
        hostSpan.textContent = host;
        hostSpan.title = host;
        const tag = document.createElement("span");
        tag.className = `tag tag-${classify(groups)}`;
        tag.textContent = groups.map((g) => g || "not reported").join(", ");
        li.append(hostSpan, tag);
        return li;
      })
    );
    els.subSection.classList.remove("hidden");
  }

  let host = "";
  try {
    host = new URL(state.url).hostname;
  } catch (_) {
    // state.url can be empty when a scan fails before the page responds
  }
  els.meta.textContent = `${source} · ${host || "?"} · ${new Date(state.time).toLocaleTimeString()}`;
  els.meta.classList.remove("hidden");
}

// Shows the latest manual scan while the tab is still on the scanned page, otherwise the most recent
// record for the site. Site records live in storage.session, so they survive for the whole browser
// session regardless of whether auto mode is currently on.
async function refresh() {
  if (!tab?.url?.startsWith("https://")) return;

  const origin = originOf(tab.url);
  const data = await chrome.storage.session.get([scanKey(tab.id), siteKey(origin)]);
  const scan = data[scanKey(tab.id)];
  const site = data[siteKey(origin)];

  if (scan && (scan.status === "running" || (originOf(scan.url) === origin && samePage(scan.url, tab.url)))) {
    render(scan, "Scan");
  } else if (site) {
    render(
      {
        status: "done",
        url: tab.url,
        time: site.time,
        error: null,
        origins: [],
        main: { protocol: site.protocol, keyExchangeGroup: site.group, keyExchange: site.keyExchange || "", cipher: site.cipher },
      },
      autoOn ? "Auto mode" : "Last scan"
    );
  } else {
    render(null);
  }
}

async function loadSettings() {
  const [stored, granted] = await Promise.all([
    chrome.storage.local.get({ settings: DEFAULT_SETTINGS }),
    chrome.permissions.contains(AUTO_PERMISSIONS),
  ]);
  settings = stored.settings;
  autoOn = settings.auto && granted;
  els.autoToggle.checked = autoOn;
  els.notifyToggle.checked = settings.notify;
  els.notifyToggle.disabled = !autoOn;
}

els.scanBtn.addEventListener("click", async () => {
  if (!tab?.url?.startsWith("https://")) {
    setBanner("error", "HTTPS required", HTTPS_REQUIRED);
    return;
  }

  els.scanBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: "scan", tabId: tab.id, url: tab.url });
    if (res?.ok) {
      render({ status: "running", url: tab.url, time: Date.now(), main: null, origins: [], error: null }, "Scan");
    } else {
      await refresh();
    }
  } catch (err) {
    await refresh();
    setBanner("error", "Inspection failed", err.message);
  }
});

els.autoToggle.addEventListener("change", async () => {
  const on = els.autoToggle.checked;
  if (on) {
    // Asked first, straight from the click; Chrome only shows the prompt during a user gesture
    const granted = await chrome.permissions.request(AUTO_PERMISSIONS).catch(() => false);
    if (!granted) {
      els.autoToggle.checked = false;
      setBanner("error", "Permission needed", "Auto mode needs permission to observe page loads. Turn it on again to allow.");
      return;
    }
  }

  autoOn = on;
  settings = { ...settings, auto: on };
  await chrome.storage.local.set({ settings });
  els.notifyToggle.disabled = !on;

  if (on) {
    chrome.runtime.sendMessage({ type: "auto" }).catch(() => {});
  } else {
    await chrome.runtime.sendMessage({ type: "auto-off" }).catch(() => {});
    await chrome.permissions.remove(AUTO_PERMISSIONS).catch(() => {});
  }
  await refresh();
});

els.notifyToggle.addEventListener("change", async () => {
  settings = { ...settings, notify: els.notifyToggle.checked };
  await chrome.storage.local.set({ settings });
});

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.startsWith("https://")) {
    setBanner("error", "HTTPS required", HTTPS_REQUIRED);
    await loadSettings();
    return;
  }

  await loadSettings();
  // Listen before reading so an update landing in between is not missed
  const origin = originOf(tab.url);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && (changes[scanKey(tab.id)] || changes[siteKey(origin)])) refresh();
  });
  await refresh();
}

init();
