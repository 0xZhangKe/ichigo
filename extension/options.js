const repair = document.querySelector("#repair");
const status = document.querySelector("#status");
const instanceForm = document.querySelector("#instance-form");
const originInput = document.querySelector("#origin");
const instanceStatus = document.querySelector("#instance-status");
const instanceList = document.querySelector("#instance-list");
const cacheSize = document.querySelector("#cache-size");
const cacheDetail = document.querySelector("#cache-detail");
const cacheStatus = document.querySelector("#cache-status");
const refreshCacheBtn = document.querySelector("#refresh-cache");
const clearCacheBtn = document.querySelector("#clear-cache");
const ALLOWED_ORIGINS_KEY = "allowedOrigins";
const DEFAULT_ORIGINS = ["https://m.cmx.im"];

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function loadCacheStats(showStatus = false) {
  refreshCacheBtn.disabled = true;
  if (showStatus) cacheStatus.textContent = "";
  try {
    const stats = await chrome.runtime.sendMessage({ type: "getCacheStats" });
    if (!stats) throw new Error("Failed to read cache stats");
    cacheSize.textContent = formatBytes(stats.totalBytes);
    cacheDetail.textContent =
      `Emoji 列表：${formatBytes(stats.index.bytes)}（${stats.index.count} 项） · ` +
      `Emoji 图片：${formatBytes(stats.image.bytes)}（${stats.image.count} 项）`;
    if (showStatus) cacheStatus.textContent = "已更新缓存大小";
  } catch {
    cacheSize.textContent = "读取失败";
    cacheDetail.textContent = "";
    if (showStatus) cacheStatus.textContent = "无法读取缓存大小，请重试";
  } finally {
    refreshCacheBtn.disabled = false;
  }
}

function validOrigin(value) {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : "https://" + trimmed;
  try {
    const url = new URL(normalized);
    if (url.protocol !== "https:" || url.username || url.password || !url.hostname) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function normalizeOrigins(list) {
  const source = Array.isArray(list) ? list : DEFAULT_ORIGINS;
  return [...new Set(source.map(item => validOrigin(String(item))).filter(Boolean))];
}

function renderInstances(list) {
  instanceList.replaceChildren();
  const entries = normalizeOrigins(list);

  if (!entries.length) {
    const empty = document.createElement("li");
    empty.textContent = "暂无已添加的实例（当前不会在任何页面启用）";
    empty.className = "empty";
    instanceList.append(empty);
    return;
  }

  for (const origin of entries) {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = origin;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "删除";
    remove.addEventListener("click", () => removeInstanceOrigin(origin));
    item.append(label, remove);
    instanceList.append(item);
  }
}

async function loadInstances() {
  const stored = await chrome.storage.local.get(ALLOWED_ORIGINS_KEY);
  const origins = normalizeOrigins(stored[ALLOWED_ORIGINS_KEY]);
  if (!Array.isArray(stored[ALLOWED_ORIGINS_KEY])) {
    await chrome.storage.local.set({ [ALLOWED_ORIGINS_KEY]: origins });
  }
  renderInstances(origins);
}

async function removeInstanceOrigin(origin) {
  try {
    const stored = await chrome.storage.local.get(ALLOWED_ORIGINS_KEY);
    const next = normalizeOrigins(stored[ALLOWED_ORIGINS_KEY]).filter(item => item !== origin);
    await chrome.storage.local.set({ [ALLOWED_ORIGINS_KEY]: next });
    renderInstances(next);
    instanceStatus.textContent = "已删除";
  } catch {
    instanceStatus.textContent = "删除失败，请重试";
  }
}

async function load() {
  const { repairOriginal } = await chrome.storage.local.get("repairOriginal");
  repair.checked = repairOriginal !== false;
  repair.disabled = false;
}
chrome.storage.local.onChanged.addListener(changes => {
  if (changes.repairOriginal) repair.checked = changes.repairOriginal.newValue !== false;
  if (changes[ALLOWED_ORIGINS_KEY]) renderInstances(changes[ALLOWED_ORIGINS_KEY].newValue);
});
repair.addEventListener("change", async () => {
  repair.disabled = true;
  try {
    await chrome.storage.local.set({ repairOriginal: repair.checked });
    status.textContent = "设置已保存";
  } catch {
    repair.checked = !repair.checked;
    status.textContent = "保存失败，请重试";
  } finally {
    repair.disabled = false;
  }
});

instanceForm.addEventListener("submit", async event => {
  event.preventDefault();
  const origin = validOrigin(originInput.value);
  if (!origin) {
    instanceStatus.textContent = "请输入有效的 HTTPS 实例地址（如 m.cmx.im 或 https://m.cmx.im）";
    return;
  }

  try {
    const stored = await chrome.storage.local.get(ALLOWED_ORIGINS_KEY);
    const current = normalizeOrigins(stored[ALLOWED_ORIGINS_KEY]);
    if (current.includes(origin)) {
      instanceStatus.textContent = "该实例已在列表中";
      return;
    }
    const next = [...current, origin];
    await chrome.storage.local.set({ [ALLOWED_ORIGINS_KEY]: next });
    renderInstances(next);
    originInput.value = "";
    instanceStatus.textContent = "已添加";
  } catch {
    instanceStatus.textContent = "保存失败，请重试";
  }
});

Promise.all([load(), loadInstances(), loadCacheStats()]).catch(() => {
  status.textContent = "无法读取设置，请刷新页面重试";
});

refreshCacheBtn.addEventListener("click", () => {
  void loadCacheStats(true);
});

clearCacheBtn.addEventListener("click", async () => {
  clearCacheBtn.disabled = true;
  refreshCacheBtn.disabled = true;
  try {
    const cleared = await chrome.runtime.sendMessage({ type: "clearEmojiCache" });
    if (cleared !== true) throw new Error("Failed to clear cache");
    await loadCacheStats(false);
    cacheStatus.textContent = "缓存已清理";
  } catch {
    cacheStatus.textContent = "清理失败，请重试";
  } finally {
    clearCacheBtn.disabled = false;
    refreshCacheBtn.disabled = false;
  }
});
