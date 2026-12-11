(async () => {
  try {
    const confirmed = await chrome.runtime.sendMessage({ type: "checkMastodon" });
    if (confirmed !== true) return;
  } catch {
    return;
  }

  const selector = "img.custom-emoji";
  const pendingImage = "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>'
  );
  const placeholder = "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><text x="16" y="26" font-size="26" text-anchor="middle">🍓</text></svg>'
  );
  const handled = new WeakMap();
  let repairOriginal = true;

  const accountOrigins = new Map();

  function remoteAccount(user, host) {
    try {
      const url = new URL("https://" + host);
      if (url.host === host.toLowerCase()) {
        return { origin: url.origin, acct: user + "@" + host, username: user };
      }
    } catch {
      // Invalid handle in page markup.
    }
    return null;
  }

  function accountFromLink(link) {
    if (!link) return null;
    const url = new URL(link.href);
    if (url.protocol !== "https:") return null;
    const account = url.pathname.match(/^\/(?:deck\/|web\/)?@([^/@]+)(?:@([^/@]+))?\/?$/);
    if (account?.[2]) return remoteAccount(account[1], account[2]);
    if (account) return { origin: url.origin, username: account[1] };
    const userPath = url.pathname.match(/^\/users\/([^/]+)\/?$/);
    if (userPath) return { origin: url.origin, username: userPath[1] };
    return null;
  }

  async function lookupAccountOrigin(acct) {
    const endpoint = new URL("/api/v1/accounts/lookup", location.origin);
    endpoint.searchParams.set("acct", acct);
    const response = await fetch(endpoint, {
      credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error("Account lookup failed");
    const account = await response.json();
    const profile = new URL(account.url);
    if (account.acct?.toLowerCase() !== acct.toLowerCase() || profile.protocol !== "https:" ||
        profile.username || profile.password) throw new Error("Invalid account profile");
    return { origin: profile.origin, username: account.username || acct.split("@")[0] };
  }

  function sourceOrigin(account) {
    if (!account.acct) return { origin: account.origin, username: account.username };
    // A federated handle can use a different domain from the server hosting the account.
    if (!accountOrigins.has(account.acct)) {
      accountOrigins.set(account.acct, lookupAccountOrigin(account.acct).catch(() => {
        accountOrigins.delete(account.acct);
        return { origin: account.origin, username: account.username };
      }));
    }
    return accountOrigins.get(account.acct);
  }

  function emojiAccount(img) {
    // The enclosing name belongs to the account being displayed (including a booster).
    const accountLink = img.closest("a[data-hover-card-account][href]");
    if (accountLink) return accountFromLink(accountLink);
    const name = img.closest(".display-name, .account__header__tabs__name");
    if (name) {
      const linked = accountFromLink(name.closest("a[href]"));
      if (linked) return linked;
      const handle = name.querySelector(".display-name__account, small")?.textContent.trim();
      const match = handle?.match(/^@?([^@\s]+)@([^@\s]+)$/);
      if (match) return remoteAccount(match[1], match[2]);
    }

    // For body text, use only the author link of the nearest status, never a mention.
    const authorSelector = "a[data-main-account-link], a.status__display-name, a.detailed-status__display-name, a.quoted-status__display-name";
    const status = img.closest("article[data-id], .status, .detailed-status, .quoted-status, .status__wrapper");
    if (status) return accountFromLink(status.querySelector(authorSelector));

    // Mastodon 5 also renders the original author's name in the detail column heading,
    // or the profile owner's name in the profile column heading.
    const heading = img.closest("h1");
    if (heading) {
      const column = heading.closest("[class*='column__root'], .column");
      const post = column?.querySelector("article[data-variant='page'], .detailed-status");
      if (post) return accountFromLink(post.querySelector(authorSelector));
      if (column?.querySelector(".account__header, .public-account-header, [class*='account_header__']")) {
        const handle = column.querySelector("[class*='account_header__handleHelpButton']")?.textContent.trim();
        const match = handle?.match(/^@?([^@\s]+)@([^@\s]+)$/);
        return accountFromLink(location) || (match ? remoteAccount(match[1], match[2]) : null);
      }
    }

    const profile = img.closest(".account__header, .public-account-header, [class*='account_header__']");
    if (profile) {
      const column = profile.closest("[class*='column__root'], .column") || profile.parentElement;
      const handle = column?.querySelector("[class*='account_header__handleHelpButton']")?.textContent.trim();
      const match = handle?.match(/^@?([^@\s]+)@([^@\s]+)$/);
      return accountFromLink(location) || (match ? remoteAccount(match[1], match[2]) : null);
    }
    return null;
  }

  async function repair(img, state) {
    const account = emojiAccount(img);
    if (!account) {
      img.src = state.shown = placeholder;
      return;
    }
    const revision = state.revision;
    img.src = state.shown = pendingImage;
    const still = state.source === img.dataset.static || /\/static\//.test(state.source);
    let data;
    try {
      const target = await sourceOrigin(account);
      if (!repairOriginal || revision !== state.revision || handled.get(img) !== state || img.src !== pendingImage) return;
      data = await chrome.runtime.sendMessage({
        type: "resolveEmoji", origin: target.origin, username: target.username, shortcode: state.code, still
      });
    } catch {
      data = null;
    }
    if (!repairOriginal || revision !== state.revision || handled.get(img) !== state ||
        img.src !== pendingImage || img.alt !== ":" + state.code + ":") return;
    img.src = state.shown = typeof data === "string" && data.startsWith("data:image/") ? data : placeholder;
  }

  function onBroken(img) {
    if (!(img instanceof HTMLImageElement) || !img.matches(selector)) return;
    const code = img.alt.match(/^:(\w+):$/)?.[1];
    if (!code || !img.currentSrc || !img.complete || img.naturalWidth !== 0) return;
    const previous = handled.get(img);
    if (previous && img.src === previous.shown) {
      if (img.src !== placeholder) img.src = previous.shown = placeholder;
      return;
    }
    const state = { code, source: img.currentSrc, revision: 0 };
    handled.set(img, state);
    img.removeAttribute("srcset");
    applyMode(img, state);
  }

  function check(img) {
    const state = handled.get(img);
    if (state && img.src === state.shown && state.enabled !== repairOriginal) {
      applyMode(img, state);
      return;
    }
    if (img.complete && img.naturalWidth === 0) onBroken(img);
  }

  function applyMode(img, state) {
    state.revision++;
    state.enabled = repairOriginal;
    if (repairOriginal) void repair(img, state);
    else img.src = state.shown = placeholder;
  }

  function setMode(enabled) {
    if (enabled === repairOriginal) return;
    repairOriginal = enabled;
    for (const img of document.querySelectorAll(selector)) {
      const state = handled.get(img);
      if (!state || state.shown !== img.src || img.alt !== ":" + state.code + ":") continue;
      applyMode(img, state);
    }
  }

  let settingChanged = false;
  chrome.storage.local.onChanged.addListener(changes => {
    if (!changes.repairOriginal) return;
    settingChanged = true;
    setMode(changes.repairOriginal.newValue !== false);
  });
  const settings = await chrome.storage.local.get("repairOriginal");
  if (!settingChanged) repairOriginal = settings.repairOriginal !== false;

  // Allow Mastodon's own error handler to switch to another image first.
  document.addEventListener("error", event => {
    const img = event.target;
    if (!(img instanceof HTMLImageElement) || !img.matches(selector)) return;
    const source = img.currentSrc;
    setTimeout(() => {
      if (img.isConnected && img.currentSrc === source) onBroken(img);
    }, 0);
  }, true);
  // Detached images can finish loading before a timeline inserts them into the document.
  new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(selector)) check(node);
        else node.querySelectorAll(selector).forEach(check);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
  document.querySelectorAll(selector).forEach(check);
})();
