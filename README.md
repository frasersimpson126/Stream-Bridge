# Stream Bridge

A Revera extension that connects up to three Eclipse Music add-ons for streaming and downloads.

## Features

- Configure up to three add-ons, each with a private HTTPS manifest URL, an enable switch and a connection test.
- Choose a global audio quality target (Hi-Res Lossless, Lossless, High or Low), forwarded to provider endpoints.
- Automatically try the next enabled add-on when a provider cannot resolve or stream a track.
- Follow the Eclipse add-on protocol: tokenised manifest URLs, ISRC lookup, provider `/resolve`, then search fallback.
- Preserve stream headers, expiry metadata and audio quality details; support compatible DASH-FLAC manifests when the host supports `audio.manifest`.
- Match recordings using ISRC, artist and title, with cleaned metadata and guarded fuzzy matching as fallbacks.
- Prefer cached catalogue matches where available.
- Automatically prepare up to five upcoming queue tracks to warm provider caches.
- Stream and download supported audio formats.

## Setup

1. Install the extension in Revera.
2. Open its settings.
3. Paste each add-on's HTTPS `manifest.json` URL into an add-on URL field.
4. Enable the add-ons you want to use.
5. Test each configured connection.

Enabled add-ons are tried in settings order. Provider fallback is automatic; there is no separate fallback setting. Queue preparation is automatic and does not require a separate add-on or setting.

## Documentation

- [Revera extension API](https://github.com/kota-zo/myspoti/blob/main/docs/extensions/API.md)
- [Eclipse Music add-on guide](https://eclipsemusic.app/docs)


## Compatibility notes

Stream Bridge uses the documented Eclipse add-on endpoints and resource declarations. Add-ons that provide a direct HTTPS stream URL are supported; compatible DASH-FLAC streams are converted to the Revera audio-manifest format. HLS manifests, encrypted streams, non-FLAC DASH layouts, and add-ons that require Eclipse-only access tokens cannot be translated automatically by this extension.
