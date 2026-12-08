# Stream Bridge

Orpheon audio-source and download-source extension that bridges up to five Eclipse Music add-ons into Orpheon's playback and offline-download source orders.

## Features

- Up to **five add-ons**, each with its own secret manifest URL, enable switch and **Test add-on** button.
- Add-ons are tried in order (Add-on 1 first); if one has no match or no direct stream, the next is tried.
- Per add-on: ISRC resolution, then the identity resolver, then search, depending on what its manifest advertises.
- Playback and downloads. Downloads return direct FLAC, M4A or MP3 files (or a FLAC DASH manifest) from up to three add-ons, ordered by the quality Orpheon asked for.
- Reports add-on health to Orpheon, caches manifests, and looks ahead at the next one or two queued songs.
- URLs, tokens and track details are never logged.

## Configure

1. Install the extension and open its settings page.
2. Paste each add-on's full HTTPS `manifest.json` URL into Add-on 1–5 and leave Enable on.
3. Optionally paste an Eclipse session JWT in **Eclipse session token**. Find it in browser DevTools → Network → filter `addon-access` → open the token request → Request Headers → copy the value after `Bearer `. Do not share the token or HAR files. The session JWT expires after about 30 days; replace it monthly.
4. Press **Test add-on N**. It checks the manifest and, when supported, the authenticated `/resolve` endpoint. A real playback is the definitive test.
5. Add-on ID is read from the manifest; use the per-add-on override only if necessary.
6. Put your preferred add-on in Add-on 1, the next in Add-on 2, and so on.

Changing an add-on URL, ID or switch clears its cached data. Eclipse access tokens are short-lived and cached separately for each add-on. The session JWT is kept only in the secret setting; it is never copied into extension storage or logs.

If an add-on does not require Eclipse authentication, Stream Bridge first tries it without auth. After an HTTP 401/403 it requests a short-lived add-on-specific token and retries. Signed CDN audio URLs are fetched without Eclipse auth headers.

**Unverified compatibility notes:** add-on IDs are assumed to match the manifest `id`; `X-Client-Platform: web` is the default; provider plan/region restrictions can still return 403.

## Matching

- An ISRC match is always accepted.
- Otherwise the title must match (ignoring `feat.`, `remastered 2011`, `radio edit` and similar), at least one artist must match as a whole name, and the length must be at most 5 s shorter or 12 s longer than the song.
- Version words like `live`, `acoustic`, `instrumental` and `remix` are never ignored.
- If nothing matches, up to three broader searches are tried under stricter rules.

## Limits

- Each lookup has a time budget (9 s when a song is about to play, 15 s when asked ahead, 26 s for downloads). Earlier add-ons get the larger share.
- Timeouts and `429`s are not retried. Stream Bridge stays under Orpheon's 120 requests a minute.
- Add-ons must be reachable over public HTTPS and return direct audio URLs. No cookies, redirects, localhost/LAN, HLS, or format conversion.
- Requests use a browser User-Agent because some add-ons block unknown agents.
- It does not bypass DRM, subscriptions or paywalls. Use only providers you are authorised to access.

## Troubleshooting

When nothing can provide a song, the log has one line with a reason per add-on, e.g. `A1:manifest-http-503, A2:no-match`. Common reasons: `manifest-…` (unreachable or invalid), `no-match`, `no-stream`/`stream-…`, `stream-unusable` (HLS, expired or unsupported format), `budget`/`rate-limit-local`. The song then plays on Spotify.

## Development

```
myspoti-ext check .
myspoti-ext pack .
```

The manifest needs `audio.source`, `download.source`, `network` and `settings.page`. Queue prefetch needs the action for the `queue` event; without it the extension still loads and skips prefetch. An optional `clear_cache` button setting clears all caches.

## API references

- [Orpheon / Myspoti extension API](https://github.com/kota-zo/myspoti/blob/main/docs/extensions/API.md)
- [Eclipse Music add-on developer guide](https://eclipsemusic.app/docs)
