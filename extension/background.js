const DAY = 24 * 60 * 60 * 1000;
const RETRY_DELAY = 5 * 60 * 1000;
const ALLOWED_ORIGINS_KEY = "allowedOrigins";
const DEFAULT_ORIGINS = ["https://m.cmx.im"];
const INDEX_CACHE_NAME = "ichigo-emoji-index-v1";
const IMAGE_CACHE_NAME = "ichigo-emoji-images-v1";
const indexes = new Map();
const accountIndexes = new Map();
const pendingImages = new Map();
const failedImages = new Map();

function httpsUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

async function getAllowedOrigins() {
  const stored = await chrome.storage.local.get(ALLOWED_ORIGINS_KEY);
  if (!Array.isArray(stored[ALLOWED_ORIGINS_KEY])) {
    return [...DEFAULT_ORIGINS];
  }
  return stored[ALLOWED_ORIGINS_KEY]
    .map(item => httpsUrl(item)?.origin)
    .filter(Boolean);
}

async function checkMastodon(pageUrl) {
  const origin = httpsUrl(pageUrl)?.origin;
  if (!origin) return false;
  const origins = await getAllowedOrigins();
  return origins.includes(origin);
}

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get([ALLOWED_ORIGINS_KEY, "repairOriginal"]);
  const updates = {};
  if (!Array.isArray(stored[ALLOWED_ORIGINS_KEY])) {
    updates[ALLOWED_ORIGINS_KEY] = DEFAULT_ORIGINS;
  }
  if (typeof stored.repairOriginal !== "boolean") {
    updates.repairOriginal = true;
  }
  if (Object.keys(updates).length) {
    await chrome.storage.local.set(updates);
  }
});

async function loadIndex(origin) {
  const endpoint = origin + "/api/v1/custom_emojis";
  const cache = await caches.open(INDEX_CACHE_NAME);
  const cached = await cache.match(endpoint);
  if (cached && Number(cached.headers.get("x-ichigo-expires")) > Date.now()) {
    return { emojis: await cached.json(), expires: Number(cached.headers.get("x-ichigo-expires")) };
  }
  const response = await fetch(endpoint, {
    credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("Instance lookup failed");
  const emojis = Object.create(null);
  for (const item of await response.json()) {
    if (!item || typeof item.shortcode !== "string") continue;
    const original = httpsUrl(item.url)?.href;
    const still = httpsUrl(item.static_url)?.href;
    if (original || still) emojis[item.shortcode] = { original, still };
  }
  const expires = Date.now() + DAY;
  await cache.put(endpoint, new Response(JSON.stringify(emojis), {
    headers: { "x-ichigo-expires": String(expires) }
  }));
  return { emojis, expires };
}

function instanceIndex(origin) {
  const existing = indexes.get(origin);
  if (existing && existing.expires > Date.now()) return existing.promise;

  // Share the same lookup across tabs while the persisted index is read or refreshed.
  const entry = { expires: Infinity };
  entry.promise = loadIndex(origin).then(result => {
    entry.expires = result.expires;
    return result.emojis;
  }).catch(() => {
    entry.expires = Date.now() + RETRY_DELAY;
    return null;
  });
  indexes.set(origin, entry);
  return entry.promise;
}

async function loadAccountIndex(origin, username) {
  const endpoint = new URL("/api/v1/accounts/lookup", origin);
  endpoint.searchParams.set("acct", username);
  const response = await fetch(endpoint, {
    credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("Account emoji lookup failed");
  const account = await response.json();
  const emojis = Object.create(null);
  for (const item of account?.emojis || []) {
    if (!item || typeof item.shortcode !== "string") continue;
    const original = httpsUrl(item.url)?.href;
    const still = httpsUrl(item.static_url)?.href;
    if (original || still) emojis[item.shortcode] = { original, still };
  }
  return emojis;
}

function accountIndex(origin, username) {
  const key = origin + "/@" + username.toLowerCase();
  const existing = accountIndexes.get(key);
  if (existing && existing.expires > Date.now()) return existing.promise;

  const entry = { expires: Infinity };
  entry.promise = loadAccountIndex(origin, username).then(emojis => {
    entry.expires = Date.now() + DAY;
    return emojis;
  }).catch(() => {
    entry.expires = Date.now() + RETRY_DELAY;
    return null;
  });
  accountIndexes.set(key, entry);
  return entry.promise;
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function readImage(url) {
  const cache = await caches.open(IMAGE_CACHE_NAME);
  const cached = await cache.match(url);
  if (cached && Number(cached.headers.get("x-ichigo-expires")) > Date.now()) {
    const blob = await cached.blob();
    if (blob.type.startsWith("image/") && blob.size <= 8 * 1024 * 1024) {
      return blobToDataUrl(blob);
    }
  }

  const response = await fetch(url, {
    credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("Image unavailable");
  const blob = await response.blob();
  if (!blob.type.startsWith("image/") || blob.size > 8 * 1024 * 1024) {
    throw new Error("Unsupported image");
  }
  try {
    await cache.put(url, new Response(blob, {
      headers: {
        "content-type": blob.type,
        "x-ichigo-expires": String(Date.now() + DAY)
      }
    }));
  } catch {
    // Ignore cache write failures such as quota limits.
  }
  // The page's img-src policy may only allow local media and data URLs.
  return blobToDataUrl(blob);
}

async function measureCache(name) {
  if (!(await caches.has(name))) return { count: 0, bytes: 0 };
  const cache = await caches.open(name);
  const requests = await cache.keys();
  let bytes = 0;
  for (const request of requests) {
    const response = await cache.match(request);
    if (!response) continue;
    bytes += (await response.arrayBuffer()).byteLength;
  }
  return { count: requests.length, bytes };
}

async function getCacheStats() {
  const [index, image] = await Promise.all([
    measureCache(INDEX_CACHE_NAME),
    measureCache(IMAGE_CACHE_NAME)
  ]);
  return {
    index,
    image,
    totalBytes: index.bytes + image.bytes
  };
}

async function clearEmojiCache() {
  indexes.clear();
  accountIndexes.clear();
  failedImages.clear();
  await Promise.all([
    caches.delete(INDEX_CACHE_NAME),
    caches.delete(IMAGE_CACHE_NAME)
  ]);
}

async function resolveEmoji(message) {
  const origin = httpsUrl(message.origin)?.origin;
  if (origin !== message.origin || !origin || !/^\w+$/.test(message.shortcode)) return null;
  if ((await chrome.storage.local.get("repairOriginal")).repairOriginal === false) return null;

  const index = await instanceIndex(origin);
  let emoji = index && Object.hasOwn(index, message.shortcode) ? index[message.shortcode] : null;
  if (!emoji && typeof message.username === "string" && /^[^/@\s]+$/.test(message.username)) {
    const fallback = await accountIndex(origin, message.username);
    if (fallback && Object.hasOwn(fallback, message.shortcode)) emoji = fallback[message.shortcode];
  }
  if (!emoji) return null;
  const { original, still } = emoji;
  const url = message.still ? still || original : original || still;
  if (failedImages.get(url) > Date.now()) return null;
  if (!pendingImages.has(url)) {
    pendingImages.set(url, readImage(url).catch(() => {
      failedImages.set(url, Date.now() + RETRY_DELAY);
      return null;
    }).finally(() => pendingImages.delete(url)));
  }
  return pendingImages.get(url);
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === "checkMastodon") {
    checkMastodon(sender.url).then(reply, () => reply(false));
    return true;
  }
  if (message?.type === "getCacheStats") {
    getCacheStats().then(reply, () => reply(null));
    return true;
  }
  if (message?.type === "clearEmojiCache") {
    clearEmojiCache().then(() => reply(true), () => reply(false));
    return true;
  }
  if (message?.type !== "resolveEmoji") return;
  resolveEmoji(message).then(reply, () => reply(null));
  return true;
});
