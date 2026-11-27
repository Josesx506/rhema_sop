# Live Viewer

The Live Viewer is a small read-only web page that shows whatever verse or
song lyrics are on air, on the phones of people in the room. It is a backup
for when the projector or HDMI fails: the congregation scans a QR code and
keeps reading along.

## Turning it on

1. Open **Settings → Remote Control**.
2. Under **Live Viewer**, check the port (default `8090`) and press **Start**.
3. Show people the QR code, or read out the address next to it
   (for example `http://192.168.1.20:8090/`). Use the copy button to paste
   the address into a chat or slide.

Rhema remembers the choice: if the Live Viewer was running when the app
closed, it starts again at the next launch on the same port. If that fails
(for example, the port is taken), the error is shown in the same settings
block.

If the computer has more than one network address (Wi-Fi and Ethernet, a VPN,
a virtual machine adapter), a picker appears under the address. The first one
is usually right; if phones can't connect, pick another and rescan.

## What phones see

- The verse or lyrics exactly as they are on air, updating as soon as the
  operator changes them, with verse numbers and lyric line breaks kept, and
  the song title for lyrics.
- Nothing while the output is off air, blanked by the operator, or showing an
  image slide or video.
- The projector's idle fade (text fading out after a timeout) does **not**
  apply: phones keep showing the text until it changes.

The page is read-only. It cannot change anything in Rhema, and it is separate
from the [remote-control](remote-control.md) HTTP API (port `8080`), which it
neither needs nor exposes.

## Network requirements

- **Phones must be on the same Wi-Fi network as this computer.** Mobile data
  will not work.
- **Guest networks often block it.** Many guest or public Wi-Fi networks turn
  on "client isolation" (also called AP isolation), which stops devices on the
  network from reaching each other. If the address doesn't load on any phone,
  try the main (non-guest) network or ask whoever runs the router to turn
  isolation off for the church network.
- **Firewall prompt on first start.** macOS ("Do you want the application
  Rhema to accept incoming network connections?") and Windows Defender
  Firewall ask the first time the Live Viewer starts. Choose **Allow**; on
  Windows, allow it on **Private** networks. If you dismissed the prompt,
  allow Rhema in System Settings → Network → Firewall (macOS) or Windows
  Security → Firewall & network protection → Allow an app (Windows).
- If Settings says the computer isn't connected to a network, there is no
  address phones could use — join the Wi-Fi first.

## HTTP endpoints

All on the Live Viewer port (default `8090`), no authentication, `GET` only:

| Endpoint | Returns |
|---|---|
| `GET /` | The viewer page (HTML). |
| `GET /api/v1/live` | The current state as JSON (shape below). |
| `GET /api/v1/live/events` | Server-Sent Events stream. The current state is sent on connect, then one event each time the slide changes; each event's data is the same JSON. |

Any other path returns 404, and every response is sent with
`Cache-Control: no-store`.

The state has this shape. `seq` goes up by one each time the slide changes
(it restarts at 0 when Rhema restarts), and `slide` is `null` when nothing is
on air:

```json
{
  "seq": 12,
  "slide": {
    "reference": "John 3:16 (KJV)",
    "segments": [
      { "text": "For God so loved the world…", "verseNumber": 16 }
    ]
  }
}
```

Song lyrics use `"breakAfter": true` on a segment for a line break and add a
`"footerLabel"` with the song title.

## Known limits

- Phones may dim and lock on their own auto-lock timer. Browsers only allow a
  page to keep the screen awake over HTTPS, and this page is plain HTTP on the
  local network. Tapping the screen now and then, or raising the phone's
  auto-lock time, keeps it on.
- The address changes if the computer's network address changes, so a printed
  QR code can go stale. Check the address in Settings before relying on one.
