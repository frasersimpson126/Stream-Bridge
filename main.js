/*
 * Stream Bridge
 * Orpheon / Myspoti extension API v1 -> Eclipse Music Addon API
 *
 * The user supplies an Eclipse add-on manifest URL in the secret setting.
 * No credentials, cookies, tokens, or full URLs are written to the extension log.
 */
(function () {
  "use strict";

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------

  var ADDON_COUNT = 5;

  // Per-request timeouts. The host raises any timeout below 1000 ms to 1000 ms,
  // so nothing here goes lower than that.
  var MIN_REQUEST_MS = 1000;
  var MANIFEST_TIMEOUT_MS = 5000;
  var STATUS_TIMEOUT_MS = 2500;
  var ISRC_TIMEOUT_MS = 5000;
  var IDENTITY_TIMEOUT_MS = 5000;
  var SEARCH_TIMEOUT_MS = 4500;
  var EXPANDED_SEARCH_TIMEOUT_MS = 2500;
  var STREAM_TIMEOUT_MS = 8000;
  var PREFETCH_TIMEOUT_MS = 1500;
  var TEST_TIMEOUT_MS = 9000;

  // Whole-hook budgets. Every request inside a hook is cut to what is left of
  // its budget, so one slow add-on cannot starve the ones after it.
  // The audio-source hook has a 15 s host limit. Leave a little headroom
  // for a single pass through the configured providers.
  var AUDIO_NOW_BUDGET_MS = 14500;
  var AUDIO_AHEAD_BUDGET_MS = 14500;
  var DOWNLOAD_BUDGET_MS = 26000;     // the host stops a download hook at 30 s
  var PREFETCH_BUDGET_MS = 4000;
  var EXTRA_CANDIDATE_MIN_LEFT_MS = 6000;
  var EXTRA_PROVIDER_BUDGET_MS = 6000;
  var MAX_DOWNLOAD_CANDIDATES = 3;

  // The host allows 120 HTTP requests a minute. Stay under it ourselves so that
  // a burst of prefetching can never make the real playback lookup fail.
  var RATE_WINDOW_MS = 60000;
  var RATE_SOFT_LIMIT = 100;
  var PREFETCH_MAX_WINDOW = 50;
  var EXTRA_CANDIDATE_MAX_WINDOW = 60;

  var MANIFEST_TTL_MS = 10 * 60 * 1000;
  var MANIFEST_NEGATIVE_TTL_MS = 45 * 1000;
  var PREPARED_MAX_AGE_MS = 15 * 60 * 1000;
  var STREAM_REUSE_MS = 120 * 1000;
  var PREFETCH_MAX_TRACKS = 2;

  // Duration windows (candidate length minus requested length). Orpheon rejects
  // downloads more than 5 s shorter or 15 s longer than the song; the long side
  // is kept a little tighter here to leave a margin for metadata error.
  var DURATION_SHORT_MS = 5000;
  var DURATION_LONG_MS = 12000;
  var FUZZY_DURATION_LONG_MS = 8000;

  var TEST_QUERY = "Never Gonna Give You Up Rick Astley";

  // Some add-ons sit behind bot filters that reject unknown agents, so requests
  // present a normal browser User-Agent instead of the default
  // "Myspoti-Extension/1 (<id>)".
  var BROWSER_UA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function text(value) {
    return value === null || value === undefined ? "" : String(value).trim();
  }

  function setting(key) {
    try { return myspoti.settings.get(key); } catch (ignored) { return undefined; }
  }

  function featureAvailable(name) {
    return !!(myspoti.features && myspoti.features.indexOf(name) !== -1);
  }

  function notify(message) {
    try {
      if (myspoti.notify) myspoti.notify(text(message).slice(0, 180));
      else myspoti.log(text(message).slice(0, 180));
    } catch (ignored) {}
  }

  function hasResource(resources, name) {
    return !!(resources && typeof resources.indexOf === "function" && resources.indexOf(name) !== -1);
  }

  function encodePathSegment(value) {
    return encodeURIComponent(String(value));
  }

  function normaliseIsrc(value) {
    return text(value).toUpperCase().replace(/[\s-]/g, "");
  }

  function durationMs(track) {
    var value = Number(track && track.durationMs);
    return isFinite(value) && value > 0 ? value : 0;
  }

  function isWebAudioUrl(url) {
    return /^https?:\/\/[^\s]+$/i.test(text(url));
  }

  // ---------------------------------------------------------------------------
  // Add-on URLs
  // ---------------------------------------------------------------------------

  var addonQueryByBase = {};

  function addonBase(index) {
    var raw = text(setting("addon_" + index + "_url"));
    if (!raw || /\s/.test(raw)) return null;
    var match = raw.match(/^https:\/\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?(?:#.*)?$/i);
    if (!match || match[1].indexOf("@") !== -1) return null;
    var path = match[2] || "";
    path = path.replace(/\/manifest\.json$/i, "").replace(/\/manifest$/i, "").replace(/\/+$/, "");
    var base = "https://" + match[1] + path;
    addonQueryByBase[base] = (match[3] || "").replace(/^\?/, "");
    return base;
  }

  function addonEndpoint(base, path, params) {
    var endpointParams = {};
    if (params && typeof params === "object") {
      for (var key in params) {
        if (Object.prototype.hasOwnProperty.call(params, key)) endpointParams[key] = params[key];
      }
    }
    var query = Object.keys(endpointParams).length ? myspoti.query(endpointParams) : "";
    var tokenQuery = addonQueryByBase[base] || "";
    if (tokenQuery) query = query ? query + "&" + tokenQuery : tokenQuery;
    return base + path + (query ? "?" + query : "");
  }

  function addonEnabled(index) {
    return setting("addon_" + index + "_enabled") !== false;
  }

  function configuredAddons() {
    var list = [];
    for (var i = 1; i <= ADDON_COUNT; i += 1) {
      var base = addonBase(i);
      if (base && addonEnabled(i)) list.push({ index: i, base: base });
    }
    return list;
  }

  function copyStreamHeaders(source) {
    var output = {};
    if (!source || typeof source !== "object") return output;
    var blocked = { host: true, "content-length": true, connection: true, cookie: true, "transfer-encoding": true };
    var count = 0;
    for (var key in source) {
      if (!Object.prototype.hasOwnProperty.call(source, key) || blocked[String(key).toLowerCase()]) continue;
      if (count >= 20) break;
      var value = text(source[key]);
      if (!key || !value) continue;
      output[String(key)] = value;
      count += 1;
    }
    return output;
  }

  // ---------------------------------------------------------------------------
  // Budgets and the local request counter
  // ---------------------------------------------------------------------------

  function newBudget(ms) {
    var end = Date.now() + Math.max(0, ms);
    return { end: end, left: function () { return end - Date.now(); } };
  }

  // A child budget never outlives its parent.
  function subBudget(parent, ms) {
    return newBudget(Math.max(0, Math.min(ms, parent.left())));
  }

  // Earlier (preferred) add-ons get the larger share; the last one gets the rest.
  function providerShare(budget, remainingProviders) {
    var left = budget.left();
    if (remainingProviders <= 1) return left;
    return Math.max(3000, Math.round(left * 0.6));
  }

  function newContext(ms) {
    return { budget: newBudget(ms), notes: [] };
  }

  function newRun(addon, ctx, budget) {
    return { addon: addon, base: addon.base, ctx: ctx, budget: budget, label: "Eclipse Music", abort: false };
  }

  var requestTimes = [];

  function requestsInWindow() {
    var now = Date.now();
    while (requestTimes.length && now - requestTimes[0] > RATE_WINDOW_MS) requestTimes.shift();
    return requestTimes.length;
  }

  function canSpend(count) {
    return requestsInWindow() + count <= RATE_SOFT_LIMIT;
  }

  function spend(count) {
    var now = Date.now();
    for (var i = 0; i < count; i += 1) requestTimes.push(now);
  }

  // Returns 0 when there is no time left for a request.
  function effectiveTimeout(timeoutMs, budget) {
    var timeout = Number(timeoutMs) || MANIFEST_TIMEOUT_MS;
    if (budget) {
      var left = budget.left();
      if (left < MIN_REQUEST_MS) return 0;
      timeout = Math.min(timeout, left);
    }
    return Math.max(MIN_REQUEST_MS, Math.round(timeout));
  }

  // ---------------------------------------------------------------------------
  // Failure reasons (logged without URLs, tokens or track details)
  // ---------------------------------------------------------------------------

  function errorLabel(result) {
    if (!result) return "error";
    if (result.error === "http-error") return "http-" + (Number(result.status) || 0);
    return result.error || "error";
  }

  function note(run, why) {
    var notes = run.ctx.notes;
    if (notes.length < 40) notes.push("A" + run.addon.index + ":" + why);
  }

  function noteResult(run, stage, result) {
    note(run, stage + "-" + errorLabel(result));
    if (result && (Number(result.status) === 429 || result.error === "budget" || result.error === "rate-limit-local")) {
      run.abort = true;
    }
  }
  function logFailure(ctx, summary) {
    try {
      var detail = ctx.notes.join(", ").slice(0, 1500);
      myspoti.log("Stream Bridge: " + summary + (detail ? " [" + detail + "]" : "") + ".");
    } catch (ignored) {}
  }

  // ---------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------

  function requestHeaders() {
    return { "Accept": "application/json", "User-Agent": BROWSER_UA };
  }

  function failResult(error, status, ms) {
    return { ok: false, status: Number(status) || 0, error: error, data: null, headers: {}, ms: ms || 0 };
  }

  // Shared by myspoti.http.get and myspoti.http.all responses.
  function jsonResultFromResponse(response, ms) {
    if (!response) return failResult("no-response", 0, ms);
    if (response.error) return failResult("request-error", 0, ms);
    var status = Number(response.status) || 0;
    if (!response.ok) {
      return { ok: false, status: status, error: "http-error", data: null, headers: response.headers || {}, ms: ms || 0 };
    }
    var payload = null;
    try { payload = response.json(); } catch (parseError) { payload = null; }
    if (!payload || typeof payload !== "object") {
      return { ok: false, status: status, error: "invalid-json", data: null, headers: response.headers || {}, ms: ms || 0 };
    }
    return { ok: true, status: status || 200, error: null, data: payload, headers: response.headers || {}, ms: ms || 0 };
  }

  function requestJson(url, timeoutMs, budget, extraHeaders) {
    var timeout = effectiveTimeout(timeoutMs, budget);
    if (!timeout) return failResult("budget");
    if (!canSpend(1)) return failResult("rate-limit-local");
    spend(1);
    var headers = requestHeaders();
    if (extraHeaders) Object.keys(extraHeaders).forEach(function (key) { headers[key] = extraHeaders[key]; });
    var started = Date.now();
    try {
      var response = myspoti.http.get(url, { timeout: timeout, headers: headers });
      var result = jsonResultFromResponse(response, Date.now() - started);
      result.timeout = timeout;
      return result;
    } catch (error) {
      // Never include exception text: provider URLs can contain private tokens.
      var failed = failResult("request-error", 0, Date.now() - started);
      failed.timeout = timeout;
      return failed;
    }
  }

  // Retries only failures that can plausibly clear up on their own, and never
  // retries a timeout (that just doubles the wait) or a 429 (that hammers an
  // add-on that is already rate limiting us).
  function requestJsonRetry(url, timeoutMs, budget, attempts) {
    var result = null;
    var max = attempts || 2;
    for (var i = 0; i < max; i += 1) {
      result = requestJson(url, timeoutMs, budget);
      if (result.ok) return result;
      var status = Number(result.status) || 0;
      var transientStatus = [408, 425, 500, 502, 503, 504].indexOf(status) !== -1;
      var fastNetworkError = status === 0 && result.error === "request-error" &&
        result.timeout && result.ms < result.timeout * 0.5;
      if (!transientStatus && !fastNetworkError) break;
    }
    return result;
  }

  // Always returns one result per URL, in order.
  function httpBatchJson(urls, timeoutMs, budget) {
    function allFailed(error) {
      return urls.map(function () { return failResult(error); });
    }
    if (!urls.length) return [];
    if (!featureAvailable("http.all")) return allFailed("unsupported");
    var timeout = effectiveTimeout(timeoutMs, budget);
    if (!timeout) return allFailed("budget");
    if (!canSpend(urls.length)) return allFailed("rate-limit-local");
    spend(urls.length);
    var started = Date.now();
    try {
      var responses = myspoti.http.all(urls.map(function (url) {
        return { url: url, method: "GET", timeout: timeout, headers: requestHeaders() };
      }));
      var elapsed = Date.now() - started;
      return urls.map(function (url, index) {
        return jsonResultFromResponse(responses && responses[index], elapsed);
      });
    } catch (error) {
      return allFailed("request-error");
    }
  }

  function httpBatchJsonChunked(urls, timeoutMs, budget) {
    var out = [];
    for (var start = 0; start < urls.length; start += 4) {
      out = out.concat(httpBatchJson(urls.slice(start, start + 4), timeoutMs, budget));
    }
    return out;
  }


  // Eclipse session JWTs are read only from the secret setting. Only short-lived
  // add-on access tokens are cached, separately for each add-on ID.
  var ACCESS_TOKEN_SKEW_MS = 30000;
  var ACCESS_TOKEN_STORAGE_PREFIX = "streamBridge.eclipseAccess.";
  var AUTH_WARNING_STORAGE_KEY = "streamBridge.eclipseSessionWarning";
  var authRequiredByAddon = {};
  var accessTokenCache = {};

  function eclipseSession() {
    var value = text(setting("eclipse_session")).trim().replace(/^["']|["']$/g, "");
    value = value.replace(/^Bearer\\s+/i, "").trim().replace(/^["']|["']$/g, "");
    if (!value || value.split(".").length !== 3) return { error: "missing-or-malformed" };
    try {
      var encodedPayload = value.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      while (encodedPayload.length % 4) encodedPayload += "=";
      var payloadText = myspoti.util.base64Decode(encodedPayload);
      var payload = JSON.parse(payloadText);
      var exp = Number(payload && payload.exp);
      if (!isFinite(exp) || exp <= 0) return { error: "missing-exp" };
      var expiresAt = exp * 1000;
      if (expiresAt <= Date.now()) return { error: "expired" };
      return { token: value, expiresAt: expiresAt };
    } catch (ignored) { return { error: "malformed" }; }
  }
  function storageGet(key) { try { return myspoti.storage && myspoti.storage.get ? myspoti.storage.get(key) : null; } catch (ignored) { return null; } }
  function storageSet(key, value) { try { if (myspoti.storage && myspoti.storage.set) myspoti.storage.set(key, value); } catch (ignored) {} }
  function clearAccessToken(addonId) {
    delete accessTokenCache[addonId];
    try { if (myspoti.storage && myspoti.storage.remove) myspoti.storage.remove(ACCESS_TOKEN_STORAGE_PREFIX + addonId); } catch (ignored) {}
  }
  function sessionErrorMessage(session) {
    if (session && session.error === "expired") return "Eclipse session expired; paste a fresh session token.";
    if (!text(setting("eclipse_session"))) return "Eclipse session token is not configured.";
    return "Eclipse session token is malformed or has no valid expiry.";
  }
  function warnSessionExpiry(session) {
    if (!session || !session.expiresAt || session.expiresAt - Date.now() > 259200000) return;
    var last = Number(storageGet(AUTH_WARNING_STORAGE_KEY)) || 0;
    if (Date.now() - last < 86400000) return;
    storageSet(AUTH_WARNING_STORAGE_KEY, Date.now());
    notify("Eclipse session expires within 3 days. Paste a renewed session token soon.");
  }
  function validCachedAccessToken(addonId) {
    var cached = accessTokenCache[addonId] || storageGet(ACCESS_TOKEN_STORAGE_PREFIX + addonId);
    if (!cached || !cached.token || Number(cached.expiresAt) <= Date.now() + ACCESS_TOKEN_SKEW_MS) {
      clearAccessToken(addonId); return null;
    }
    accessTokenCache[addonId] = cached; return cached;
  }
  function mintAccessToken(addonId, forceRefresh, budget) {
    if (!addonId) return { ok: false, error: "Add-on ID is missing.", status: 0 };
    if (!forceRefresh) {
      var cached = validCachedAccessToken(addonId);
      if (cached) return { ok: true, token: cached.token, expiresAt: cached.expiresAt };
    }
    var session = eclipseSession();
    if (!session.token) return { ok: false, error: sessionErrorMessage(session), status: 0 };
    warnSessionExpiry(session);
    if (!canSpend(1)) return { ok: false, error: "Local request limit reached.", status: 0 };
    var tokenTimeout = effectiveTimeout(TEST_TIMEOUT_MS, budget);
    if (!tokenTimeout) return { ok: false, error: "Request budget exhausted before token request.", status: 0 };
    spend(1);
    var response;
    try {
      response = myspoti.http.request({
        url: "https://api.eclipsemusic.app/api/addon-access/token?addon=" + encodeURIComponent(addonId),
        method: "POST", timeout: tokenTimeout,
        headers: { "Accept": "application/json", "Authorization": "Bearer " + session.token }
      });
    } catch (ignored) { return { ok: false, error: "Eclipse token endpoint network request failed.", status: 0 }; }
    var status = Number(response && response.status) || 0;
    if (!response || !response.ok) {
      if (status === 401) return { ok: false, error: "Eclipse session invalid or expired.", status: status };
      if (status === 403) return { ok: false, error: "Eclipse refused an add-on token for " + addonId + ".", status: status };
      return { ok: false, error: status ? "Eclipse token endpoint HTTP " + status + "." : "Eclipse token endpoint network request failed.", status: status };
    }
    var data = null;
    try { data = response.json(); } catch (ignoredParse) {}
    var token = text(data && data.token);
    var expiresAt = Number(data && data.expiresAt) * 1000;
    if (!expiresAt && Number(data && data.expiresIn) > 0) expiresAt = Date.now() + Number(data && data.expiresIn) * 1000;
    if (!token || !isFinite(expiresAt) || expiresAt <= Date.now() + ACCESS_TOKEN_SKEW_MS)
      return { ok: false, error: "Eclipse token endpoint returned an invalid access token.", status: status };
    var entry = { token: token, expiresAt: expiresAt };
    accessTokenCache[addonId] = entry;
    storageSet(ACCESS_TOKEN_STORAGE_PREFIX + addonId, entry);
    return { ok: true, token: token, expiresAt: expiresAt };
  }
  function requestAddonJson(run, url, timeoutMs, budget) {
    var addonId = run && run.addonId;
    if (!addonId) return failResult("missing-addon-id");
    var cached = validCachedAccessToken(addonId);
    var useAuth = !!authRequiredByAddon[addonId] || !!cached;
    if (!useAuth) {
      var first = requestJson(url, timeoutMs, budget);
      if (first.status !== 401 && first.status !== 403) return first;
      authRequiredByAddon[addonId] = true;
    }
    var access = mintAccessToken(addonId, false, budget);
    if (!access.ok) return failResult("auth-" + access.error, access.status);
    var headers = { "X-Eclipse-Access": access.token, "X-Client-Platform": text(setting("eclipse_client_platform")) || "web" };
    var retried = requestJson(url, timeoutMs, budget, headers);
    if (retried.status !== 401 && retried.status !== 403) return retried;
    clearAccessToken(addonId);
    var refreshed = mintAccessToken(addonId, true, budget);
    if (!refreshed.ok) return failResult("auth-" + refreshed.error, refreshed.status);
    headers["X-Eclipse-Access"] = refreshed.token;
    var finalResult = requestJson(url, timeoutMs, budget, headers);
    if (finalResult.status === 403) return failResult("addon-access-rejected", 403, finalResult.ms);
    if (finalResult.status === 401) return failResult("addon-access-rejected", 401, finalResult.ms);
    return finalResult;
  }
  function requestAddonJsonRetry(run, url, timeoutMs, budget, attempts) {
    var result = null, max = attempts || 2;
    for (var i = 0; i < max; i += 1) {
      result = requestAddonJson(run, url, timeoutMs, budget);
      if (result.ok) return result;
      var status = Number(result.status) || 0;
      var transientStatus = [408, 425, 500, 502, 503, 504].indexOf(status) !== -1;
      var fastNetworkError = status === 0 && result.error === "request-error" && result.timeout && result.ms < result.timeout * 0.5;
      if (!transientStatus && !fastNetworkError) break;
    }
    return result;
  }
  function addonAuthError(result) {
    var error = text(result && result.error);
    return error.indexOf("auth-") === 0 ? error.slice(5) : "";
  }

  // ---------------------------------------------------------------------------
  // Manifests (cached)
  // ---------------------------------------------------------------------------

  var manifestCache = {};

  function validateManifest(manifest) {
    if (!manifest || !manifest.id || !Array.isArray(manifest.resources)) {
      return { manifest: null, error: "invalid-manifest" };
    }
    if (!hasResource(manifest.resources, "stream")) {
      return { manifest: null, error: "missing-stream-resource" };
    }
    if (!hasResource(manifest.resources, "search") &&
        !hasResource(manifest.resources, "resolve") &&
        !hasResource(manifest.resources, "isrc")) {
      return { manifest: null, error: "missing-lookup-resource" };
    }
    return { manifest: manifest, error: null };
  }

  function manifestInfoFromResult(result) {
    if (!result || !result.ok) {
      return { manifest: null, error: (result && result.error) || "request-error", status: (result && result.status) || 0 };
    }
    var checked = validateManifest(result.data);
    return { manifest: checked.manifest, error: checked.error, status: result.status };
  }

  // Budget and local rate-limit failures say nothing about the add-on, so they
  // are never cached.
  function cacheManifestInfo(base, result, info) {
    if (result && (result.error === "budget" || result.error === "rate-limit-local" || result.error === "unsupported")) return;
    manifestCache[base] = { t: Date.now(), info: info };
  }

  function cachedManifestInfo(base) {
    var entry = manifestCache[base];
    if (!entry) return null;
    var ttl = entry.info.manifest ? MANIFEST_TTL_MS : MANIFEST_NEGATIVE_TTL_MS;
    return Date.now() - entry.t < ttl ? entry.info : null;
  }

  // options: { fresh, timeout, attempts }
  function inspectManifest(base, budget, options) {
    options = options || {};
    if (!options.fresh) {
      var cached = cachedManifestInfo(base);
      if (cached) return cached;
    }
    var result = requestJsonRetry(addonEndpoint(base, "/manifest.json"),
      options.timeout || MANIFEST_TIMEOUT_MS, budget, options.attempts || 2);
    var info = manifestInfoFromResult(result);
    cacheManifestInfo(base, result, info);
    return info;
  }

  function connectionFailure(label, result) {
    var error = result && result.error || "request-error";
    var status = Number(result && result.status) || 0;
    if (error === "invalid-json") return label + " returned invalid JSON" + (status ? " (HTTP " + status + ")" : "");
    if (error === "invalid-manifest") return "manifest JSON is missing required fields" + (status ? " (HTTP " + status + ")" : "");
    if (error === "missing-stream-resource") return "manifest is missing the stream resource";
    if (error === "missing-lookup-resource") return "manifest needs search, resolve or isrc resource";
    if (error === "addon-access-rejected") return "Add-on rejected access (possible plan or region restriction)" + (status ? " (HTTP " + status + ")" : "");
    if (error === "http-error") return label + " HTTP " + (status || "error");
    if (error === "no-response") return label + " returned no response";
    return label + " request failed (network/timeout)";
  }

  // ---------------------------------------------------------------------------
  // Track matching
  // ---------------------------------------------------------------------------

  function artistName(track) {
    if (text(track && track.artist)) return text(track.artist);
    var artists = track && track.artists;
    if (!Array.isArray(artists)) return "";
    var names = [];
    for (var i = 0; i < artists.length; i += 1) {
      var item = artists[i];
      var name = typeof item === "string" ? item : text(item && (item.name || item.title));
      if (name) names.push(name);
    }
    return names.join(", ");
  }

  function normalize(value) {
    return text(value).toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // "A, B" and "A feat. B" are separate artists. "&", "and" and "/" are not
  // split, because they appear inside real names (Simon & Garfunkel, AC/DC).
  var ARTIST_SPLIT = /\s*(?:,|;|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+)\s*/i;

  function artistItemName(item) {
    if (typeof item === "string") return item;
    return text(item && (item.name || item.artist || item.title));
  }

  function artistNames(value) {
    var raw = [];
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i += 1) raw.push(artistItemName(value[i]));
    } else if (value && typeof value === "object") {
      raw.push(artistItemName(value));
    } else {
      raw.push(text(value));
    }
    var names = [];
    for (var j = 0; j < raw.length; j += 1) {
      var parts = text(raw[j]).split(ARTIST_SPLIT);
      for (var k = 0; k < parts.length; k += 1) {
        var name = normalize(parts[k]);
        if (name) names.push(name);
      }
    }
    return names;
  }

  function uniqueNames(names) {
    return names.filter(function (name, index, all) { return all.indexOf(name) === index; });
  }

  function candidateArtists(candidate) {
    if (!candidate) return [];
    return uniqueNames(artistNames(candidate.artists).concat(artistNames(candidate.artist)));
  }

  function requestedArtists(track) {
    return uniqueNames(artistNames(track && track.artists).concat(artistNames(track && track.artist)));
  }

  function artistMatches(track, candidate) {
    var wanted = requestedArtists(track);
    var found = candidateArtists(candidate);
    if (!wanted.length || !found.length) return false;
    for (var i = 0; i < wanted.length; i += 1) {
      if (found.indexOf(wanted[i]) >= 0) return true;
    }
    return false;  }

  function cleanArtistForMatch(value) {
    return normalize(value).replace(/\b(?:feat|ft|featuring)\b.*$/, "").replace(/^the /, "").trim();
  }

  // Whole-name comparison only. (Prefix matching used to let "Eagles" match
  // "Eagles of Death Metal".)
  function cleanedArtistMatches(track, candidate) {
    var wanted = requestedArtists(track).map(cleanArtistForMatch).filter(function (v) { return !!v; });
    var found = candidateArtists(candidate).map(cleanArtistForMatch).filter(function (v) { return !!v; });
    for (var i = 0; i < wanted.length; i += 1) {
      if (found.indexOf(wanted[i]) >= 0) return true;
    }
    return false;
  }

  function cleanTitleForMatch(value) {
    var raw = text(value)
      // "(feat. X)" / "[ft. X]"
      .replace(/[\(\[]\s*(?:feat|ft|featuring)\b[^\)\]]*[\)\]]/ig, " ")
      // "Title feat. X - Remastered": drop the credit but stop at a " - " suffix
      .replace(/\s(?:feat|ft|featuring)\.?\s.*?(?=\s[-\u2013\u2014]\s|$)/i, " ");
    return normalize(raw)
      .replace(/\b(?:19|20)\d{2}\s+(?:digital\s+)?remaster(?:ed)?(?:\s+version)?\b/g, " ")
      .replace(/\bdigital\s+remaster(?:ed)?(?:\s+(?:19|20)\d{2})?(?:\s+version)?\b/g, " ")
      .replace(/\bremaster(?:ed)?(?:\s+(?:19|20)\d{2})?(?:\s+version)?\b/g, " ")
      .replace(/\b(?:radio edit|single version|album version|explicit|clean version|official audio|lyrics)\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // Words that make a different recording. They are never stripped, and fuzzy
  // matching requires both titles to carry the same set.
  var VERSION_MARKERS = /\b(?:live|acoustic|instrumental|karaoke|remix|demo|cover|tribute|slowed|reverb|sped up|nightcore|8d|a cappella|acapella|unplugged|orchestral|stripped|rehearsal)\b/g;

  function versionMarkers(cleanTitle) {
    var found = String(cleanTitle || "").match(VERSION_MARKERS) || [];
    return found.slice().sort().join("|");
  }

  function candidateTitle(candidate) {
    return candidate && (candidate.title || candidate.name);
  }

  function candidateAlbum(candidate) {
    var album = candidate && candidate.album;
    if (album && typeof album === "object") album = album.name || album.title;
    return normalize(album);
  }

  // Some add-ons report seconds, some milliseconds.
  function candidateDurationMs(candidate) {
    var duration = Number(candidate && (candidate.durationMs || candidate.duration_ms || 0)) || 0;
    if (!duration) {
      var raw = Number(candidate && candidate.duration) || 0;
      if (raw > 0) duration = raw > 10000 ? raw : raw * 1000;
    }
    return duration;
  }

  // Candidate length minus requested length, or null when either is unknown.
  function durationDelta(track, candidate) {
    var wanted = durationMs(track);
    var found = candidateDurationMs(candidate);
    return wanted > 0 && found > 0 ? found - wanted : null;
  }

  function durationAcceptable(track, candidate, longMs) {
    var delta = durationDelta(track, candidate);
    if (delta === null) return true;
    return delta >= -DURATION_SHORT_MS && delta <= (longMs || DURATION_LONG_MS);
  }

  function candidateIsCached(candidate) {
    if (!candidate) return false;
    var info = text(candidate.infotext);
    return !!candidate.cached || /cached|cache hit/i.test(info) || !!candidate.infohash;
  }

  function validCandidate(item) {
    return !!item && item.id !== null && item.id !== undefined && text(item.id) !== "";
  }

  // Cached results first, then the closest length, then the add-on's own order.
  function pickBest(track, items, accepts) {
    var best = null;
    var bestRank = Infinity;
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      if (!validCandidate(item) || !accepts(track, item)) continue;
      var delta = durationDelta(track, item);
      var rank = (candidateIsCached(item) ? 0 : 1) * 1000000 +
        (delta === null ? DURATION_SHORT_MS : Math.abs(delta));
      if (rank < bestRank) { best = item; bestRank = rank; }
    }
    return best;
  }

  function acceptsIsrc(track, item) {
    var wanted = normaliseIsrc(track && track.isrc);
    return !!wanted && normaliseIsrc(item.isrc) === wanted;
  }

  function acceptsArtistTitle(track, item) {
    var wanted = normalize(track && track.title);
    if (!wanted || wanted !== normalize(candidateTitle(item))) return false;
    return artistMatches(track, item) && durationAcceptable(track, item);
  }

  function acceptsCleaned(track, item) {
    var wanted = cleanTitleForMatch(track && track.title);
    if (!wanted || wanted !== cleanTitleForMatch(candidateTitle(item))) return false;
    return cleanedArtistMatches(track, item) && durationAcceptable(track, item);
  }

  function chooseIsrcCandidate(track, items) {
    return pickBest(track, items, acceptsIsrc);
  }

  function chooseArtistTitleCandidate(track, items) {
    return pickBest(track, items, acceptsArtistTitle);
  }

  function chooseCleanedCandidate(track, items) {
    return pickBest(track, items, acceptsCleaned);
  }

  function selectFromSearch(track, items) {
    return chooseIsrcCandidate(track, items) ||
      chooseArtistTitleCandidate(track, items) ||
      chooseCleanedCandidate(track, items);
  }

  function tokenSimilarity(a, b) {
    var left = normalize(a).split(" ").filter(function (v) { return !!v; });
    var right = normalize(b).split(" ").filter(function (v) { return !!v; });
    if (!left.length || !right.length) return 0;
    var common = 0;
    for (var i = 0; i < left.length; i += 1) {
      if (right.indexOf(left[i]) >= 0) common += 1;
    }
    return common / Math.max(left.length, right.length);
  }

  function cleanedArtistSimilarity(track, candidate) {
    var wanted = requestedArtists(track).map(cleanArtistForMatch).filter(function (v) { return !!v; });
    var found = candidateArtists(candidate).map(cleanArtistForMatch).filter(function (v) { return !!v; });
    var best = 0;
    for (var i = 0; i < wanted.length; i += 1) {
      for (var j = 0; j < found.length; j += 1) {
        if (wanted[i] === found[j]) return 1;
        best = Math.max(best, tokenSimilarity(wanted[i], found[j]));
      }
    }
    return best;
  }

  // Search-only fallback: needs stronger evidence than the exact paths.
  function chooseExpandedCandidate(track, items) {
    var wantedTitle = cleanTitleForMatch(track && track.title);
    var wantedAlbum = normalize(track && track.album && (track.album.name || track.album));
    var wantedMarkers = versionMarkers(wantedTitle);
    var matches = [];
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      if (!validCandidate(item)) continue;
      var foundTitle = cleanTitleForMatch(candidateTitle(item));
      var titleScore = tokenSimilarity(wantedTitle, foundTitle);
      var exactTitle = !!wantedTitle && wantedTitle === foundTitle;
      if (!exactTitle && titleScore < 0.82) continue;
      if (versionMarkers(foundTitle) !== wantedMarkers) continue;
      var artistScore = cleanedArtistSimilarity(track, item);
      if (artistScore < 0.60) continue;
      var delta = durationDelta(track, item);
      // A fuzzy title also needs a known, close duration.
      if (!exactTitle && (delta === null || delta < -DURATION_SHORT_MS || delta > FUZZY_DURATION_LONG_MS)) continue;
      if (!durationAcceptable(track, item)) continue;
      matches.push({
        item: item,
        albumScore: wantedAlbum && candidateAlbum(item) === wantedAlbum ? 1 : 0,
        titleScore: titleScore,
        artistScore: artistScore,
        durationDelta: delta === null ? 999999999 : Math.abs(delta)
      });
    }
    matches.sort(function (a, b) {
      if (a.albumScore !== b.albumScore) return b.albumScore - a.albumScore;
      if (a.titleScore !== b.titleScore) return b.titleScore - a.titleScore;
      if (a.artistScore !== b.artistScore) return b.artistScore - a.artistScore;
      if (a.durationDelta !== b.durationDelta) return a.durationDelta - b.durationDelta;
      return (candidateIsCached(b.item) ? 1 : 0) - (candidateIsCached(a.item) ? 1 : 0);
    });
    return matches.length ? matches[0].item : null;
  }

  function expandedSearchQueries(track) {
    var artist = cleanArtistForMatch(track && (track.artist || (track.artists && track.artists[0])));
    var title = cleanTitleForMatch(track && track.title);
    var queries = [];
    if (artist && title) queries.push(artist + " " + title);
    if (title) queries.push(title);
    if (artist) queries.push(artist);
    return queries.filter(function (query, index, all) {
      return !!query && all.indexOf(query) === index;
    });
  }

  // Add-on versions have returned the same catalogue list under different
  // envelope keys. Unwrap only known container shapes; never treat metadata
  // objects as track candidates.
  function trackArrays(data) {
    if (!data || typeof data !== "object") return [];
    if (Array.isArray(data)) return data;
    var current = data;
    for (var depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
      if (Array.isArray(current.tracks)) return current.tracks;
      if (Array.isArray(current.results)) return current.results;
      if (Array.isArray(current.items)) return current.items;
      if (Array.isArray(current.data)) return current.data;
      if (current.data && typeof current.data === "object") current = current.data;
      else break;
    }
    return [];
  }

  // ---------------------------------------------------------------------------
  // Upcoming-queue prefetch
  // ---------------------------------------------------------------------------

  var preparedQueueMatches = {};

  function queueTrack(item) {
    if (!item || !item.uri) return null;
    var title = text(item.title || item.name);
    var artists = Array.isArray(item.artists) ? item.artists : [];
    var names = artists.map(function (a) { return text(a && (a.name || a)); }).filter(function (v) { return !!v; });
    var artist = text(item.artist) || (names.length ? names[0] : "");
    if (!title || !artist) return null;
    if (!names.length) names = [artist];
    return {
      uri: text(item.uri), title: title, artist: artist, artists: names,
      durationMs: Number(item.durationMs) || 0, isrc: text(item.isrc), album: item.album || ""
    };
  }

  // Looks up the next one or two songs on the preferred add-ons and warms their
  // stream endpoints. Best effort: it stays small and quiet so it can never use
  // up the request budget that real playback needs.
  function prepareUpcomingQueue(nextItems) {    if (!featureAvailable("http.all")) return;
    var raw = Array.isArray(nextItems) ? nextItems : [];
    var tracks = [];
    var seen = {};
    for (var i = 0; i < raw.length && tracks.length < PREFETCH_MAX_TRACKS; i += 1) {
      var t = queueTrack(raw[i]);
      if (!t || seen[t.uri]) continue;
      seen[t.uri] = true;
      tracks.push(t);
    }
    var previous = preparedQueueMatches;
    preparedQueueMatches = {};
    tracks.forEach(function (track) {
      if (previous[track.uri]) preparedQueueMatches[track.uri] = previous[track.uri];
    });
    var pending = tracks.filter(function (track) { return !preparedQueueMatches[track.uri]; });
    if (!pending.length || requestsInWindow() > PREFETCH_MAX_WINDOW) return;

    var budget = newBudget(PREFETCH_BUDGET_MS);
    var addons = configuredAddons();
    for (var ai = 0; ai < addons.length && pending.length && budget.left() >= 2000; ai += 1) {
      var addon = addons[ai];
      var info = inspectManifest(addon.base, budget, { attempts: 1 });
      if (!info.manifest || !hasResource(info.manifest.resources, "search")) continue;
      var prefetchRun = { addon: addon, base: addon.base, addonId: text(setting("addon_" + addon.index + "_id")) || text(info.manifest.id) };
      var responses = pending.map(function (track) {
        return requestAddonJson(prefetchRun,
          addonEndpoint(addon.base, "/search", { q: track.artist + " " + track.title, limit: 10, type: "track" }),
          PREFETCH_TIMEOUT_MS, budget);
      });
      var matched = [];
      var remain = [];
      for (var j = 0; j < pending.length; j += 1) {
        var response = responses[j];
        // The add-on itself failed: leave the song to the normal lookup at play
        // time instead of spending more requests on lower-priority add-ons.
        if (!response || !response.ok) continue;
        var candidate = selectFromSearch(pending[j], trackArrays(response.data));
        if (!candidate) { remain.push(pending[j]); continue; }
        var entry = { addonIndex: addon.index, id: text(candidate.id), candidate: candidate, stream: null, t: Date.now() };
        preparedQueueMatches[pending[j].uri] = entry;
        matched.push(entry);
      }
      pending = remain;

      var needStream = matched.filter(function (entry) { return !text(entry.candidate.streamURL); });
      var streamResponses = needStream.map(function (entry) {
        return requestAddonJson(prefetchRun,
          addonEndpoint(addon.base, "/stream/" + encodePathSegment(entry.id)),
          PREFETCH_TIMEOUT_MS, budget);
      });
      needStream.forEach(function (entry, k) {
        if (streamResponses[k] && streamResponses[k].ok) {
          entry.stream = streamResponses[k].data;
          entry.t = Date.now();
        }
      });
    }
  }

  function takePreparedQueueMatch(track, addon) {
    var uri = text(track && track.uri);
    var entry = uri && preparedQueueMatches[uri];
    if (!entry) return null;
    if (Date.now() - entry.t > PREPARED_MAX_AGE_MS) { delete preparedQueueMatches[uri]; return null; }
    if (entry.addonIndex !== addon.index) return null;
    delete preparedQueueMatches[uri];
    return entry;
  }

  // ---------------------------------------------------------------------------
  // Audio / download answers
  // ---------------------------------------------------------------------------

  function mimeFor(format, codec, container) {
    var value = text(container || format || codec).toLowerCase();
    if (value === "mp3") return "audio/mpeg";
    if (value === "flac") return "audio/flac";
    if (value === "aac" || value === "he-aac") return "audio/aac";
    if (value === "m4a" || value === "mp4" || value === "fmp4" || value === "alac") return "audio/mp4";
    if (value === "wav") return "audio/wav";
    if (value === "ogg" || value === "opus" || value === "vorbis") return "audio/ogg";
    return "";
  }

  function fetchDashFlacManifest(stream, forPlayback, run) {
    if (!stream || (forPlayback && !featureAvailable("audio.manifest")) ||
        text(stream.manifest).toLowerCase() !== "dash") return null;
    var codec = text(stream.codec || stream.format).toLowerCase();
    var container = text(stream.container).toLowerCase();
    if (codec !== "flac" || container !== "fmp4" || !isWebAudioUrl(stream.url)) return null;
    var timeout = effectiveTimeout(STREAM_TIMEOUT_MS, run && run.budget);
    if (!timeout) { if (run) note(run, "download-dash-budget"); return null; }
    if (!canSpend(1)) { if (run) note(run, "download-dash-rate-limit"); return null; }
    spend(1);
    try {
      var options = { timeout: timeout };
      var headers = copyStreamHeaders(stream.headers);
      if (Object.keys(headers).length) options.headers = headers;
      var response = myspoti.http.get(text(stream.url), options);
      if (!response || !response.ok || typeof response.body !== "string") {
        if (run) note(run, "download-dash-http-" + (Number(response && response.status) || 0));
        return null;
      }
      var mpd = response.body;
      if (!mpd || mpd.length > 1024 * 1024) { if (run) note(run, "download-dash-empty-or-large"); return null; }
      if (!/<SegmentTemplate\b/i.test(mpd) || !/<SegmentTimeline\b/i.test(mpd) ||
          mpd.indexOf("$Number$") < 0) { if (run) note(run, "download-dash-template-unsupported"); return null; }
      var template = mpd.match(/<SegmentTemplate\b[^>]*>/i);
      if (!template) { if (run) note(run, "download-dash-template-missing"); return null; }
      var init = template[0].match(/initialization=["']([^"']+)["']/i);
      var media = template[0].match(/media=["']([^"']+)["']/i);
      if (!init || !media || !/^https:\/\//i.test(init[1]) || !/^https:\/\//i.test(media[1])) {
        if (run) note(run, "download-dash-segment-url-invalid");
        return null;
      }
      if (!myspoti.util || typeof myspoti.util.base64Encode !== "function") {
        if (run) note(run, "download-dash-base64-unavailable");
        return null;
      }
      return myspoti.util.base64Encode(mpd);
    } catch (ignored) {
      if (run) note(run, "download-dash-request-error");
      return null;
    }
  }

  function audioAnswer(requested, stream, fallbackFormat, run) {
    if (!stream) return null;
    var manifestType = text(stream.manifest).toLowerCase();
    if (manifestType === "dash") {
      var encodedManifest = fetchDashFlacManifest(stream, true, run);
      if (!encodedManifest) return null;
      var dashAnswer = { manifest: encodedManifest, mimeType: "audio/flac" };
      var dashDuration = durationMs(requested);
      if (dashDuration > 0) dashAnswer.durationMs = Math.round(dashDuration);
      var dashHeaders = copyStreamHeaders(stream.headers);
      if (Object.keys(dashHeaders).length) dashAnswer.headers = dashHeaders;
      return dashAnswer;
    }
    if (!isWebAudioUrl(stream.url) || /\.(m3u8|mpd)(?:[?#]|$)/i.test(text(stream.url))) return null;
    if (manifestType && manifestType !== "none") return null;

    var answer = { url: text(stream.url) };
    var headers = copyStreamHeaders(stream.headers);
    if (Object.keys(headers).length) answer.headers = headers;
    if (text(stream.mimeType)) answer.mimeType = text(stream.mimeType);
    var length = durationMs(requested);
    if (!length && Number(stream.duration) > 0) length = Number(stream.duration) * 1000;
    if (length > 0) answer.durationMs = Math.round(length);

    var format = text(stream.format || fallbackFormat).toLowerCase();
    var container = text(stream.container || format).toLowerCase();
    var codec = text(stream.codec).toLowerCase();
    if (!codec && (format === "mp3" || format === "flac" || format === "aac")) codec = format;
    var mimeType = mimeFor(format, codec, container);
    if (mimeType && !answer.mimeType) answer.mimeType = mimeType;
    if (/^(flac|aac|he-aac|alac|mp3|opus|vorbis|eac3_joc)$/.test(codec)) answer.codec = codec;
    var bitDepth = Number(stream.bitDepth);
    if (isFinite(bitDepth) && bitDepth >= 8 && bitDepth <= 32) answer.bitDepth = bitDepth;
    var sampleRate = Number(stream.sampleRate);
    if (isFinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 768000) answer.sampleRate = sampleRate;

    if (stream.expiresInMs !== undefined && featureAvailable("audio.expires")) {
      var suppliedExpiry = Number(stream.expiresInMs);
      if (isFinite(suppliedExpiry)) answer.expiresInMs = Math.max(0, Math.round(suppliedExpiry));
    } else if (stream.expiresAt !== undefined && featureAvailable("audio.expires")) {
      var expiry = Number(stream.expiresAt);
      if (isFinite(expiry) && expiry > 0) {
        var expiryMs = expiry < 1000000000000 ? expiry * 1000 : expiry;
        var remaining = expiryMs - Date.now();
        if (remaining <= 0) return null;
        answer.expiresInMs = Math.round(remaining);
      }
    }

    if (!answer.codec || (!answer.bitDepth && !answer.sampleRate)) {
      var quality = text(stream.quality);
      var label = (run && run.label) || "Eclipse Music";
      if (quality) label += " \u00b7 " + quality;
      else if (format) label += " \u00b7 " + format.toUpperCase();
      answer.source = label.slice(0, 80);
    }
    return answer;
  }

  function resolvedMatchLabel(run) {
    return run && run.downloadMatchMethod ? run.downloadMatchMethod : "matched";
  }

  function downloadAnswer(track, stream, fallbackFormat, isrcMatched, run) {
    if (!stream) { if (run) note(run, "download-stream-object-missing"); return null; }
    var provider = ((run && run.label) || "Eclipse Music").slice(0, 40);
    var manifestType = text(stream.manifest).toLowerCase();
    if (manifestType === "dash") {
      var dashCodec = text(stream.codec || stream.format).toLowerCase();
      var dashContainer = text(stream.container).toLowerCase();
      if (dashCodec !== "flac" || dashContainer !== "fmp4") {
        if (run) note(run, "download-dash-unsupported-" + (dashCodec || "no-codec") + "-" + (dashContainer || "no-container"));
        return null;
      }
      if (!isWebAudioUrl(stream.url)) { if (run) note(run, "download-dash-url-invalid"); return null; }
      var encodedManifest = fetchDashFlacManifest(stream, false, run);
      if (!encodedManifest) return null;
      var dashFile = { format: "dash-flac", manifest: encodedManifest, provider: provider };
      var dashHeaders = copyStreamHeaders(stream.headers);
      if (Object.keys(dashHeaders).length) dashFile.headers = dashHeaders;
      if (isrcMatched) dashFile.isrcMatched = true;
      if (run) note(run, "download-source-ready-" + (resolvedMatchLabel(run) || "matched") + "-dash-flac");
      return dashFile;
    }
    if (!text(stream.url)) { if (run) note(run, "download-url-missing"); return null; }
    if (!isWebAudioUrl(stream.url)) { if (run) note(run, "download-url-not-http"); return null; }
    if (/\.(m3u8|mpd)(?:[?#]|$)/i.test(text(stream.url))) { if (run) note(run, "download-url-is-manifest"); return null; }
    if (manifestType && manifestType !== "none") { if (run) note(run, "download-manifest-type-" + manifestType.replace(/[^a-z0-9_-]/g, "").slice(0, 24)); return null; }

    var rawFormat = text(stream.format || fallbackFormat).toLowerCase();
    var format = rawFormat;
    if (format === "mp4" || format === "aac" || format === "alac") format = "m4a";
    if (format !== "flac" && format !== "m4a" && format !== "mp3") {
      if (run) note(run, "download-unsupported-format-" + (rawFormat || "missing"));
      return null;
    }
    var file = { url: text(stream.url), format: format, provider: provider };
    var headers = copyStreamHeaders(stream.headers);
    if (Object.keys(headers).length) file.headers = headers;
    var bitDepth = Number(stream.bitDepth);
    if (isFinite(bitDepth) && bitDepth >= 8 && bitDepth <= 32) file.bitDepth = bitDepth;
    var sampleRate = Number(stream.sampleRate);
    if (isFinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 768000) file.sampleRate = sampleRate;
    var sizeHint = Number(stream.sizeHint || stream.size);
    if (isFinite(sizeHint) && sizeHint > 0) file.sizeHint = Math.round(sizeHint);
    if (isrcMatched) file.isrcMatched = true;
    if (run) note(run, "download-source-ready-" + (resolvedMatchLabel(run) || "matched") + "-" + format);
    return file;
  }

  // The requested quality decides which kind of file goes first. Within a kind
  // the add-on order stays as the user set it. "small" prefers files that need
  // no re-encoding on the phone; the other levels prefer lossless.
  function fileRank(file, quality) {
    var lossless = file.format === "flac" || file.format === "dash-flac";
    if (quality === "small") return lossless ? 1 : 0;
    if (!lossless) return 2;
    if (quality === "hi-res") {
      return (Number(file.bitDepth) > 16 || Number(file.sampleRate) > 48000) ? 0 : 1;
    }
    return 0;
  }

  function orderDownloadFiles(files, quality) {
    var seen = {};
    var unique = [];
    files.forEach(function (file) {      var key = file.url || file.manifest;
      if (!key || seen[key]) return;
      seen[key] = true;
      unique.push(file);
    });
    return unique
      .map(function (file, index) { return { file: file, index: index, rank: fileRank(file, quality) }; })
      .sort(function (a, b) { return a.rank - b.rank || a.index - b.index; })
      .map(function (entry) { return entry.file; });
  }

  // ---------------------------------------------------------------------------
  // Resolving a track on one add-on
  // ---------------------------------------------------------------------------

  function resolveByIsrc(run, requested, manifest) {
    var isrc = normaliseIsrc(requested.isrc);
    if (!isrc || !hasResource(manifest.resources, "isrc")) return null;
    var result = requestAddonJson(run, addonEndpoint(run.base, "/resolve-isrc", { isrc: isrc }), ISRC_TIMEOUT_MS, run.budget);
    if (!result.ok) { noteResult(run, "isrc", result); return null; }
    var id = text(result.data.trackId || result.data.id);
    if (!id) { note(run, "isrc-miss"); return null; }
    return { id: id, isrc: isrc };
  }

  function resolveByIdentity(run, requested, manifest) {
    if (!hasResource(manifest.resources, "resolve")) return null;
    var url = addonEndpoint(run.base, "/resolve", {
      isrc: normaliseIsrc(requested.isrc) || undefined,
      title: text(requested.title),
      artist: artistName(requested),
      durationMs: durationMs(requested) || undefined,
      quality: "Max",
      exactQuality: false,
      hideExplicit: false,
      coverQuality: 1024
    });
    var result = requestAddonJson(run, url, IDENTITY_TIMEOUT_MS, run.budget);
    if (!result.ok) { noteResult(run, "identity", result); return null; }
    var item = result.data.item;
    if (!item || !text(item.id)) { note(run, "identity-miss"); return null; }
    if (item.type && item.type !== "track") { note(run, "identity-not-track"); return null; }

    var wantedIsrc = normaliseIsrc(requested.isrc);
    // Eclipse specifies that a supplied ISRC is the sole identity key.
    if (wantedIsrc) {
      if (wantedIsrc === normaliseIsrc(item.isrc)) return item;
      note(run, "identity-isrc-mismatch");
      return null;
    }
    var titleOk = !!normalize(requested.title) && (
      normalize(requested.title) === normalize(candidateTitle(item)) ||
      cleanTitleForMatch(requested.title) === cleanTitleForMatch(candidateTitle(item)));
    var artistOk = artistMatches(requested, item) || cleanedArtistMatches(requested, item);
    if (!titleOk || !artistOk || !durationAcceptable(requested, item)) {
      note(run, "identity-mismatch");
      return null;
    }
    return item;
  }

  function resolveBySearch(run, requested) {
    var query = (artistName(requested) + " " + text(requested.title)).trim();
    if (!query) return null;
    var first = requestAddonJsonRetry(run, addonEndpoint(run.base, "/search", { q: query, limit: 10, type: "track" }),
      SEARCH_TIMEOUT_MS, run.budget, 2);
    if (!first.ok) { noteResult(run, "search", first); return null; }
    var items = trackArrays(first.data);
    var match = selectFromSearch(requested, items);
    if (match) return match;

    var expanded = expandedSearchQueries(requested);
    var combined = items.slice(0);
    var known = {};
    items.forEach(function (item) { if (validCandidate(item)) known[text(item.id)] = true; });
    for (var i = 0; i < expanded.length && i < 3; i += 1) {
      if (normalize(expanded[i]) === normalize(query)) continue;
      if (run.budget.left() < 2000) break;
      var extra = requestAddonJson(run, addonEndpoint(run.base, "/search", { q: expanded[i], limit: 10, type: "track" }),
        EXPANDED_SEARCH_TIMEOUT_MS, run.budget);
      if (Number(extra.status) === 429 || extra.error === "budget" || extra.error === "rate-limit-local") {
        noteResult(run, "search-expanded", extra);
        break;
      }
      if (!extra.ok) continue;
      var more = trackArrays(extra.data);
      for (var j = 0; j < more.length; j += 1) {
        if (!validCandidate(more[j]) || known[text(more[j].id)]) continue;
        known[text(more[j].id)] = true;
        combined.push(more[j]);
      }
      match = selectFromSearch(requested, combined) || chooseExpandedCandidate(requested, combined);
      if (match) return match;
    }
    note(run, "no-match");
    return null;
  }

  // The provider's exact resolvers run before any search-based guessing.
  function resolveTrack(run, track, manifest) {
    var resolved = null;
    if (!run.abort && normaliseIsrc(track.isrc) && hasResource(manifest.resources, "isrc")) {
      resolved = resolveByIsrc(run, track, manifest);
      if (resolved) run.downloadMatchMethod = "isrc";
    }
    if (!resolved && !run.abort && hasResource(manifest.resources, "resolve")) {
      resolved = resolveByIdentity(run, track, manifest);
      if (resolved) run.downloadMatchMethod = "identity";
    }
    if (!resolved && !run.abort && hasResource(manifest.resources, "search")) {
      resolved = resolveBySearch(run, track);
      if (resolved) run.downloadMatchMethod = "search";
    }
    return resolved;
  }

  function fetchStream(run, trackId) {
    var url = addonEndpoint(run.base, "/stream/" + encodePathSegment(trackId));
    var result = requestAddonJsonRetry(run, url, STREAM_TIMEOUT_MS, run.budget, 2);
    if (!result.ok) { noteResult(run, "stream", result); return null; }
    return result.data;
  }

  // A direct streamURL on the matched item wins; then a stream fetched ahead of
  // time (if still fresh); then a stream request.
  function streamForResolved(run, resolved, prefetchedStream) {
    if (text(resolved.streamURL)) {
      return {
        url: resolved.streamURL, format: resolved.format, headers: resolved.headers,
        codec: resolved.codec, container: resolved.container, mimeType: resolved.mimeType,
        expiresAt: resolved.expiresAt, expiresInMs: resolved.expiresInMs,
        bitDepth: resolved.bitDepth, sampleRate: resolved.sampleRate, sizeHint: resolved.sizeHint
      };
    }
    if (prefetchedStream) return prefetchedStream;
    if (!text(resolved.id)) { note(run, "no-stream"); return null; }
    return fetchStream(run, resolved.id);
  }

  function readyManifest(run) {
    var info = inspectManifest(run.base, run.budget);
    if (!info.manifest) {
      note(run, "manifest-" + errorLabel({ error: info.error, status: info.status }));
      return null;
    }
    run.label = text(info.manifest.name).slice(0, 40) || "Eclipse Music";
    run.addonId = text(setting("addon_" + run.addon.index + "_id")) || text(info.manifest.id);
    return info.manifest;
  }

  function resolveWithAddon(run, track) {
    var manifest = readyManifest(run);
    if (!manifest) return null;

    var prepared = takePreparedQueueMatch(track, run.addon);
    if (prepared) {
      var fresh = prepared.stream && Date.now() - prepared.t < STREAM_REUSE_MS ? prepared.stream : null;
      var preparedStream = streamForResolved(run, prepared.candidate, fresh);
      var preparedAnswer = audioAnswer(track, preparedStream, prepared.candidate && prepared.candidate.format, run);
      if (preparedAnswer) return preparedAnswer;
      // The prefetched match did not work out: fall through to the normal lookup.
      note(run, "prepared-failed");
    }

    var resolved = resolveTrack(run, track, manifest);
    if (!resolved) return null;
    var stream = streamForResolved(run, resolved, null);
    var answer = audioAnswer(track, stream, resolved.format, run);
    if (!answer && stream) note(run, "stream-unusable");
    return answer;
  }

  function resolveDownloadWithAddon(run, track) {
    var manifest = readyManifest(run);
    if (!manifest) return null;
    var resolved = resolveTrack(run, track, manifest);
    if (!resolved) return null;
    var matchedByIsrc = !!(normaliseIsrc(track.isrc) &&
      normaliseIsrc(resolved.isrc) === normaliseIsrc(track.isrc));
    var stream = streamForResolved(run, resolved, null);
    if (!stream) note(run, "download-stream-endpoint-empty");
    var file = downloadAnswer(track, stream, resolved.format, matchedByIsrc, run);
    if (!file && stream) note(run, "download-source-rejected");
    return file ? [file] : null;
  }

  // ---------------------------------------------------------------------------
  // Settings page: "Test add-on" buttons
  // ---------------------------------------------------------------------------

  function testAddon(index) {
    var base = addonBase(index);
    if (!base) { notify("Add-on " + index + ": enter a valid HTTPS manifest URL first."); return; }
    var info = inspectManifest(base, null, { fresh: true, timeout: TEST_TIMEOUT_MS, attempts: 3 });
    var manifest = info.manifest;
    if (!manifest) {
      notify("Add-on " + index + ": " + connectionFailure("manifest", info) + ".");
      return;
    }
    var name = text(manifest.name) || ("Add-on " + index);
    var addonId = text(setting("addon_" + index + "_id")) || text(manifest.id);
    var testRun = { addonId: addonId, base: base, addon: { index: index } };
    if (text(setting("eclipse_session"))) {
      var tokenCheck = mintAccessToken(addonId, false, null);
      if (!tokenCheck.ok) { notify(name + ": manifest OK, but token step failed: " + tokenCheck.error); return; }
      authRequiredByAddon[addonId] = true;
    }

    // If the add-on advertises /resolve, test that route directly. Do not hide
    // a resolver failure behind a second /search failure: playback tries
    // /resolve first as well, so its status is the useful diagnostic.
    if (hasResource(manifest.resources, "resolve")) {
      var resolved = requestAddonJsonRetry(testRun, addonEndpoint(base, "/resolve", {
        isrc: "QM24S2003584",
        title: "I'm God",
        artist: "Clams Casino",
        durationMs: 277000,
        quality: "Max",
        exactQuality: false,
        hideExplicit: false,
        coverQuality: 1024
      }), TEST_TIMEOUT_MS, null, 1);
      if (resolved && resolved.ok) {
        var item = resolved.data && resolved.data.item;
        notify(name + ": resolve endpoint responded" +
          (item && text(item.id) ? " (track matched)." : " (no match for test track)."));
        return;
      }
      notify(name + ": manifest OK, but " + (addonAuthError(resolved) || connectionFailure("resolve", resolved)) +
        " (resolve endpoint)." +
        (hasResource(manifest.resources, "search") ? " Search is not being used as a substitute." : ""));
      return;
    }

    if (!hasResource(manifest.resources, "search")) {
      notify(name + ": manifest is valid; no search or resolve resource to test.");
      return;
    }
    var result = requestAddonJsonRetry(testRun, addonEndpoint(base, "/search", {
      q: TEST_QUERY, limit: 5, type: "track"
    }), TEST_TIMEOUT_MS, null, 3);
    if (!result || !result.ok) {
      notify(name + ": manifest OK, but " + (addonAuthError(result) || connectionFailure("search", result)) + " (search endpoint).");
      return;
    }
    notify(name + ": connection test passed (" + trackArrays(result.data).length + " tracks returned).");
  }

  // ---------------------------------------------------------------------------
  // Hooks
  // ---------------------------------------------------------------------------

  // Reports whether any configured add-on answers. Cached manifests answer
  // instantly; the rest are probed in parallel inside the host's 5 s budget.
  myspoti.provide("status", function () {
    var addons = configuredAddons();
    if (!addons.length) {
      return { live: false, detail: "Add at least one enabled HTTPS Eclipse add-on URL in Stream Bridge settings." };
    }
    var uncached = [];
    for (var i = 0; i < addons.length; i += 1) {
      var cached = cachedManifestInfo(addons[i].base);
      if (cached && cached.manifest) return { live: true };
      uncached.push(addons[i]);
    }
    var budget = newBudget(4200);
    var probed = 0;
    if (featureAvailable("http.all")) {
      for (var start = 0; start < uncached.length && budget.left() >= MIN_REQUEST_MS; start += 4) {
        var group = uncached.slice(start, start + 4);
        var results = httpBatchJson(group.map(function (addon) {
          return addonEndpoint(addon.base, "/manifest.json");
        }), STATUS_TIMEOUT_MS, budget);
        var live = false;
        for (var g = 0; g < group.length; g += 1) {
          var info = manifestInfoFromResult(results[g]);
          cacheManifestInfo(group[g].base, results[g], info);
          if (results[g] && results[g].error !== "budget" && results[g].error !== "rate-limit-local") probed += 1;
          if (info.manifest) live = true;
        }
        if (live) return { live: true };
      }
    } else {
      for (var s = 0; s < uncached.length && budget.left() >= MIN_REQUEST_MS; s += 1) {
        var single = inspectManifest(uncached[s].base, budget, { fresh: true, timeout: STATUS_TIMEOUT_MS, attempts: 1 });
        if (single.manifest) return { live: true };
        if (single.error !== "budget" && single.error !== "rate-limit-local") probed += 1;
      }
    }    // Nothing could be probed (no time or request budget): that proves nothing,
    // so give no answer and the extension stays in use.
    if (!probed) return null;
    return { live: false, detail: "No configured Eclipse add-on is responding. Test each add-on in settings." };
  });

  myspoti.provide("download-source", function (track) {
    try {
      if (!track || !text(track.title) || !artistName(track)) return null;
      var addons = configuredAddons();
      if (!addons.length) return null;
      var ctx = newContext(DOWNLOAD_BUDGET_MS);
      var files = [];
      for (var i = 0; i < addons.length; i += 1) {
        var left = ctx.budget.left();
        if (left < 2000) { ctx.notes.push("budget"); break; }
        if (files.length) {
          // Extra candidates are a bonus: only while time and requests allow.
          if (files.length >= MAX_DOWNLOAD_CANDIDATES || left < EXTRA_CANDIDATE_MIN_LEFT_MS ||
              requestsInWindow() > EXTRA_CANDIDATE_MAX_WINDOW) break;
        }
        var share = files.length ? Math.min(left, EXTRA_PROVIDER_BUDGET_MS) : providerShare(ctx.budget, addons.length - i);
        var run = newRun(addons[i], ctx, subBudget(ctx.budget, share));
        var got = resolveDownloadWithAddon(run, track);
        if (got && got.length) files = files.concat(got);
      }
      if (!files.length) {
        logFailure(ctx, "no add-on could provide a download");
        return null;
      }
      logFailure(ctx, "download source handed to host");
      return orderDownloadFiles(files, text(track.quality).toLowerCase());
    } catch (error) {
      try { myspoti.log("Stream Bridge: configured add-ons could not provide a download."); } catch (ignored) {}
      return null;
    }
  });

  myspoti.provide("audio-source", function (track) {
    try {
      if (!track || !text(track.title) || !artistName(track)) return null;
      var addons = configuredAddons();
      if (!addons.length) return null;
      var ctx = newContext(track.ahead ? AUDIO_AHEAD_BUDGET_MS : AUDIO_NOW_BUDGET_MS);
      for (var i = 0; i < addons.length; i += 1) {
        if (ctx.budget.left() < 1500) { ctx.notes.push("budget"); break; }
        var share = providerShare(ctx.budget, addons.length - i);
        var run = newRun(addons[i], ctx, subBudget(ctx.budget, share));
        var answer = resolveWithAddon(run, track);
        if (answer) return answer;
      }
      logFailure(ctx, "no add-on could resolve this track");
      return null;
    } catch (error) {
      try { myspoti.log("Stream Bridge: all configured add-ons failed to resolve this track."); } catch (ignored) {}
      return null;
    }
  });

  // Both listeners are guarded: a host without the "queue" event, or a manifest
  // without the matching action, must not stop the extension from loading.
  try {
    myspoti.on("queue", function (event) {
      try { prepareUpcomingQueue(event && event.next); } catch (ignored) {}
    });
  } catch (ignored) {
    try { myspoti.log("Stream Bridge: queue prefetch is not available in this app."); } catch (ignoredLog) {}
  }

  try {
    myspoti.on("setting", function (event) {
      if (!event) return;
      var key = text(event.key);
      if (event.pressed) {
        var test = key.match(/^addon_(\d+)_test$/);
        var index = test ? Number(test[1]) : 0;
        if (index >= 1 && index <= ADDON_COUNT) {
          try { testAddon(index); } catch (ignored) { notify("Add-on " + index + ": the test could not run."); }
        } else if (key === "eclipse_session_test") {
          var addons = configuredAddons();
          if (!addons.length) { notify("Add an enabled add-on before checking the Eclipse session."); return; }
          var info = inspectManifest(addons[0].base, null, { fresh: true, timeout: TEST_TIMEOUT_MS, attempts: 1 });
          if (!info.manifest) { notify("Eclipse session check: " + connectionFailure("manifest", info) + "."); return; }
          var id = text(setting("addon_" + addons[0].index + "_id")) || text(info.manifest.id);
          var checked = mintAccessToken(id, true, null);
          notify(checked.ok ? "Eclipse session valid; access token obtained for " + id + "." : "Eclipse session check failed: " + checked.error);
        }
        return;
      }
      // A changed URL or switch: forget what was cached for the old value.
      if (/^addon_\d+_(?:url|enabled|id)$/.test(key)) {
        manifestCache = {};
        preparedQueueMatches = {};
        authRequiredByAddon = {};
      }
      if (key === "eclipse_session" || key === "eclipse_client_platform") {
        accessTokenCache = {};
        authRequiredByAddon = {};
      }
remove unreachable branch    });
  } catch (ignored) {
    try { myspoti.log("Stream Bridge: settings events are not available in this app."); } catch (ignoredLog) {}
  }
}());