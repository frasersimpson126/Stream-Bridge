const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const source = fs.readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');

function makeRuntime(settings, handler) {
  const provided = {};
  const listeners = {};
  const notifications = [];
  const logs = [];
  const storage = {};
  const context = {
    Date,
    Buffer,
    encodeURIComponent,
    isFinite,
    Object,
    myspoti: {
      settings: { get: key => settings[key] },
      features: ['audio.expires', 'audio.manifest'],
      query: obj => Object.keys(obj).filter(k => obj[k] !== undefined).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(obj[k])).join('&'),
      util: {
        base64Encode: value => 'base64:' + value,
        base64Decode: value => Buffer.from(value, 'base64').toString('utf8')
      },
      storage: { get: key => storage[key], set: (key, value) => { storage[key] = value; }, remove: key => { delete storage[key]; } },
      http: {
        request(options) {
          const value = handler(options.url, options);
          if (!value) return { ok: false, status: 404, headers: {}, body: '', json: () => ({}) };
          return { ok: value.status ? value.status >= 200 && value.status < 300 : true, status: value.status || 200, headers: value.headers || {}, body: value.body || '', json: () => value.data };
        },
        get(url, options) {
        const value = handler(url, options);
        if (!value) return { ok: false, status: 404, headers: {}, body: '', json: () => ({}) };
        return {
          ok: value.status ? value.status >= 200 && value.status < 300 : true,
          status: value.status || 200,
          headers: value.headers || {},
          body: value.body || '',
          json: () => { if (value.jsonError) throw new Error('invalid json'); return value.data; }
        };
        }
      },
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
  if (url.startsWith('https://one.example/user-token/resolve?') && url.includes('key=abc')) {
    assert(url.includes('quality=Max') && url.includes('exactQuality=false') && url.includes('hideExplicit=false') && url.includes('coverQuality=1024'), 'identity resolver should retain Eclipse quality parameters');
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
  if (url.startsWith('https://two.example/stream/track-2')) {
    return { data: { url: 'https://cdn.example/audio.mp3', format: 'mp3', quality: '320kbps' } };
  }
  return null;
};

const runtime = makeRuntime(settings, routes);
const resolved = runtime.provided['audio-source'](requested);
assert(resolved && resolved.url === 'https://cdn.example/audio.flac', 'should resolve through a tokenised /resolve-only addon; logs=' + JSON.stringify(runtime.logs));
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
  if (url.startsWith('https://dash.example/stream/dash-track')) return { data: {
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
  if (url === 'https://five.example/manifest.json') return { data: { id: 'five', name: 'Provider Five', resources: ['search', 'stream'] } };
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

const sessionPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 30 * 86400 })).toString('base64url');
const sessionJwt = 'header.' + sessionPayload + '.signature';
const authSettings = { addon_1_url: 'https://auth.example/manifest.json', addon_1_enabled: true, eclipse_session: 'Bearer ' + sessionJwt, eclipse_client_platform: 'web' };
const authCalls = [];
const authRuntime = makeRuntime(authSettings, (url, options) => {
  authCalls.push({ url, headers: options && options.headers || {}, method: options && options.method });
  if (url === 'https://auth.example/manifest.json') return { data: { id: 'eclipse-auth-addon', name: 'Authenticated Provider', resources: ['resolve', 'stream'] } };
  if (url.startsWith('https://api.eclipsemusic.app/api/addon-access/token?addon=eclipse-auth-addon')) return { data: { token: 'ea1.short-lived.access', expiresIn: 300 } };
  if (url.startsWith('https://auth.example/resolve?')) {
    if (!options || !options.headers || options.headers['X-Eclipse-Access'] !== 'ea1.short-lived.access') return { status: 401, data: {} };
    return { data: { item: { id: 'auth-track', type: 'track', isrc: requested.isrc } } };
  }
  if (url === 'https://auth.example/stream/auth-track') {
    assert(options.headers['X-Eclipse-Access'] === 'ea1.short-lived.access', 'protected stream endpoint should receive access token');
    return { data: { url: 'https://cdn.example/auth.flac', format: 'flac', codec: 'flac', bitDepth: 16, sampleRate: 44100 } };
  }
  return null;
});
const authAnswer = authRuntime.provided['audio-source'](requested);
assert(authAnswer && authAnswer.url === 'https://cdn.example/auth.flac', '401 should trigger token minting and authenticated retry');
const tokenCall = authCalls.find(call => call.url.indexOf('/api/addon-access/token?') >= 0);
assert(tokenCall && tokenCall.method === 'POST', 'access token should be minted with POST');
assert(tokenCall.headers.Authorization === 'Bearer ' + sessionJwt, 'session JWT should only be sent to token endpoint');
const protectedCalls = authCalls.filter(call => call.url.startsWith('https://auth.example/resolve') || call.url.startsWith('https://auth.example/stream/'));
assert(protectedCalls.some(call => call.headers['X-Eclipse-Access']), 'protected requests should carry X-Eclipse-Access');
assert(protectedCalls.filter(call => call.headers['X-Eclipse-Access']).every(call => call.headers['X-Client-Platform'] === 'web'), 'authenticated requests should carry client platform');
assert(!authCalls.some(call => call.url.startsWith('https://cdn.example/')), 'signed audio URL must not pass through auth helper');

console.log('Stream Bridge smoke tests passed: existing add-ons, resolver-first matching, diagnostics, stream headers, expiry, search fallback, DASH-FLAC and Eclipse token auth.');
