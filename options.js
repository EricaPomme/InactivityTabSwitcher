const DEFAULTS = {
  inactivityMinutes: 5,
  titleKeyword: "",
  urlKeyword: "",
  openUrlIfMissing: "",
  onlyActIfWindowFocused: true
};

async function load() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  const cfg = { ...DEFAULTS, ...stored };
  for (const k of Object.keys(DEFAULTS)) {
    const el = document.getElementById(k);
    if (!el) continue;
    if (el.type === "checkbox") el.checked = !!cfg[k];
    else el.value = cfg[k];
  }
}
async function save() {
  const values = {};
  for (const k of Object.keys(DEFAULTS)) {
    const el = document.getElementById(k);
    if (!el) continue;
    values[k] = (el.type === "number") ? Number(el.value || 0)
             : (el.type === "checkbox") ? el.checked
             : (el.value || "");
  }
  await chrome.storage.local.set(values);
  const status = document.getElementById("status");
  if (status) { status.textContent = "Saved."; setTimeout(() => status.textContent = "", 1500); }
}

document.getElementById("save").addEventListener("click", save);
load();
