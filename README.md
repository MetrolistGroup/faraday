# Faraday

Faraday watches YouTube `player.js` rotations, derives cipher configs (`sig`,
`nClass`, `sts`, `aliases`), validates them against real CDN streams, and
updates the registry automatically.

Validation requires two distinct test-video ciphers. The probe tries an ordered
pool of six videos, including two NCS backup tracks, and skips videos that
remain unavailable after retries. Set `VALIDATION_VIDEO_IDS` to override the
pool with at least two distinct video IDs. Both selected streams must pass the
strict HTTP 206 audio range checks before a config can be published. Failed
player requests retry once after a one-second pause, with at least 15 seconds
for the retry. CDN connection errors and timeouts get up to two retries, one
second apart, within the validation deadline.

Authenticated validation reads the YouTube Music session from `YT_COOKIE`, which
must contain `SAPISID`, and `YT_VISITOR_DATA`. Without a cookie, Faraday
validates with guest requests only.

## Used by

- Metrolist KMP (WIP)
- Metrolist
- InnerTubeX and all projects using it
