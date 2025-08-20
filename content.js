// How often we’ll report activity at most (to avoid spamming messages)
const REPORT_INTERVAL_MS = 5000;
let lastReport = 0;

function reportActivity() {
  const now = Date.now();
  if (now - lastReport >= REPORT_INTERVAL_MS) {
    lastReport = now;
    chrome.runtime.sendMessage({ type: "activity", ts: now });
  }
}

// A lightweight “reasonable coverage” set of events
["pointermove", "click", "keydown", "wheel", "scroll", "focus", "visibilitychange"]
  .forEach(e => window.addEventListener(e, reportActivity, { passive: true }));

// Report once on load so the timer starts when the user first lands
reportActivity();
