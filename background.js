// background.js — owns the debugger session so a scan survives the popup closing, and in auto mode
// watches top-level page loads, badges each tab and announces sites that are not post-quantum secured.

import { DEFAULT_SETTINGS, kindOf, originOf, scanKey, siteKey } from "./shared.js";

const SCAN_TIMEOUT_MS = 10000;
const PROBE_TIMEOUT_MS = 8000;
const RETRY_AFTER_MS = 60 * 1000;
const DEFAULT_TITLE = "Post Quantum Cryptography PQC Checker";

const BADGE = {
  pqc: { text: "PQ", color: "#059669", title: "PQC Checker: post-quantum key exchange" },
  classic: { text: "!", color: "#d97706", title: "PQC Checker: classical TLS only, no post-quantum key exchange" },
  unknown: { text: "?", color: "#475569", title: "PQC Checker: PQC status unknown" },
};

const inFlight = new Set();
const sites = new Map(); // origin -> latest site record; mirrors the "site:*" keys of session storage
const waiting = new Map(); // tabId -> origin whose check is still running
const failed = new Map(); // origin -> when its last check failed, so it is not retried on every visit
const noticeTabs = new Map(); // notification id -> tab to focus when it is clicked
let settings = DEFAULT_SETTINGS;
let checks = Promise.resolve(); // one site check at a time: they share this worker's debugger session

const noticeKey = (id) => `notice:${id}`;

const settingsReady = chrome.storage.local
  .get({ settings: DEFAULT_SETTINGS })
  .then((data) => {
    settings = data.settings ?? DEFAULT_SETTINGS;
  })
  .catch(() => {});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "auto") {
    // The permissions were just granted: make sure the auto mode listeners exist in this worker
    registerAutoMode();
    sendResponse({ ok: true });
  } else if (message?.type === "auto-off") {
    waiting.clear();
    chrome.tabs
      .query({})
      .then((tabs) => Promise.all(tabs.map((t) => clearBadge(t.id))))
      .catch(() => {});
    sendResponse({ ok: true });
  } else if (message?.type === "scan" && typeof message.tabId === "number") {
    if (inFlight.has(message.tabId)) {
      sendResponse({ ok: false });
      return;
    }
    inFlight.add(message.tabId);
    scan(message.tabId, message.url)
      .catch((err) => console.error("PQC scan crashed:", err))
      .finally(() => inFlight.delete(message.tabId));
    sendResponse({ ok: true });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(scanKey(tabId));
  waiting.delete(tabId);
  for (const [id, tab] of noticeTabs) {
    if (tab === tabId) noticeTabs.delete(id);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings) {
    settings = changes.settings.newValue ?? DEFAULT_SETTINGS;
  }
});

registerAutoMode();
chrome.permissions.onAdded.addListener(registerAutoMode);
chrome.permissions.onRemoved.addListener(registerAutoMode);

// ---------------------------------------------------------------------------------------------
// Auto mode
// ---------------------------------------------------------------------------------------------

// The auto-mode APIs only exist while their permissions are granted, so the listeners are added
// and removed in step with the permission state. `contains` is checked rather than probing
// `chrome.webNavigation` directly, because onAdded/onRemoved fire for any permission change.
async function registerAutoMode() {
  try {
    await settingsReady;
    const granted = await chrome.permissions.contains({ permissions: ["webNavigation", "notifications"] });
    if (granted) {
      addAutoListeners();
      // Auto mode is "on" whenever its permission is granted. Keep settings.auto in step so the
      // popup toggle reflects reality even if the popup closed while the permission prompt was up.
      if (!settings.auto) {
        settings = { ...settings, auto: true };
        await chrome.storage.local.set({ settings });
      }
    } else {
      removeAutoListeners();
    }
  } catch (_) {
    // permissions API unavailable; nothing to do
  }
}

function addAutoListeners() {
  if (chrome.webNavigation?.onCommitted) {
    chrome.webNavigation.onCommitted.removeListener(onPageCommitted);
    chrome.webNavigation.onCommitted.addListener(onPageCommitted);
  }
  if (chrome.notifications?.onClicked) {
    chrome.notifications.onClicked.removeListener(onNotificationClicked);
    chrome.notifications.onClicked.addListener(onNotificationClicked);
  }
}

function removeAutoListeners() {
  chrome.webNavigation?.onCommitted?.removeListener(onPageCommitted);
  chrome.notifications?.onClicked?.removeListener(onNotificationClicked);
}

// Fires once per top-level page the browser commits to show, including back/forward cache restores
// and prerendered pages. Subframes are ignored.
async function onPageCommitted(details) {
  try {
    const { tabId, frameId, url } = details;
    if (frameId !== 0) return;

    if (!url.startsWith("https://")) {
      waiting.delete(tabId);
      await clearBadge(tabId);
      return;
    }

    const origin = originOf(url);
    await loadSites();
    if (!sites.has(origin)) {
      // First visit this session: clear any previous site's badge while this origin is checked
      await clearBadge(tabId);
      if (tabId >= 0) waiting.set(tabId, origin);
      checkSite(origin);
      return;
    }
    waiting.delete(tabId);
    await present(tabId, origin);
  } catch (err) {
    console.error("PQC auto mode:", err);
  }
}

// Queues a single check for a site and badges the tabs that were waiting for it
function checkSite(origin) {
  checks = checks.then(async () => {
    if (!sites.has(origin) && !recentlyFailed(origin)) {
      // The tab that triggered the check may have closed while it sat in the queue, so resolve a
      // still-open tab instead of using a stale id.
      const tabId = await liveWaitingTab(origin);
      if (tabId >= 0) {
        try {
          const info = await probeTab(tabId, origin);
          if (info) {
            const record = {
              group: info.keyExchangeGroup || "",
              protocol: info.protocol || "",
              keyExchange: info.keyExchange || "",
              cipher: info.cipher || "",
              kind: kindOf(info.keyExchangeGroup || ""),
              time: Date.now(),
              notified: false,
            };
            sites.set(origin, record);
            failed.delete(origin);
            await chrome.storage.session.set({ [siteKey(origin)]: record });
          } else {
            failed.set(origin, Date.now());
          }
        } catch (err) {
          if (/cannot be scripted/i.test(err?.message || "")) {
            // Chrome-protected page (e.g. the Chrome Web Store) refuses the debugger — expected.
            // Record it as "unknown" so it is neither retried nor logged as an error.
            const record = {
              group: "",
              protocol: "",
              keyExchange: "",
              cipher: "",
              kind: "unknown",
              time: Date.now(),
              notified: false,
            };
            sites.set(origin, record);
            await chrome.storage.session.set({ [siteKey(origin)]: record }).catch(() => {});
          } else {
            failed.set(origin, Date.now());
            console.error("PQC site check failed:", err);
          }
        }
      }
      // No live tab remains: leave the origin unrecorded so a later visit retries it.
    }
    for (const [waitingTabId, wanted] of waiting) {
      if (wanted === origin) {
        waiting.delete(waitingTabId);
        await present(waitingTabId, origin);
      }
    }
  }).catch((err) => console.error("PQC check queue:", err));
  return checks;
}

// Returns a still-open tab that is waiting on this origin, or -1 if they have all closed.
async function liveWaitingTab(origin) {
  for (const [tabId, wanted] of waiting) {
    if (wanted !== origin || typeof tabId !== "number" || tabId < 0) continue;
    try {
      await chrome.tabs.get(tabId);
      return tabId;
    } catch (_) {
      // tab closed; keep looking
    }
  }
  return -1;
}

function recentlyFailed(origin) {
  return failed.has(origin) && Date.now() - failed.get(origin) < RETRY_AFTER_MS;
}

async function present(tabId, origin) {
  const record = sites.get(origin);
  if (!record || tabId < 0) return;
  await showBadge(tabId, record);
  await announce(origin, record, tabId);
}

// Measures a site by attaching to the tab that navigated there and reading the TLS metadata of a
// same-origin request through the DevTools protocol. The `debugger` API can only attach to http(s)
// tab targets — never the extension's own service worker — so the probe attaches to the tab and
// triggers a lightweight fetch in the page. The page itself is not reloaded.
//
// Note: a request that reuses an already-open connection reports that connection's negotiated
// group; a resumed TLS 1.3 session may report an empty group ("unknown") rather than a false result.
async function probeTab(tabId, origin) {
  const target = { tabId };
  let timer;
  let onEvent;

  const seen = new Promise((resolve) => {
    onEvent = (source, method, params) => {
      if (source.tabId !== tabId) return;
      if (method !== "Network.responseReceived") return;
      const sec = params.response?.securityDetails;
      const url = params.response?.url || "";
      if (sec && url.startsWith(origin + "/")) {
        resolve(sec);
      }
    };
  });

  try {
    await attach(target);
    chrome.debugger.onEvent.addListener(onEvent);
    await Promise.all([
      chrome.debugger.sendCommand(target, "Network.enable"),
      chrome.debugger.sendCommand(target, "Runtime.enable"),
    ]);
    // Keep the triggered fetch on the wire even if the site registers its own service worker.
    await chrome.debugger.sendCommand(target, "Network.setBypassServiceWorker", { bypass: true }).catch(() => {});
    // Trigger a same-origin request so there is always something to observe; the page's own
    // subresource requests qualify too.
    await chrome.debugger
      .sendCommand(target, "Runtime.evaluate", {
        expression: `fetch(${JSON.stringify(origin + "/")}, { cache: "no-store", credentials: "omit" }).catch(() => {})`,
      })
      .catch(() => {});
    const giveUp = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS);
    });
    return await Promise.race([seen, giveUp]);
  } finally {
    clearTimeout(timer);
    chrome.debugger.onEvent.removeListener(onEvent);
    await chrome.debugger.detach(target).catch(() => {});
  }
}

// Reads the session cache once per worker start, so repeat visits need no storage access
let sitesLoaded = null;
function loadSites() {
  sitesLoaded ||= chrome.storage.session
    .get(null)
    .then((data) => {
      for (const [key, record] of Object.entries(data)) {
        if (key.startsWith("site:")) sites.set(key.slice(5), record);
        else if (key.startsWith("notice:")) noticeTabs.set(key.slice(7), record);
      }
    })
    .catch(() => {});
  return sitesLoaded;
}

async function clearBadge(tabId) {
  if (typeof tabId !== "number" || tabId < 0) return;
  try {
    await Promise.all([
      chrome.action.setBadgeText({ tabId, text: "" }),
      chrome.action.setTitle({ tabId, title: DEFAULT_TITLE }),
    ]);
  } catch (_) {
    // the tab is gone
  }
}

async function showBadge(tabId, record) {
  const badge = BADGE[record.kind];
  try {
    await Promise.all([
      chrome.action.setBadgeText({ tabId, text: badge.text }),
      chrome.action.setBadgeBackgroundColor({ tabId, color: badge.color }),
      chrome.action.setTitle({ tabId, title: `${badge.title} (${record.group || "not reported"})` }),
    ]);
  } catch (_) {
    // the tab is gone
  }
}

// One desktop notification per site per browser session. Sites sharing a host replace each other's
// notification rather than stacking up.
async function announce(origin, record, tabId) {
  // A failed notification must never break the auto-mode check queue, so errors stay local.
  try {
    await settingsReady;
    if (record.kind !== "classic" || record.notified || !settings.notify || !chrome.notifications) return;
    const host = new URL(origin).hostname;
    const id = `pqc:${host}`;
    record.notified = true;
    noticeTabs.set(id, tabId);
    await Promise.all([
      chrome.storage.session.set({ [siteKey(origin)]: record, [noticeKey(id)]: tabId }),
      chrome.notifications.create(id, {
        type: "basic",
        iconUrl: "icons/icon128.png",
        title: `${host} is not post-quantum secured`,
        message: record.group
          ? `TLS key exchange is ${record.group}${record.protocol ? ` (${record.protocol})` : ""}.`
          : "Chrome did not report the TLS key exchange group.",
        contextMessage: "PQC Checker",
      }),
    ]);
  } catch (err) {
    console.error("PQC notification failed:", err);
  }
}

async function onNotificationClicked(id) {
  try {
    const known = noticeTabs.get(id) ?? (await chrome.storage.session.get(noticeKey(id)))[noticeKey(id)];
    if (typeof known !== "number") return;
    const tab = await chrome.tabs.get(known);
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch (_) {
    // the tab was closed
  }
}

// Keeps the site's auto mode record in step with what a manual scan saw on the real page load
async function rememberSite(url, info, tabId) {
  const origin = originOf(url);
  const group = info?.keyExchangeGroup || "";
  if (!origin || !group) return;
  await Promise.all([loadSites(), settingsReady]);
  const known = sites.get(origin);
  let record = known;
  if (!known || known.group !== group) {
    record = {
      group,
      protocol: info.protocol || "",
      keyExchange: info.keyExchange || "",
      cipher: info.cipher || "",
      kind: kindOf(group),
      time: Date.now(),
      notified: known?.notified ?? false,
    };
    sites.set(origin, record);
    await chrome.storage.session.set({ [siteKey(origin)]: record });
  }
  if (settings.auto && typeof tabId === "number" && tabId >= 0) {
    await showBadge(tabId, record);
  }
}

// ---------------------------------------------------------------------------------------------
// Manual scan
// ---------------------------------------------------------------------------------------------

// Attaches, first clearing any attachment left behind by an interrupted scan.
async function attach(target) {
  const attached = (await chrome.debugger.getTargets()).some(
    (t) => t.type === "page" && t.tabId === target.tabId && t.attached
  );
  if (attached) {
    try {
      await chrome.debugger.detach(target);
    } catch (_) {
      throw new Error("DevTools or another debugger is already attached to this tab. Close it and scan again.");
    }
  }
  await chrome.debugger.attach(target, "1.3");
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch (_) {
    return "";
  }
}

async function scan(tabId, url) {
  const target = { tabId };
  const state = { status: "running", url, time: Date.now(), main: null, origins: [], error: null };
  const origins = new Map(); // host -> Set of key-exchange groups seen on that origin's connections
  let mainFrameId;
  let mainRequestId = null;
  let mainSeen = false;
  let timer;
  let settle;
  const finished = new Promise((resolve) => {
    settle = resolve;
  });
  const finish = (error = null) => {
    clearTimeout(timer);
    settle(error);
  };

  // Writes are chained so the final state always lands last
  let saveChain = Promise.resolve();
  const save = () => {
    const snapshot = {
      ...state,
      origins: [...origins]
        .map(([host, groups]) => ({ host, groups: [...groups] }))
        .sort((a, b) => a.host.localeCompare(b.host)),
    };
    saveChain = saveChain.then(() => chrome.storage.session.set({ [scanKey(tabId)]: snapshot })).catch(() => {});
    return saveChain;
  };

  const onEvent = (source, method, params) => {
    if (source.tabId !== tabId) return;

    switch (method) {
      // A redirect response here belongs to whatever was loading before our reload, not to the scan
      case "Network.requestWillBeSent":
        if (!mainRequestId && params.type === "Document" && params.frameId === mainFrameId && !params.redirectResponse) {
          mainRequestId = params.requestId;
        }
        break;

      case "Network.responseReceived": {
        const sec = params.response.securityDetails;
        if (params.requestId === mainRequestId) {
          mainSeen = true;
          if (params.response.url) state.url = params.response.url;
          if (sec) {
            // sec.protocol is "QUIC" (not "TLS 1.3") for HTTP/3 responses; keyExchangeGroup is
            // still reported there, so an h3 connection classifies normally.
            state.main = {
              protocol: sec.protocol || "",
              keyExchangeGroup: sec.keyExchangeGroup || "",
              keyExchange: sec.keyExchange || "",
              cipher: sec.cipher || "",
            };
            save();
          }
        }
        const host = hostnameOf(params.response.url);
        if (!sec || !host) break;
        const groups = origins.get(host) || new Set();
        groups.add(sec.keyExchangeGroup || "");
        origins.set(host, groups);
        break;
      }

      case "Network.loadingFailed":
        if (params.requestId === mainRequestId) finish(`The page failed to load (${params.errorText}).`);
        break;

      // Ignored until the main document has responded, so a load event from the previous page can't end the scan early
      case "Page.loadEventFired":
        if (mainSeen) finish();
        break;
    }
  };

  const onDetach = (source) => {
    if (source.tabId === tabId) finish(state.main ? null : "The debugger was detached before the page loaded.");
  };

  save();
  try {
    await attach(target);
    chrome.debugger.onEvent.addListener(onEvent);
    chrome.debugger.onDetach.addListener(onDetach);

    // Cached responses carry no TLS details, so the cache is bypassed to put every subresource on the wire
    // where its connection can be observed. This does not force a fresh TLS handshake.
    await Promise.all([
      chrome.debugger.sendCommand(target, "Network.enable"),
      chrome.debugger.sendCommand(target, "Network.setCacheDisabled", { cacheDisabled: true }),
      chrome.debugger.sendCommand(target, "Page.enable"),
    ]);
    const { frameTree } = await chrome.debugger.sendCommand(target, "Page.getFrameTree");
    mainFrameId = frameTree.frame.id;

    await chrome.debugger.sendCommand(target, "Page.reload");

    timer = setTimeout(() => finish(), SCAN_TIMEOUT_MS);
    let error = await finished;
    if (!error && !state.main) {
      error = mainSeen ? "Chrome reported no TLS details for this page." : "The page took too long to load.";
    }
    state.error = error;
  } catch (err) {
    state.error = err.message;
  } finally {
    clearTimeout(timer);
    chrome.debugger.onEvent.removeListener(onEvent);
    chrome.debugger.onDetach.removeListener(onDetach);
    try {
      await chrome.debugger.detach(target);
    } catch (_) {}
    state.status = state.error ? "error" : "done";
    await save();
    if (!state.error && state.main) {
      await rememberSite(
        state.url,
        {
          keyExchangeGroup: state.main.keyExchangeGroup,
          keyExchange: state.main.keyExchange,
          protocol: state.main.protocol,
          cipher: state.main.cipher,
        },
        tabId
      );
    }
  }
}
