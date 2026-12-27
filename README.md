# Stream Bridge

Orpheon audio-source and download-source extension that bridges up to five Eclipse Music add-ons into Orpheon's playback and offline-download source orders.

[![Downloads](https://img.shields.io/github/downloads/frasersimpson126/Stream-Bridge/total?label=downloads)](https://github.com/frasersimpson126/Stream-Bridge/releases)

## Features

- Up to **five add-ons**, each with its own secret manifest URL, enable switch and **Test add-on** button.
- Add-ons are tried in order (Add-on 1 first); if one has no match or no direct stream, the next is tried.
- Per add-on: ISRC resolution, then the identity resolver, then search, depending on what its manifest advertises.
- Playback and downloads. Downloads return direct FLAC, M4A or MP3 files (or a FLAC DASH manifest) from up to three add-ons, ordered by the quality Orpheon asked for.
- Reports add-on health to Orpheon, caches manifests, and matches the next queued song without requesting its stream until playback needs it.
- URLs, tokens and track details are never logged.

## Configure

1. Install the extension and open its settings page.
2. Paste each add-on's full HTTPS `manifest.json` URL into Add-on 1–5 and leave Enable on.
3. Press **Test add-on N**. It checks the manifest and a sample search; a real playback is the definitive test.
4. Put your preferred add-on in Add-on 1, the next in Add-on 2, and so on.

Changing a URL or switch clears its cached data.

## Matching

- An ISRC match is always accepted.
- Otherwise the title must match (ignoring `feat.`, `remastered 2011`, `radio edit` and similar), at least one artist must match as a whole name, and the length must be at most 5 s shorter or 12 s longer than the song.
- Version words like `live`, `acoustic`, `instrumental` and `remix` are never ignored.
- If nothing matches, up to three broader searches are tried under stricter rules.

## Limits

- Each lookup has a time budget (9 s when a song is about to play, 15 s when asked ahead, 26 s for downloads). Earlier add-ons get the larger share.
- Queue preparation matches at most one upcoming track and never calls `/stream/{id}`; the stream is fetched only when playback requests it. Prefetch pauses during active playback lookups and stops once the rolling request count exceeds 40, preserving capacity for playback.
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
