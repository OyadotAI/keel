# Reaching Oya Factory from a phone

This is the contract a phone app builds against. Everything a paired phone can do goes through
one process, the **gateway**, which the desktop app starts beside its per-project daemons. A
project's own daemon is never reachable from the network.

The phone gets what the desktop window has: it can send turns, answer approvals and attach to
terminals, which means running commands on the computer. There are no read-only devices.

## Before a phone can connect

In **Settings › Devices** the person chooses how phones reach the computer:

| Reach | Address | Encryption |
| --- | --- | --- |
| Off | none | — |
| Tailscale | the computer's tailnet address | WireGuard, by Tailscale |
| This Wi-Fi | the computer's address on its local network | **none**: plain HTTP |

The gateway listens on that one address only while the reach is on **and** either a device is
paired or a pairing code is pending. With the reach off, or nothing paired and no code showing,
the port is closed.

## Pairing

**Pair a phone** shows a QR code and the same code as six digits, for 120 seconds.

The QR is a URL:

```
keel://pair?v=1&c=482913&p=7787&h=100.64.0.7&n=Studio%20Mac
```

| Field | Meaning |
| --- | --- |
| `v` | Payload version. This document describes `1`; refuse a version you do not know. |
| `c` | The six-digit code. Single use; five wrong attempts burn it. |
| `p` | The gateway's port. Usually `7787`. |
| `h` | The gateway's address. One host: the reach the person chose. |
| `n` | The computer's name, percent-encoded, for the phone to label the pairing. |

Redeem it:

```sh
curl -X POST http://100.64.0.7:7787/api/pair/complete \
  -H 'content-type: application/json' \
  -d '{"code":"482913","device_name":"Mo’s iPhone"}'
# {"token":"<64 hex>","device_id":"<16 hex>"}
```

`device_name` is what Settings lists (60 characters at most). The token is shown this once and
only its hash is stored on the computer: keep it in the keychain or keystore. A wrong, expired
or used code answers `403`.

## Calling

Send the token on every request, either way:

- `Authorization: Bearer <token>`
- for a WebSocket that cannot set headers, a subprotocol: `Sec-WebSocket-Protocol: keel, keel.<token>`
  (the server selects `keel`).

Without a valid token everything but `/api/pair/complete` answers `401`. A revoked device gets
`401` on its next request, and any stream it has open ends.

### Projects

```sh
curl http://100.64.0.7:7787/api/projects -H "authorization: Bearer $TOKEN"
# [{"id":"3f9a1c0be2d44a71","name":"storefront"}]
```

Only projects open in the desktop app are listed. The id is stable for a project's folder and
says nothing about where it is.

### A project's API

`/p/<id>/<path>` is that project's daemon: the same API the desktop window uses, with the same
paths, queries and bodies. Plain requests, event streams and WebSocket upgrades all pass through.

```sh
# What the window shows on open.
curl "http://100.64.0.7:7787/p/$ID/api/state" -H "authorization: Bearer $TOKEN"

# Send a turn in a lane, then read its events from the start. `id` is a submission id you make:
# sending the same one twice starts one turn, not two. Without `mode` the turn only plans.
curl -X POST "http://100.64.0.7:7787/p/$ID/api/chat/send" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"id":"0b6f6c1e-5d0e-4f43-9a0e-2f1f5a8f1c11","lane":"main","prompt":"Run the tests","mode":"acceptEdits"}'
# {"id":"0b6f…","accepted":true,"running":true}
curl -N "http://100.64.0.7:7787/p/$ID/api/chat/events?lane=main&after=0" \
  -H "authorization: Bearer $TOKEN"
```

The streams worth knowing:

| Path | What it carries |
| --- | --- |
| `/api/lanes` | The lanes the desktop window has open in this project, each with `running`. The window publishes them; a project with no window open lists none. |
| `/api/events` | What changed in the project (git, sessions, approvals, jobs). Coarse: read again on each. |
| `/api/chat/events?lane=&after=<seq>` | One lane's turn, replayable from any sequence number. |
| `/api/session/tail?id=<session>&agent=<agent>&ops=1&from=0&reader=1[&wt=]` | A terminal lane, or one running outside the app, followed from its transcript: the same `turn` ops plus `observation`, `fact` and `ended`. Only lanes published with `follows: true` have one. **Pass `reader=1`**: without it the stream is taken for the window's and runs the turn's checks and commit a second time. |
| `/api/approve/open?lane=` and `/api/approve/answer` | The cards waiting for an answer in a lane, and answering one. Read it again on every `pending` event. |
| `/api/term/ws` | A terminal, over WebSocket. A text frame is the tab title, not output. |
| `POST /api/term/send` `{lane, text}` | Types `text` into the agent terminal the window has open for `lane` and presses Enter: how a second screen talks to a terminal lane. `409` when no terminal is open for it. |
| `/api/stream?path=<path and query>` | Any event stream above, carried over a WebSocket. |

**Do not call `/api/approve/poll`.** It is the desktop window's, and it takes the cards it
returns: a phone that polls it leaves the window without them. `/api/approve/open` lists the
same cards as often as it is asked, and a card answered on either screen is withdrawn from the
other by a `pending` event carrying `withdrawn`.

The daemon's routes are defined in `crates/keel/src/serve.rs`; request and response shapes are
whatever the desktop page (`desktop/src`) sends and reads, and they change with the app. A
reconnect should resume with `after=<last seq>`: the gateway ends every stream when a device is
revoked or the port closes.

Three things answer differently from a daemon:

- `/p/<id>/api/pair/…` is `403`: pairing is done on the computer.
- An id that is not open is `404`; a project whose daemon has stopped is `502`.
- A daemon that has not started answering in 90 seconds is `504`.

## Through the relay ("4G")

Not in a released build yet: a gateway offers this reach only when it was started with a relay
to dial, and release builds are not. It is described here because it changes the pairing
contract, and a client should be written against both.

With 4G the computer opens no port. It dials out to a relay Oya runs, the phone dials the same
relay, and the relay carries bytes between them. Those bytes are sealed between the phone and
the computer: the relay learns who is connected to whom, when, and how much, and nothing else.

### Who may use it

4G is the one paid part of Oya Factory. The computer signs in to an Oya account
(oyabrowser.com) in Settings › Devices, and the relay asks that account's server what plan it
is on when the computer connects and every fifteen minutes after. A phone needs no account: it
is the computer's plan that is checked. A plan that lapses closes the connection with `4403`
`no-plan`; pairings are kept, and work again when the plan does.

### The pairing link (v2)

The QR is an `https://` link, so a phone's camera can open it. Everything that matters is after
the `#`, which a browser never sends to a server:

```
https://<relay>/pair#v=2&r=<rendezvous id>&k=<key fingerprint>&s=<pairing secret>&n=<name>
```

| Field | Meaning |
| --- | --- |
| `v` | `2`. |
| `r` | The computer's rendezvous id on the relay: 22 base64url characters. |
| `k` | SHA-256 of the computer's long-term P-256 public key (uncompressed point), base64url without padding. **Pin it**: store it with the pairing and check it on every later session. |
| `s` | The pairing secret: 32 hex characters, used as `code` in `/api/pair/complete`. Good for 120 seconds and one use, and only through the relay. There are no digits to type. |
| `n` | The computer's name, percent-encoded. |

### Connecting

Open one WebSocket to `wss://<relay>/d/<r>`. A close code says why it ended: `4404` the computer
is offline, `4403` its account may not use the relay (the reason is `no-plan`, `signed-out`, or
`unchecked` when the plan could not be asked about just now),
`4429` too many phones, `4413` a message over 64 KiB, `4409` the computer reconnected.

All messages are binary. The first exchange is the handshake:

1. Phone sends its ephemeral P-256 public key: 65 bytes, uncompressed.
2. Computer answers with 194 bytes: its ephemeral public key (65), its long-term public key
   (65), and an ECDSA P-256/SHA-256 signature (64, r‖s) over
   `"keel-relay-v2" ‖ r ‖ phone key ‖ computer key ‖ long-term key`.
3. The phone checks that SHA-256 of the long-term key is the `k` it pinned, and that the
   signature verifies. If either fails, it is not the computer: stop.
4. Both derive two AES-256-GCM keys: ECDH over the ephemeral keys, then HKDF-SHA256 with the
   SHA-256 of the signed bytes as salt and the info strings
   `keel-relay-v2 phone to computer` and `keel-relay-v2 computer to phone`.

Every message after that is one frame sealed with AES-256-GCM, no additional data, and a 12-byte
nonce that is four zero bytes then a 64-bit big-endian counter starting at 0 for each direction.
A frame that fails to open ends the session; do not skip it.

Every primitive here is in WebCrypto.

### Confirming the phone

Redeeming the link is not enough to pair. The link opened a page the relay served, and anyone
who saw the QR in its two minutes could have redeemed it too, so a phone paired through the
relay can do nothing until the person confirms it **on the computer**.

Both sides show a six-digit **confirmation code**: the first four bytes of
`SHA-256("keel-relay-v2 confirm" ‖ the signed bytes)` as a big-endian number, modulo 1,000,000,
zero-padded. It is the same on both screens only if the phone and the computer ran this
handshake with each other.

1. Send `/api/pair/complete` with `s`. The answer carries a token as usual.
2. **Show the confirmation code**, and tell the person to compare it with the one on the
   computer. Show it even if pairing was refused: a `403` here can mean someone else redeemed
   the link first, and the mismatch on the computer's screen is how the person finds out.
3. Until the person confirms, the token is answered `401`. Ask `/api/projects` again every few
   seconds; the first `200` means it was confirmed. If it is not confirmed within two minutes
   the pairing is dropped: start again.

### Frames

A frame is `[kind: 1 byte][stream: 4 bytes, big-endian][payload]`, with at most 32 KiB of
payload. The phone numbers its own streams.

| Kind | From | Payload |
| --- | --- | --- |
| 1 `OPEN` | phone | JSON `{"method","path","headers":[[name,value],…],"ws":false}` |
| 2 `HEAD` | computer | JSON `{"status","headers"}` |
| 3 `DATA` | either | body bytes, or a WebSocket binary message |
| 4 `TEXT` | either | a WebSocket text message (for a terminal: the tab title) |
| 5 `END` | either | nothing; that side has finished sending |
| 6 `RESET` | either | a reason as text; the stream is over |
| 7 `WINDOW` | either | 4 bytes: how many more `DATA` bytes the other side may send |

`path` is exactly what this document describes for a direct connection: `/api/pair/complete`,
`/api/projects`, `/p/<id>/…`, with the bearer token as an `authorization` header in `headers`.
A request is `OPEN`, its body as `DATA`, then `END`; the answer is `HEAD`, `DATA`, `END`. With
`"ws": true` the path is opened as a WebSocket: `HEAD` with status 101, then messages both ways.

Flow control is per stream: the computer sends at most 256 KiB of `DATA` it has not been given
credit for, and gives up on a stream that grants none for 60 seconds. **Send `WINDOW` with the
byte count as you consume `DATA`**, or the stream stops. The computer does the same for request
bodies, which are capped at 1 MiB and must arrive within 30 seconds. **Send a body in frames of
4 KiB or more** (the last may be shorter): a phone that floods the computer with tiny frames is
disconnected. A session may have 16 streams open.

`END` is the only sign that an answer is complete. The relay can cut a session at any frame, so
a stream that stops without `END`, or ends in `RESET`, was cut short: do not use half of it.

The computer lets go of a connection that does not start its handshake within 10 seconds, and
of a session with no stream open for 60 seconds. Keep an event stream open while the app is in
use, and reconnect when it is not.

A phone paired through the relay is reached only through the relay, and one paired on Wi-Fi or
Tailscale only there; its token is refused on the other. Pair again to use the other. When the relay or the computer drops, the
session is gone; connect again and resume streams with `after=<last seq>`.

## The phone page

The first client is a page, not an app: the relay serves it at `/pair`, so scanning the 4G QR
with a phone's camera opens it with nothing to install. Its source is `relay/phone/`. It pairs,
lists the open projects and their lanes, follows one chat lane's turn, sends a message, stops a
turn, and answers permission and question cards. A terminal lane shows its turns and cards, and a
message is typed into the computer's terminal for it (`/api/term/send`); a lane running outside
the app is read-only. A question an agent asks in its own terminal rather
than through Keel's hook is answered there: the page says the lane is waiting when the daemon
knows it (`terminal.attention`, which Codex reports), and Antigravity's own prompt does not
report itself yet, so on the phone such a lane reads as working. It keeps the pairing in the browser's storage
for that origin: anyone holding the unlocked phone can use it, and removing the phone in
Settings › Devices is what ends it.

Not in it yet: stopping a terminal lane, diffs and git, starting or finishing lanes, the preview and
Browser tabs, settings, plans and forms (those cards say "Answer this on the computer"), and
Wi-Fi or Tailscale pairing, because an `https://` page may not call a plain `http://` address.

**What the encryption does and does not promise for the page.** The page seals everything in
the browser before the relay carries it, so the relay as it runs sees no content. But the relay
is also what serves the page, and that is a real limit, stated plainly: whoever controls what
the relay serves (its deploy, its Cloudflare account, its domain) could serve script that takes
a paired phone's token from the browser's storage and then acts as that phone, which means
sending turns and allowing commands on the computer. It would take effect the next time the
page loads. The confirmation step protects the moment of pairing, not a phone already paired.

What narrows it: the page is served with a content policy that runs only the files in the
deploy, with no inline script and no other origin, so nothing short of changing the deploy
does this; and the phone can be removed in Settings › Devices at any time. What removes it is
a client that ships its own code (a native app), which is why the page is a first client and
not the last one. Until then, 4G with the page means trusting Oya's relay deploy the way one
trusts a website one signs in to.

## What this does not do

- **No TLS.** On Wi-Fi the token and everything else travel in clear text. Use Tailscale off a
  network you trust.
- **No push.** The computer must be awake, and on Wi-Fi or Tailscale the phone must be able to
  reach its address.
- **No discovery.** If the computer's address changes (a new Wi-Fi, a new DHCP lease), the phone
  must be paired again; the QR carries the address.
- **Projects that are not open** in the desktop app cannot be reached.
