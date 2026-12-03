const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const source = fs.readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');

function makeRuntime(settings, handler) {
  const provided = {};
  const listeners = {};
  const notifications = [];
  const logs = [];
  const context = {
    Date,
    encodeURIComponent,
    isFinite,
    Object,
    myspoti: {
      settings: { get: key => settings[key] },
      features: ['audio.expires', 'audio.manifest'],
      query: obj => Object.keys(obj).filter(k => obj[k] !== undefined).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(obj[k])).join('&'),
      util: { base64Encode: value => 'base64:' + value },
      http: { get(url) {
        const value = handler(url);
        if (!value) return { ok: false, status: 404, headers: {}, body: '', json: () => ({}) };
        return {
          ok: value.status ? value.status >= 200 && value.status < 300 : true,
          status: value.status || 200,
          headers: value.headers || {},
          body: value.body || '',
          json: () => { if (value.jsonError) throw new Error('invalid json'); return value.data; }
        };
      } },
      provide: (name, fn) => { provided[name] = fn; },
      on: (name, fn) => { listeners[name] = fn; },
      notify: message => notifications.push(message),
      log: message => logs.push(message)
    }
  };
  vm.runInNewContext(source, context);
  return { provided, listeners, notifications, logs };
}

const requested = {
  title: 'Never Gonna Give You Up',
  artist: 'Rick Astley',
  isrc: 'GBUM71029604',
  durationMs: 213000
};

const settings = {
  addon_1_url: 'https://one.example/user-token/manifest.json?key=abc',
  addon_1_enabled: true,
  addon_2_url: 'https://two.example/manifest.json',
  addon_2_enabled: true
};

const routes = url => {
  if (url === 'https://one.example/user-token/manifest.json?key=abc') {
    return { data: { id: 'one', name: 'Resolver Provider', resources: ['stream', 'resolve'], settings: [{ key: 'quality', type: 'select', default: 'LOW', options: ['LOW', 'LOSSLESS'] }] } };
  }
  if (url.startsWith('https://one.example/user-token/resolve?') && url.includes('key=abc') && !url.includes('quality=')) {
    return { data: { item: { id: 'resolved-1', type: 'track', isrc: 'GBUM71029604' } } };
  }
  if (url.startsWith('https://one.example/user-token/stream/resolved-1?') && url.includes('key=abc') && !url.includes('quality=')) {
    return { data: {
      url: 'https://cdn.example/audio.flac',
      format: 'flac',
      codec: 'flac',
      bitDepth: 16,
      sampleRate: 44100,
      headers: { Referer: 'https://provider.example/' },
      expiresAt: Math.floor(Date.now() / 1000) + 300
    } };
  }
  if (url === 'https://two.example/manifest.json') {
    return { data: { id: 'two', resources: ['search', 'stream'], name: 'Provider Two' } };
  }
  if (url.startsWith('https://two.example/search?')) {
    assert(!url.includes('quality='), 'Stream Bridge should leave quality selection to the add-on');
    return { data: { tracks: [{ id: 'track-2', title: requested.title, artist: requested.artist, duration: 213, format: 'mp3' }] } };
  }
  if (url.startsWith('https://two.example/stream/track-2?') && !url.includes('quality=')) {
    return { data: { url: 'https://cdn.example/audio.mp3', format: 'mp3', quality: '320kbps' } };
  }
  return null;
};

const runtime = makeRuntime(settings, routes);
const resolved = runtime.provided['audio-source'](requested);
assert(resolved && resolved.url === 'https://cdn.example/audio.flac', 'should resolve through a tokenised /resolve-only addon');
assert(resolved.headers && resolved.headers.Referer, 'should pass stream headers through');
assert(resolved.codec === 'flac' && resolved.mimeType === 'audio/flac', 'should preserve audio metadata');
assert(resolved.expiresInMs > 0, 'should convert expiresAt to expiresInMs');
runtime.listeners.setting({ key: 'addon_2_test', pressed: true });
assert(runtime.notifications.some(n => n.includes('Provider Two') && n.includes('passed')), 'test button should report provider test result');

const dashSettings = { addon_1_url: 'https://dash.example/manifest.json', addon_1_enabled: true };
const mpd = '<MPD><Period><AdaptationSet><Representation codecs="fLaC"><SegmentTemplate initialization="https://cdn.example/init.mp4" media="https://cdn.example/$Number$.m4s"><SegmentTimeline><S d="1000" r="1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
const dashRuntime = makeRuntime(dashSettings, url => {
  if (url === 'https://dash.example/manifest.json') return { data: { id: 'dash', resources: ['search', 'stream'] } };
  if (url.startsWith('https://dash.example/search?')) return { data: { tracks: [{ id: 'dash-track', title: requested.title, artist: requested.artist, duration: 213, format: 'flac' }] } };
  if (url.startsWith('https://dash.example/stream/dash-track?')) return { data: {
    url: 'https://dash.example/audio.mpd', manifest: 'dash', format: 'flac', codec: 'flac', container: 'fmp4'
  } };
  if (url === 'https://dash.example/audio.mpd') return { body: mpd };
  return null;
});
const dashAnswer = dashRuntime.provided['audio-source'](requested);
assert(dashAnswer && dashAnswer.manifest === 'base64:' + mpd, 'should convert supported DASH-FLAC MPD into the host audio.manifest response');

const diagnosticRuntime = makeRuntime({ addon_1_url: 'https://bad.example/manifest.json' }, url => {
  if (url === 'https://bad.example/manifest.json') return { status: 401, data: {} };
  return null;
});
diagnosticRuntime.listeners.setting({ key: 'addon_1_test', pressed: true });
assert(diagnosticRuntime.notifications.some(n => n.includes('manifest HTTP 401')), 'connection test should report manifest HTTP status');
assert(!diagnosticRuntime.notifications.some(n => n.includes('bad.example')), 'connection test must not expose provider URLs');

const fifthSlotRuntime = makeRuntime({ addon_5_url: 'https://five.example/manifest.json' }, url => {
  if (url === 'https://five.example/manifest.json') return { data: { id: 'five', name: 'Provider Five', resources: ['search'] } };
  if (url.startsWith('https://five.example/search?')) return { data: { tracks: [] } };
  return null;
});
fifthSlotRuntime.listeners.setting({ key: 'addon_5_test', pressed: true });
assert(fifthSlotRuntime.notifications.some(n => n.includes('Provider Five') && n.includes('passed')), 'fifth add-on slot should be testable');

const invalidJsonRuntime = makeRuntime({ addon_1_url: 'https://invalid.example/manifest.json' }, url => {
  if (url === 'https://invalid.example/manifest.json') return { status: 200, jsonError: true };
  return null;
});
invalidJsonRuntime.listeners.setting({ key: 'addon_1_test', pressed: true });
assert(invalidJsonRuntime.notifications.some(n => n.includes('invalid JSON') && n.includes('HTTP 200')), 'connection test should distinguish invalid JSON');

console.log('Stream Bridge smoke tests passed: tokenised URLs, resolver-first matching, add-on-managed quality, connection diagnostics, stream headers, expiry, search fallback and DASH-FLAC.');
