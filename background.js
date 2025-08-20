// background.js — MV3 service worker

// ==== Config & State =========================================================

const DEFAULTS = {
  enabled: true,                // global on/off
  inactivityMinutes: 5,         // default: 5 minutes
  titleKeyword: "",             // substring match (case-insensitive for title)
  urlKeyword: "",               // substring match (case-sensitive)
  openUrlIfMissing: "",         // URL to open if no matching tab in that window
  onlyActIfWindowFocused: false // don't act unless the window is currently focused
};

const ALARM_PREFIX = "inactivity-";
const MIN_DELAY_MS  = 1000;   // never schedule an alarm less than 1s in the future
const OPEN_DEDUP_MS = 5000;   // don't open the same URL again within 5s per window

// Per-window state
const lastActivityByWindow = new Map(); // windowId -> ms (epoch)
const lastOpenByWindow     = new Map(); // windowId -> { url, ts }
const actingWindows        = new Set(); // guard against re-entrancy per window

let cfg = { ...DEFAULTS };


// ==== Logging ================================================================

function log(...args) {
  const ts = new Date().toISOString();
  console.log(ts, ...args);
}


// ==== Badge UI ==============================================================

async function updateBadge() {
  try {
    await chrome.action.setBadgeText({ text: cfg.enabled ? "ON" : "OFF" });
    await chrome.action.setBadgeBackgroundColor({ color: cfg.enabled ? "#2ea043" : "#6e7681" }); // green/gray
    await chrome.action.setTitle({
      title: cfg.enabled
        ? "Inactivity Tab Switcher — Enabled (click to disable)"
        : "Inactivity Tab Switcher — Disabled (click to enable)"
    });
  } catch (e) {
    // Some platforms may not support badge color; ignore gracefully
  }
}


// ==== Lifecycle ==============================================================

chrome.runtime.onInstalled.addListener(init);
chrome.runtime.onStartup?.addListener?.(init);

async function init() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  cfg = { ...DEFAULTS, ...stored };

  const wins = await chrome.windows.getAll();
  const now = Date.now();
  for (const w of wins) {
    lastActivityByWindow.set(w.id, now);
  }

  await updateBadge();
  if (cfg.enabled) {
    for (const [winId] of lastActivityByWindow) scheduleAlarmForWindow(winId);
  } else {
    for (const [winId] of lastActivityByWindow) clearAlarmForWindow(winId);
  }

  log("Initialized with config:", cfg, "tracking windows:", wins.map(w => w.id));
}

// Reflect option changes live
chrome.storage.onChanged.addListener(changes => {
  let touched = false;
  for (const k of Object.keys(DEFAULTS)) {
    if (k in changes) {
      cfg[k] = changes[k].newValue;
      touched = true;
      log("Config change:", k, "=>", cfg[k]);
    }
  }
  if (touched) {
    updateBadge();
    if (cfg.enabled) {
      for (const [winId] of lastActivityByWindow) scheduleAlarmForWindow(winId);
    } else {
      for (const [winId] of lastActivityByWindow) clearAlarmForWindow(winId);
    }
  }
});


// ==== Toolbar Toggle =========================================================

chrome.action.onClicked.addListener(async () => {
  cfg.enabled = !cfg.enabled;
  await chrome.storage.local.set({ enabled: cfg.enabled });
  await updateBadge();

  if (cfg.enabled) {
    log("Extension ENABLED via toolbar click.");
    // Reset last-activity to now so we don't immediately fire
    const now = Date.now();
    for (const [winId] of lastActivityByWindow) {
      lastActivityByWindow.set(winId, now);
      scheduleAlarmForWindow(winId);
    }
  } else {
    log("Extension DISABLED via toolbar click. Clearing alarms.");
    for (const [winId] of lastActivityByWindow) clearAlarmForWindow(winId);
    actingWindows.clear();
  }
});


// ==== Activity Intake ========================================================

// Content script pings on user interaction
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== "activity") return;
  if (!cfg.enabled) return; // ignore when disabled

  const winId = sender?.tab?.windowId;
  if (typeof winId !== "number") return;

  const ts = msg.ts || Date.now();
  lastActivityByWindow.set(winId, ts);
  log(`Activity detected in window ${winId}, going back to sleep`);
  scheduleAlarmForWindow(winId);
});

// Track window lifecycle
chrome.windows.onCreated.addListener(w => {
  lastActivityByWindow.set(w.id, Date.now());
  log("Window created:", w.id);
  if (cfg.enabled) scheduleAlarmForWindow(w.id);
});
chrome.windows.onRemoved.addListener(winId => {
  log("Window removed:", winId);
  cleanup(winId);
});


// ==== Alarm Scheduling =======================================================

function alarmName(winId) { return `${ALARM_PREFIX}${winId}`; }

function getDelayMs() {
  // Interpret as minutes; clamp invalid/non-positive values
  const m = Number(cfg.inactivityMinutes);
  if (!Number.isFinite(m) || m <= 0) {
    return DEFAULTS.inactivityMinutes * 60000;
  }
  return m * 60000;
}

function clearAlarmForWindow(winId) {
  chrome.alarms.clear(alarmName(winId));
}

function scheduleAlarmForWindow(winId) {
  if (!cfg.enabled) { clearAlarmForWindow(winId); return; }

  const last = lastActivityByWindow.get(winId) ?? Date.now();
  const delay = getDelayMs();
  const when  = Math.max(last + delay, Date.now() + MIN_DELAY_MS); // never schedule in the past
  const name  = alarmName(winId);

  chrome.alarms.clear(name, () => {
    chrome.alarms.create(name, { when });
    log(`Scheduled ${name} for ${new Date(when).toISOString()} (delay ${Math.round((when - Date.now())/1000)}s)`);
  });
}


// ==== Alarm Handling =========================================================

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm.name.startsWith(ALARM_PREFIX)) return;
  if (!cfg.enabled) { clearAlarmForWindow(Number(alarm.name.substring(ALARM_PREFIX.length))); return; }

  const winId = Number(alarm.name.substring(ALARM_PREFIX.length));
  if (!lastActivityByWindow.has(winId)) return; // window may have been closed

  // Re-entrancy guard per window
  if (actingWindows.has(winId)) {
    log(`Alarm ${alarm.name} while already acting; rescheduling`);
    scheduleAlarmForWindow(winId);
    return;
  }
  actingWindows.add(winId);

  try {
    const last = lastActivityByWindow.get(winId) || 0;
    const idleFor = Date.now() - last;
    const needMs  = getDelayMs();

    if (idleFor < needMs) {
      log(`Alarm ${alarm.name} fired early, user is active (idle ${idleFor}ms < ${needMs}ms)`);
      scheduleAlarmForWindow(winId);
      return;
    }

    const win = await safeGetWindow(winId);
    if (!win) {
      log(`Alarm ${alarm.name} but window ${winId} no longer exists; cleaning up`);
      cleanup(winId);
      return;
    }

    if (cfg.onlyActIfWindowFocused && !win.focused) {
      log(`Window ${winId} not focused; respecting 'onlyActIfWindowFocused'. Doing nothing.`);
      scheduleAlarmForWindow(winId);
      return;
    }

    // Find a matching tab in THIS window only
    const tabs = await chrome.tabs.query({ windowId: winId });
    const titleKey = (cfg.titleKeyword || "").toLowerCase().trim();
    const urlKey   = (cfg.urlKeyword   || "").trim();

    const match = tabs.find(t => {
      const titleMatch = titleKey && (t.title || "").toLowerCase().includes(titleKey);
      const urlMatch   = urlKey   && ((t.url || t.pendingUrl || "")).includes(urlKey);
      return titleMatch || urlMatch;
    });

    if (match) {
      log(`Match in window ${winId}: tab ${match.id} ${match.url || match.pendingUrl || ""} → activating & refreshing`);
      await chrome.tabs.update(match.id, { active: true });
      await chrome.tabs.reload(match.id, { bypassCache: true });
    } else if (cfg.openUrlIfMissing) {
      // Dedupe: avoid opening the same URL repeatedly in a tight loop
      const targetUrl = cfg.openUrlIfMissing;
      const prev = lastOpenByWindow.get(winId);
      const now  = Date.now();

      // Also check if a tab with that URL is already present/pending
      const existing = tabs.find(t => {
        const u = (t.pendingUrl || t.url || "");
        return u.startsWith(targetUrl);
      });

      if (existing) {
        log(`No keyword match, but tab with target URL already exists (tab ${existing.id}); activating & refreshing`);
        await chrome.tabs.update(existing.id, { active: true });
        await chrome.tabs.reload(existing.id, { bypassCache: true });
      } else if (!(prev && prev.url === targetUrl && (now - prev.ts) < OPEN_DEDUP_MS)) {
        log(`No match in window ${winId}; opening ${targetUrl}`);
        await chrome.tabs.create({ windowId: winId, url: targetUrl, active: true });
        lastOpenByWindow.set(winId, { url: targetUrl, ts: now });
      } else {
        log(`Skipped opening ${targetUrl} in window ${winId} due to dedupe (${now - prev.ts}ms since last open)`);
      }
    } else {
      log(`No matching tab in window ${winId} and no fallback URL configured; doing nothing.`);
    }

    // Reset this window's inactivity clock and schedule next check
    lastActivityByWindow.set(winId, Date.now());
    scheduleAlarmForWindow(winId);

  } catch (err) {
    log("Error in onAlarm handler:", err);
    // Even on error, try to reschedule to avoid dead states
    scheduleAlarmForWindow(winId);
  } finally {
    actingWindows.delete(winId);
  }
});


// ==== Helpers ================================================================

async function safeGetWindow(winId) {
  try { return await chrome.windows.get(winId, { populate: false }); }
  catch { return null; }
}

function cleanup(winId) {
  clearAlarmForWindow(winId);
  lastActivityByWindow.delete(winId);
  actingWindows.delete(winId);
  lastOpenByWindow.delete(winId);
}
