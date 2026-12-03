/*
 * Stream Bridge
 * Orpheon / Myspoti extension API v1 -> Eclipse Music Addon API
 *
 * The user supplies an Eclipse add-on manifest URL in the secret setting.
 * No credentials, cookies, tokens, or full URLs are written to the extension log.
 */
(function () {
  "use strict";

  var ADDON_COUNT = 3;
  var REQUEST_TIMEOUT_MS = 9000;
  var MANIFEST_TIMEOUT_MS = 6000;
  var STREAM_TIMEOUT_MS = 10000;
  var TEST_QUERY = "Never Gonna Give You Up Rick Astley";

  function text(value) {
    return value === null || value === undefined ? "" : String(value).trim();
  }

  function setting(key) {
    try { return myspoti.settings.get(key); } catch (ignored) { return undefined; }
  }

  var addonQueryByBase = {};
  var addonQualityByBase = {};

  function qualityOptionValue(option) {
    if (typeof option === "string" || typeof option === "number") return text(option);
    if (!option || typeof option !== "object") return "";
    return text(option.value || option.id || option.key || option.name || option.label);
  }

  function qualityRank(value) {
    var quality = text(value).toUpperCase().replace(/[\\s-]+/g, "_");
    if (quality === "MAX" || quality === "HI_RES_LOSSLESS" || quality === "HIRES_LOSSLESS") return 1000;
    if (quality === "HIRES" || quality === "HI_RES" || quality.indexOf("HIRES") === 0) return 900;
    if (quality === "LOSSLESS" || quality.indexOf("LOSSLESS") === 0) return 800;
    if (quality === "HIGH" || quality.indexOf("HIGH") === 0) return 600;
    if (quality === "MEDIUM") return 400;
    if (quality === "LOW" || quality.indexOf("LOW") === 0) return 100;
    var numeric = quality.match(/\\d+(?:\\.\\d+)?/);
    return numeric ? Number(numeric[0]) : -1;
  }

  function declaredAddonQuality(manifest) {
    var settings = manifest && Array.isArray(manifest.settings) ? manifest.settings : [];
    for (var i = 0; i < settings.length; i += 1) {
      var item = settings[i];
      if (!item || text(item.key).toLowerCase() !== "quality") continue;
      var options = Array.isArray(item.options) ? item.options : [];
      if (!options.length) return text(item.default) || null;
      var selected = "";
      var bestRank = -1;
      for (var j = 0; j < options.length; j += 1) {
        var value = qualityOptionValue(options[j]);
        var rank = qualityRank(value);
        if (value && rank > bestRank) {
          selected = value;
          bestRank = rank;
        }
      }
      // For custom provider labels, assume the first declared option is highest.
      return selected || qualityOptionValue(options[0]) || text(item.default) || null;
    }
    return null;
  }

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
    var quality = addonQualityByBase[base];
    if (quality && path !== "/manifest.json" && path !== "/manifest") {
      // Add quality explicitly rather than relying on the host query helper
      // to preserve dynamically-added provider parameters.
      var qualityPair = "quality=" + encodeURIComponent(quality);
      query = query ? query + "&" + qualityPair : qualityPair;
    }
    var tokenQuery = addonQueryByBase[base] || "";
    if (tokenQuery) query = query ? query + "&" + tokenQuery : tokenQuery;
    return base + path + (query ? "?" + query : "");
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

  function notify(message) {
    try {
      if (myspoti.notify) myspoti.notify(text(message).slice(0, 180));
      else myspoti.log(text(message).slice(0, 180));
    } catch (ignored) {}
  }

  function hasResource(resources, name) {
    return resources && typeof resources.indexOf === "function" && resources.indexOf(name) !== -1;
  }

  function requestJson(url, timeoutMs) {
    try {
      var response = myspoti.http.get(url, { timeout: timeoutMs || REQUEST_TIMEOUT_MS, headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36" } });
      if (!response) {
        return { ok: false, status: 0, error: "no-response", data: null, headers: {} };
      }
      if (!response.ok) {
        return { ok: false, status: Number(response.status) || 0, error: "http-error", data: null, headers: response.headers || {} };
      }
      var payload;
      try { payload = response.json(); }
      catch (parseError) {
        return { ok: false, status: Number(response.status) || 0, error: "invalid-json", data: null, headers: response.headers || {} };
      }
      if (!payload || typeof payload !== "object") {
        return { ok: false, status: Number(response.status) || 0, error: "invalid-json", data: null, headers: response.headers || {} };
      }
      return { ok: true, status: Number(response.status) || 200, error: null, data: payload, headers: response.headers || {} };
    } catch (error) {
      // Never include exception text: provider URLs can contain private tokens.
      return { ok: false, status: 0, error: "request-error", data: null, headers: {} };
    }
  }

  function inspectManifest(base) {
    addonQualityByBase[base] = null;
    var result = requestJson(addonEndpoint(base, "/manifest.json"), MANIFEST_TIMEOUT_MS);
    if (!result.ok) return { manifest: null, error: result.error || "request-error", status: result.status || 0 };
    var manifest = result.data;
    addonQualityByBase[base] = declaredAddonQuality(manifest);
    if (!manifest || !manifest.id || !Array.isArray(manifest.resources)) {
      return { manifest: null, error: "invalid-manifest", status: result.status };
    }
    if (!hasResource(manifest.resources, "stream")) {
      return { manifest: null, error: "missing-stream-resource", status: result.status };
    }
    if (!hasResource(manifest.resources, "search") &&
        !hasResource(manifest.resources, "resolve") &&
        !hasResource(manifest.resources, "isrc")) {
      return { manifest: null, error: "missing-lookup-resource", status: result.status };
    }
    return { manifest: manifest, error: null, status: result.status };
  }

  function getManifest(base) {
    return inspectManifest(base).manifest;
  }

  function connectionFailure(label, result) {
    var error = result && result.error || "request-error";
    var status = Number(result && result.status) || 0;
    if (error === "invalid-json") return label + " returned invalid JSON" + (status ? " (HTTP " + status + ")" : "") + ".";
    if (error === "invalid-manifest") return "manifest JSON is missing required fields" + (status ? " (HTTP " + status + ")" : "") + ".";
    if (error === "missing-stream-resource") return "manifest is missing the stream resource.";
    if (error === "missing-lookup-resource") return "manifest needs search, resolve or isrc resource.";
    if (error === "http-error") return label + " HTTP " + (status || "error") + ".";
    if (error === "no-response") return label + " returned no response.";
    return label + " request failed (network/timeout).";
  }


  function requestJsonRetry(url, timeoutMs, attempts) {
    var result={ok:false,status:0,data:null};
    for(var i=0;i<(attempts||2);i++){result=requestJson(url,timeoutMs);if(result.ok)return result;
      if([0,408,425,429,500,502,503,504].indexOf(Number(result.status)||0)<0)break;}
    return result;
  }
  function trackArrays(data) {
    if(!data||typeof data!=="object")return [];if(Array.isArray(data))return data;var c=data;
    for(var d=0;d<4&&c&&typeof c==="object";d++){if(Array.isArray(c.tracks))return c.tracks;
      if(Array.isArray(c.results))return c.results;if(Array.isArray(c.items))return c.items;
      if(Array.isArray(c.data))return c.data;if(c.data&&typeof c.data==="object")c=c.data;else break;}
    return [];
  }
  function httpBatchJson(urls,timeout) {
    if(!urls.length||!featureAvailable("http.all"))return [];
    try{return myspoti.http.all(urls.map(function(u){return {url:u,method:"GET",timeout:timeout};})).map(function(r){
      if(!r||r.error||r.status!==200)return {status:r&&r.status||0,data:null};
      try{return {status:r.status,data:r.json()};}catch(e){return {status:r.status,data:null};}});}catch(e){return [];}
  }
  function queueTrack(item) {
    if(!item||!item.uri)return null;var title=text(item.title||item.name),artists=Array.isArray(item.artists)?item.artists:[];
    var names=artists.map(function(a){return text(a&&(a.name||a));}).filter(function(v){return !!v;});
    var artist=text(item.artist)||(names.length?names[0]:"");if(!title||!artist)return null;if(!names.length)names=[artist];
    return {uri:text(item.uri),title:title,artist:artist,artists:names,durationMs:Number(item.durationMs)||0,isrc:text(item.isrc),album:item.album||""};
  }
  function prepareUpcomingQueue(nextItems) {
    if(!featureAvailable("http.all"))return;var raw=Array.isArray(nextItems)?nextItems:[],tracks=[],seen={};
    for(var i=0;i<raw.length&&tracks.length<5;i++){var t=queueTrack(raw[i]);if(!t||seen[t.uri])continue;seen[t.uri]=true;tracks.push(t);}
    preparedQueueMatches={};var pending=tracks.slice(0),addons=configuredAddons();
    for(var ai=0;ai<addons.length&&pending.length;ai++){var addon=addons[ai],manifest=getManifest(addon.base);
      if(!manifest||!hasResource(manifest.resources,"search"))continue;
      var urls=pending.map(function(t){return addonEndpoint(addon.base,"/search",{q:t.artist+" "+t.title,limit:10,type:"track"});}),responses=[];
      for(var st=0;st<urls.length;st+=4)responses=responses.concat(httpBatchJson(urls.slice(st,st+4),450));
      var matched=[],remain=[];
      for(var j=0;j<pending.length;j++){var items=responses[j]&&responses[j].status===200?trackArrays(responses[j].data):[];
        var c=chooseIsrcCandidate(pending[j],items)||chooseArtistTitleCandidate(pending[j],items)||chooseCleanedCandidate(pending[j],items);
        if(!c){remain.push(pending[j]);continue;}
        var entry={addonIndex:addon.index,id:String(c.id),isrcMatched:!!(pending[j].isrc&&text(c.isrc).toUpperCase()===text(pending[j].isrc).toUpperCase()),candidate:c};
        preparedQueueMatches[pending[j].uri]=entry;matched.push(entry);}
      pending=remain;var streamUrls=matched.map(function(x){return addonEndpoint(addon.base,"/stream/"+encodePathSegment(x.id));});
      for(var k=0;k<streamUrls.length;k+=4)httpBatchJson(streamUrls.slice(k,k+4),450);
    }
  }
  function takePreparedQueueMatch(track,addon) {
    var uri=text(track&&track.uri),match=uri&&preparedQueueMatches[uri];
    if(!match||match.addonIndex!==addon.index)return null;delete preparedQueueMatches[uri];return match;
  }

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

  function cleanText(value) { return text(value); }
  
  function normalize(value) {
    return cleanText(value).toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  
  function artistNames(value) {
    var values = [];
    if (Array.isArray(value)) {
      values = value.map(function (artist) {
        return cleanText(artist && (artist.name || artist.artist || artist));
      });
    } else if (value && typeof value === 'object') {
      values = [cleanText(value.name || value.artist)];
    } else {
      values = [cleanText(value)];
    }
    return values.map(normalize).filter(function (name) { return !!name; });
  }
  
  function candidateArtists(candidate) {
    if (!candidate) return [];
    var names = artistNames(candidate.artists);
    names = names.concat(artistNames(candidate.artist));
    return names.filter(function (name, index, all) { return all.indexOf(name) === index; });
  }
  
  function requestedArtists(track) {
    var names = artistNames(track && track.artists);
    names = names.concat(artistNames(track && track.artist));
    return names.filter(function (name, index, all) { return all.indexOf(name) === index; });
  }
  
  function artistMatches(track, candidate) {
    var wanted = requestedArtists(track);
    var found = candidateArtists(candidate);
    if (!wanted.length || !found.length) return false;
    for (var i = 0; i < wanted.length; i++) {
      if (found.indexOf(wanted[i]) >= 0) return true;
    }
    return false;
  }
  
  function sameRecording(track, candidate) {
    if (!candidate || candidate.id == null || cleanText(candidate.id) === '') return false;
    var requestedIsrc = cleanText(track.isrc).toUpperCase();
    var candidateIsrc = cleanText(candidate.isrc).toUpperCase();
    if (requestedIsrc && candidateIsrc) return requestedIsrc === candidateIsrc;
  
    if (normalize(track.title) !== normalize(candidate.title)) return false;
    if (!artistMatches(track, candidate)) return false;
  
    var wantedDuration = Number(track.durationMs || 0);
    var foundDuration = Number(candidate.durationMs || candidate.duration_ms || 0);
    if (!foundDuration && Number(candidate.duration || 0)) foundDuration = Number(candidate.duration) * 1000;
    if (wantedDuration > 0 && foundDuration > 0 &&
        Math.abs(wantedDuration - foundDuration) > 10000) return false;
    return true;
  }
  
  function candidateIsCached(candidate) {
    if (!candidate) return false;
    var text = cleanText(candidate.infotext);
    return !!candidate.cached || /cached|cache hit/i.test(text) || !!candidate.infohash;
  }
  
  function chooseIsrcCandidate(track, items) {
    var wantedIsrc = normaliseIsrc(track && track.isrc);
    if (!wantedIsrc) return null;
    var matches = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item && item.id && normaliseIsrc(item.isrc) === wantedIsrc) {
        matches.push(item);
      }
    }
    for (var j = 0; j < matches.length; j++) {
      if (candidateIsCached(matches[j])) return matches[j];
    }
    return matches.length ? matches[0] : null;
  }
  
  function sameArtistAndTitle(track, candidate) {
    if (!candidate || candidate.id == null || cleanText(candidate.id) === '') return false;
    var wantedTitle = normalize(track.title);
    var foundTitle = normalize(candidate.title || candidate.name);
    if (!wantedTitle || wantedTitle !== foundTitle) return false;
    return artistMatches(track, candidate);
  }
  
  function chooseArtistTitleCandidate(track, items) {
    var matches = [];
    for (var i = 0; i < items.length; i++) {
      if (sameArtistAndTitle(track, items[i])) matches.push(items[i]);
    }
    for (var j = 0; j < matches.length; j++) {
      if (candidateIsCached(matches[j])) return matches[j];
    }
    return matches.length ? matches[0] : null;
  }
  
  function cleanTitleForMatch(value) {
    return normalize(value)
      .replace(/\b(?:feat|ft|featuring)\b.*$/g, '')
      .replace(/\b(?:remaster(?:ed)?|radio edit|single version|album version|explicit|clean version|official audio|lyrics)\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  
  function cleanArtistForMatch(value) {
    return normalize(value)
      .replace(/\b(?:feat|ft|featuring)\b.*$/g, '')
      .trim();
  }
  
  function cleanedArtistMatches(track, candidate) {
    var wanted = requestedArtists(track).map(cleanArtistForMatch).filter(function (v) { return !!v; });
    var found = candidateArtists(candidate).map(cleanArtistForMatch).filter(function (v) { return !!v; });
    for (var i = 0; i < wanted.length; i++) {
      for (var j = 0; j < found.length; j++) {
        if (wanted[i] === found[j] || wanted[i].indexOf(found[j]) === 0 || found[j].indexOf(wanted[i]) === 0) return true;
      }
    }
    return false;
  }
  
  function chooseCleanedCandidate(track, items) {
    var wantedTitle = cleanTitleForMatch(track && track.title);
    if (!wantedTitle) return null;
    var matches = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item || !item.id) continue;
      var foundTitle = cleanTitleForMatch(item.title || item.name);
      if (wantedTitle === foundTitle && cleanedArtistMatches(track, item)) matches.push(item);
    }
    for (var j = 0; j < matches.length; j++) {
      if (candidateIsCached(matches[j])) return matches[j];
    }
    return matches.length ? matches[0] : null;
  }
  
  function candidateDurationMs(candidate) {
    var duration = Number(candidate && (candidate.durationMs || candidate.duration_ms || 0));
    if (!duration && Number(candidate && candidate.duration || 0)) duration = Number(candidate.duration) * 1000;
    return duration;
  }
  
  function candidateAlbum(candidate) {
    var album = candidate && candidate.album;
    if (album && typeof album === 'object') album = album.name || album.title;
    return normalize(album);
  }
  
  function candidateDurationMatches(track, candidate, toleranceMs) {
    var wanted = Number(track && track.durationMs) || 0;
    var found = candidateDurationMs(candidate);
    if (!wanted || !found) return true;
    return Math.abs(wanted - found) <= (toleranceMs || 12000);
  }
  
  function tokenSimilarity(a, b) {
    var left = normalize(a).split(' ').filter(function (v) { return !!v; });
    var right = normalize(b).split(' ').filter(function (v) { return !!v; });
    if (!left.length || !right.length) return 0;
    var common = 0;
    for (var i = 0; i < left.length; i++) {
      if (right.indexOf(left[i]) >= 0) common++;
    }
    return common / Math.max(left.length, right.length);
  }
  
  function cleanedArtistSimilarity(track, candidate) {
    var wanted = requestedArtists(track).map(cleanArtistForMatch).filter(function (v) { return !!v; });
    var found = candidateArtists(candidate).map(cleanArtistForMatch).filter(function (v) { return !!v; });
    var best = 0;
    for (var i = 0; i < wanted.length; i++) {
      for (var j = 0; j < found.length; j++) {
        if (wanted[i] === found[j]) return 1;
        best = Math.max(best, tokenSimilarity(wanted[i], found[j]));
      }
    }
    return best;
  }
  
  function chooseExpandedCandidate(track, items) {
    var wantedTitle = cleanTitleForMatch(track && track.title);
    var wantedAlbum = normalize(track && track.album && (track.album.name || track.album));
    var matches = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item || !item.id) continue;
      var foundTitle = cleanTitleForMatch(item.title || item.name);
      var titleScore = tokenSimilarity(wantedTitle, foundTitle);
      var exactTitle = wantedTitle && wantedTitle === foundTitle;
      var artistScore = cleanedArtistSimilarity(track, item);
      // Search-only fallbacks need stronger evidence than the normal exact
      // matching path. Fuzzy titles require both a strong artist match and
      // an available, close duration to prevent unrelated songs being picked.
      if (!exactTitle && titleScore < 0.82) continue;
      if (artistScore < 0.60) continue;
      var wantedDuration = Number(track && track.durationMs) || 0;
      var foundDuration = candidateDurationMs(item);
      if (!exactTitle && (!wantedDuration || !foundDuration ||
          Math.abs(wantedDuration - foundDuration) > 8000)) continue;
      if (!candidateDurationMatches(track, item, 12000)) continue;
      matches.push({
        item: item,
        albumScore: wantedAlbum && candidateAlbum(item) === wantedAlbum ? 1 : 0,
        titleScore: titleScore,
        artistScore: artistScore,
        durationDelta: wantedDuration && foundDuration ? Math.abs(wantedDuration - foundDuration) : 999999999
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
    if (artist && title) queries.push(artist + ' ' + title);
    if (title) queries.push(title);
    if (artist) queries.push(artist);
    return queries.filter(function (query, index, all) {
      return !!query && all.indexOf(query) === index;
    });
  }
  
  function trackArrays(data) {
    if (!data || typeof data !== 'object') return [];
    if (Array.isArray(data)) return data;
    var current = data;
    // Addon versions have returned the same catalogue list under different
    // envelope keys. Unwrap only known container shapes; never treat metadata
    // objects as track candidates.
    for (var depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
      if (Array.isArray(current.tracks)) return current.tracks;
      if (Array.isArray(current.results)) return current.results;
      if (Array.isArray(current.items)) return current.items;
      if (Array.isArray(current.data)) return current.data;
      if (current.data && typeof current.data === 'object') current = current.data;
      else break;
    }
    return [];
  }
  
  
  
  var preparedQueueMatches = {};

  function normalise(value) { return normalize(value); }
  function normaliseIsrc(value) { return text(value).toUpperCase().replace(/[\s-]/g, ""); }
  function durationMs(track) {
    var value = Number(track && track.durationMs);
    return isFinite(value) && value > 0 ? value : 0;
  }

  function encodePathSegment(value) {
    return encodeURIComponent(String(value));
  }

  function isWebAudioUrl(url) {
    return /^https?:\/\/[^\s]+$/i.test(text(url));
  }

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

  function featureAvailable(name) {
    return !!(myspoti.features && myspoti.features.indexOf(name) !== -1);
  }

  function fetchDashFlacManifest(stream, forPlayback) {
    if (!stream || (forPlayback && !featureAvailable("audio.manifest")) ||
        text(stream.manifest).toLowerCase() !== "dash") return null;
    var codec = text(stream.codec || stream.format).toLowerCase();
    var container = text(stream.container).toLowerCase();
    if (codec !== "flac" || container !== "fmp4" || !isWebAudioUrl(stream.url)) return null;
    try {
      var response = myspoti.http.get(text(stream.url), { timeout: STREAM_TIMEOUT_MS });
      if (!response || !response.ok || typeof response.body !== "string") return null;
      var mpd = response.body;
      if (!mpd || mpd.length > 1024 * 1024) return null;
      if (!/<SegmentTemplate\b/i.test(mpd) || !/<SegmentTimeline\b/i.test(mpd) ||
          mpd.indexOf("$Number$") < 0) return null;
      var template = mpd.match(/<SegmentTemplate\b[^>]*>/i);
      if (!template) return null;
      var init = template[0].match(/initialization=["']([^"']+)["']/i);
      var media = template[0].match(/media=["']([^"']+)["']/i);
      if (!init || !media || !/^https:\/\//i.test(init[1]) || !/^https:\/\//i.test(media[1])) return null;
      if (!myspoti.util || typeof myspoti.util.base64Encode !== "function") return null;
      return myspoti.util.base64Encode(mpd);
    } catch (ignored) { return null; }
  }

  function audioAnswer(requested, stream, fallbackFormat) {
    if (!stream) return null;
    var manifestType = text(stream.manifest).toLowerCase();
    if (manifestType === "dash") {
      var encodedManifest = fetchDashFlacManifest(stream, true);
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
      var label = "Eclipse Music";
      if (quality) label += " · " + quality;
      else if (format) label += " · " + format.toUpperCase();
      answer.source = label.slice(0, 80);
    }
    return answer;
  }

  function resolveByIsrc(base, requested, manifest) {
    var isrc = normaliseIsrc(requested.isrc);
    if (!isrc || !hasResource(manifest.resources, "isrc")) return undefined;
    var url = addonEndpoint(base, "/resolve-isrc", { isrc: isrc });
    var result = requestJson(url, REQUEST_TIMEOUT_MS);
    if (!result.ok) return null;
    var id = text(result.data.trackId || result.data.id);
    return id ? { id: id, isrc: isrc } : null;
  }

  function resolveByIdentity(base, requested, manifest) {
    if (!hasResource(manifest.resources, "resolve")) return undefined;
    var url = addonEndpoint(base, "/resolve", {
      isrc: normaliseIsrc(requested.isrc) || undefined,
      title: text(requested.title),
      artist: artistName(requested),
      durationMs: durationMs(requested) || undefined
    });
    var result = requestJson(url, REQUEST_TIMEOUT_MS);
    if (!result.ok || !result.data.item || !text(result.data.item.id)) return null;

    var item = result.data.item;
    if (item.type && item.type !== "track") return null;
    var wantedIsrc = normaliseIsrc(requested.isrc);
    var returnedIsrc = normaliseIsrc(item.isrc);
    // Eclipse specifies that a supplied ISRC is the sole identity key.
    if (wantedIsrc) return wantedIsrc === returnedIsrc ? item : null;
    if (normalise(item.title) !== normalise(requested.title)) return null;
    if (normalise(item.artist) !== normalise(artistName(requested))) return null;
    if (durationMs(requested) && candidateDurationMs(item) &&
        Math.abs(durationMs(requested) - candidateDurationMs(item)) > 12000) return null;
    return item;
  }

  function resolveBySearch(base,requested){
    var query=(artistName(requested)+" "+text(requested.title)).trim();if(!query)return null;
    var r=requestJsonRetry(addonEndpoint(base,"/search",{q:query,limit:10,type:"track"}),2200,2);if(!r.ok)return null;
    var items=trackArrays(r.data),match=chooseIsrcCandidate(requested,items)||chooseArtistTitleCandidate(requested,items)||chooseCleanedCandidate(requested,items);
    if(match)return match;var expanded=expandedSearchQueries(requested),combined=items.slice(0);
    for(var i=0;i<expanded.length&&i<3;i++){if(normalize(expanded[i])===normalize(query))continue;
      var er=requestJson(addonEndpoint(base,"/search",{q:expanded[i],limit:10,type:"track"}),1000);
      if(Number(er.status)===429)break;if(!er.ok)continue;var extra=trackArrays(er.data);
      for(var j=0;j<extra.length;j++){var dup=false;for(var k=0;k<combined.length;k++)if(text(combined[k]&&combined[k].id)===text(extra[j]&&extra[j].id)){dup=true;break;}
        if(!dup&&extra[j])combined.push(extra[j]);}
      match=chooseIsrcCandidate(requested,combined)||chooseArtistTitleCandidate(requested,combined)||chooseCleanedCandidate(requested,combined)||chooseExpandedCandidate(requested,combined);
      if(match)return match;}return null;
  }

  function fetchStream(base, trackId) {
    var url = addonEndpoint(base, "/stream/" + encodePathSegment(trackId));
    var result = requestJsonRetry(url, STREAM_TIMEOUT_MS, 2);
    return result.ok ? result.data : null;
  }

  function resolveWithAddon(addon, track) {
    var base = addon.base;
    var prepared = takePreparedQueueMatch(track, addon);
    var manifest = getManifest(base);
    if (!manifest) return null;
    if (prepared) return audioAnswer(track, fetchStream(base, prepared.id), prepared.candidate && prepared.candidate.format);
    var resolved = null;
    // Use the provider's exact resolver before any search-based guessing.
    if (normaliseIsrc(track.isrc) && hasResource(manifest.resources, "isrc")) {
      resolved = resolveByIsrc(base, track, manifest);
    }
    if (!resolved && hasResource(manifest.resources, "resolve")) {
      resolved = resolveByIdentity(base, track, manifest);
    }
    if (!resolved && hasResource(manifest.resources, "search")) {
      resolved = resolveBySearch(base, track);
    }
    if (!resolved) return null;
    if (text(resolved.streamURL)) {
      return audioAnswer(track, {
        url: resolved.streamURL, format: resolved.format, headers: resolved.headers,
        codec: resolved.codec, container: resolved.container, mimeType: resolved.mimeType,
        expiresAt: resolved.expiresAt, expiresInMs: resolved.expiresInMs
      }, resolved.format);
    }
    if (!text(resolved.id)) return null;
    return audioAnswer(track, fetchStream(base, resolved.id), resolved.format);
  }

  function downloadAnswer(track, stream, fallbackFormat, isrcMatched) {
    if (!stream) return null;
    var manifestType = text(stream.manifest).toLowerCase();
    if (manifestType === "dash") {
      var encodedManifest = fetchDashFlacManifest(stream, false);
      if (!encodedManifest) return null;
      var dashFile = { format: "dash-flac", manifest: encodedManifest, provider: "Eclipse Music" };
      var dashHeaders = copyStreamHeaders(stream.headers);
      if (Object.keys(dashHeaders).length) dashFile.headers = dashHeaders;
      if (isrcMatched) dashFile.isrcMatched = true;
      return dashFile;
    }
    if (!isWebAudioUrl(stream.url) || /\.(m3u8|mpd)(?:[?#]|$)/i.test(text(stream.url))) return null;
    if (manifestType && manifestType !== "none") return null;

    var format = text(stream.format || fallbackFormat).toLowerCase();
    if (format === "mp4" || format === "aac" || format === "alac") format = "m4a";
    if (format !== "flac" && format !== "m4a" && format !== "mp3") return null;
    var file = { url: text(stream.url), format: format, provider: "Eclipse Music" };
    var headers = copyStreamHeaders(stream.headers);
    if (Object.keys(headers).length) file.headers = headers;
    var bitDepth = Number(stream.bitDepth);
    if (isFinite(bitDepth) && bitDepth >= 8 && bitDepth <= 32) file.bitDepth = bitDepth;
    var sampleRate = Number(stream.sampleRate);
    if (isFinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 768000) file.sampleRate = sampleRate;
    var sizeHint = Number(stream.sizeHint || stream.size);
    if (isFinite(sizeHint) && sizeHint > 0) file.sizeHint = Math.round(sizeHint);
    if (isrcMatched) file.isrcMatched = true;
    return file;
  }

  function resolveDownloadWithAddon(addon, track) {
    var base = addon.base;
    var manifest = getManifest(base);
    if (!manifest) return null;

    var resolved = null;
    if (normaliseIsrc(track.isrc) && hasResource(manifest.resources, "isrc")) {
      resolved = resolveByIsrc(base, track, manifest);
    }
    if (!resolved && hasResource(manifest.resources, "resolve")) {
      resolved = resolveByIdentity(base, track, manifest);
    }
    if (!resolved && hasResource(manifest.resources, "search")) {
      resolved = resolveBySearch(base, track);
    }
    if (!resolved) return null;
    var matchedByIsrc = !!(normaliseIsrc(track.isrc) &&
      normaliseIsrc(resolved.isrc) === normaliseIsrc(track.isrc));

    var stream = null;
    if (text(resolved.streamURL)) {
      stream = {
        url: resolved.streamURL, format: resolved.format, headers: resolved.headers,
        codec: resolved.codec, container: resolved.container, mimeType: resolved.mimeType,
        expiresAt: resolved.expiresAt, expiresInMs: resolved.expiresInMs,
        bitDepth: resolved.bitDepth, sampleRate: resolved.sampleRate, sizeHint: resolved.sizeHint
      };
    } else if (text(resolved.id)) {
      stream = fetchStream(base, resolved.id);
    }
    var file = downloadAnswer(track, stream, resolved.format, matchedByIsrc);
    return file ? [file] : null;
  }

  function testAddon(index) {
    var base = addonBase(index);
    if (!base) { notify("Add-on " + index + ": enter a valid HTTPS manifest URL first."); return; }
    var manifestCheck = inspectManifest(base);
    var manifest = manifestCheck.manifest;
    if (!manifest) {
      notify("Add-on " + index + ": " + connectionFailure("manifest", manifestCheck) + ".");
      return;
    }
    if (!hasResource(manifest.resources, "search")) {
      notify((text(manifest.name) || ("Add-on " + index)) +
        ": manifest is valid; no search resource to test.");
      return;
    }
    var result = null;
    for (var attempt = 1; attempt <= 3; attempt++) {
      result = requestJson(addonEndpoint(base, "/search", {
        q: TEST_QUERY, limit: 5, type: "track"
      }), REQUEST_TIMEOUT_MS);
      if (result.ok) break;
      // Retry only transient failures. A 403/404 is a provider response, not
      // a transient connection problem, so repeating it cannot help.
      if ([0, 408, 425, 429, 500, 502, 503, 504].indexOf(Number(result.status) || 0) < 0) break;
    }
    if (!result || !result.ok) {
      notify((text(manifest.name) || ("Add-on " + index)) +
        ": manifest OK, but " + connectionFailure("search", result) +
        " (search endpoint; " +
        (addonQualityByBase[base] ? "quality=" + addonQualityByBase[base] + " included." : "manifest declares no quality setting."));
      return;
    }
    notify((text(manifest.name) || ("Add-on " + index)) +
      ": connection test passed (" + trackArrays(result.data).length + " tracks returned).");
  }

  myspoti.provide("status", function () {
    var addons = configuredAddons();
    if (!addons.length) return { live: false, detail: "Add at least one enabled HTTPS Eclipse add-on URL in Stream Bridge settings." };
    for (var i = 0; i < addons.length; i += 1) {
      if (getManifest(addons[i].base)) return { live: true };
    }
    return { live: false, detail: "No configured Eclipse add-on is responding. Test each add-on in settings." };
  });

  myspoti.provide("download-source", function (track) {
    try {
      if (!track || !text(track.title) || !artistName(track)) return null;
      var addons = configuredAddons();
      if (!addons.length) return null;
for (var i = 0; i < addons.length; i += 1) {
        var files = resolveDownloadWithAddon(addons[i], track);
        if (files && files.length) return files;
}
      return null;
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
for (var i = 0; i < addons.length; i += 1) {
        var answer = resolveWithAddon(addons[i], track);
        if (answer) return answer;
}
      return null;
    } catch (error) {
      try { myspoti.log("Stream Bridge: all configured add-ons failed to resolve this track."); } catch (ignored) {}
      return null;
    }
  });

  myspoti.on("queue", function(event) { try { prepareUpcomingQueue(event && event.next); } catch(ignored) {} });

  myspoti.on("setting", function (event) {
    if (!event || !event.pressed) return;
    var match = text(event.key).match(/^addon_([1-3])_test$/);
    if (match) testAddon(Number(match[1]));
  });
}());
