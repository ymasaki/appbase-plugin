# AppSpec reference: webhooks and sends: bots that answer a chat

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when an
outside service (a chat such as Slack, GitHub, LINE) must start something in the app
by sending a webhook, or a command must send to an outside API by itself (a bot's answer).

## Receiving: `webhooks`

```yaml
# spec/app.yaml
webhooks:
  - id: chat_message                     # the URL ends /api/webhooks/chat_message
    name: チャットのメッセージ
    command: receiveMessage              # a command with via: webhook that creates its record
    signature:
      header: X-Chat-Signature
      secret: CHAT_WEBHOOK_TOKEN
      base64_key: true                   # the secret value is base64: decode it to get the key
      encoding: base64                   # how the signature is written: hex or base64
    delivery: event.message_id           # what tells one delivery from another (optional)
    input:                               # the command's input <- a place in the body
      text: event.body
      room: event.room_id
      account: event.account_id
```

```yaml
# commands/receiveMessage.yaml
id: receiveMessage
name: メッセージを受ける
entity: message
via: webhook
creates: true
allow: [{ role: bot }]
input:
  - { id: text, name: 本文, type: text, required: true }
  - { id: room, name: ルーム, type: text, required: true }
  - { id: account, name: 送った人, type: text }
requires:
  - { expr: "input.text.contains('@bot')", message: ボットあてではありません }
set: { text: input.text, room: input.room, account: input.account }
```

- The service sends `POST https://<app>.<domain>/api/webhooks/<id>` (production) or the same path
  on the staging host. No sign-in: the request is accepted only when its signature is right.
- `id`: lowercase letters, digits and `_`, 1-40 characters. `name`: what the console shows.
- `command`: a command of the spec with `via: webhook` and `creates: true`, used by exactly one
  webhook. The UI, triggers and other commands cannot run it. Every required input is given
  in `input`, from places of the body.
- At most 10 webhooks an app.

### The signature

With `algorithm: hmac_sha256` (the default) the engine computes HMAC-SHA256 with the secret
value as the key and compares it with the signature in the request, in constant time. With
`ed25519` the secret value is the sender's public key (64 hex digits), the 64-byte signature
is checked with Ed25519, and `base64_key` is not written. Nothing else is accepted.

| key | meaning |
|---|---|
| `algorithm` | `hmac_sha256` (default) or `ed25519` |
| `header` | the header holding the signature (exactly one in the request) |
| `secret` | the name of the secret value (`A-Z`, `0-9`, `_`), entered per environment like a connection's; not used by another webhook or a connection |
| `encoding` | `hex` or `base64`: how the signature is written |
| `prefix` | text the header's value starts with, removed before reading (`"v0="`, `"sha256="`), optional; with `header: Authorization` it may not start with `Bearer ` (in any case), the form of a scheduled job's run key |
| `base64_key` | `true`: the secret value is base64 and its decoded bytes are the key; optional (the value's bytes as they are) |
| `signed` | what is signed: `{body}` (the body as received) once, and `{timestamp}` once when `timestamp` is written; default `{body}` |
| `timestamp` | a header with the time in Unix seconds; more than 300 seconds from now is refused |
| `pick` | the header is `key=value` items joined by `,` (spaces around an item and empty items ignored, an item without `=` refused); the values of this key (1 to 5) are the signature, one must match; other keys ignored; not with `prefix` |
| `timestamp_pick` | with `pick`, instead of `timestamp`: the key, exactly once in the same header, holding the time |

| service | `signature` |
|---|---|
| Slack | `{header: X-Slack-Signature, secret: ..., prefix: "v0=", encoding: hex, signed: "v0:{timestamp}:{body}", timestamp: X-Slack-Request-Timestamp}` |
| GitHub | `{header: X-Hub-Signature-256, secret: ..., prefix: "sha256=", encoding: hex}` |
| LINE | `{header: x-line-signature, secret: ..., encoding: base64}` |
| Microsoft Teams (outgoing webhook) | `{header: Authorization, secret: ..., prefix: "HMAC ", base64_key: true, encoding: base64}` |
| Discord (interactions) | `{algorithm: ed25519, header: X-Signature-Ed25519, secret: ..., encoding: hex, signed: "{timestamp}{body}", timestamp: X-Signature-Timestamp}` |
| Stripe | `{header: Stripe-Signature, secret: ..., pick: v1, encoding: hex, signed: "{timestamp}.{body}", timestamp_pick: t}` |
| Meta | as GitHub; Zoom: as Slack with `x-zm-signature` and `x-zm-request-timestamp` |

A service that signs another way (RSA, SHA-1, a JWT, or no signature) cannot be received.
`verify_get: {token, secret, mode, mode_equals, answer}` (Meta: `{token: hub.verify_token, secret:
..., mode: hub.mode, mode_equals: subscribe, answer: hub.challenge}`; `mode`, `mode_equals`
optional, together) answers `GET /api/webhooks/<id>` of a webhook that is on: when the secret value
`secret` (its own name) equals the query `token` and the query `mode` is `mode_equals`, the query
`answer` (1-200 printable ASCII, no space) as text. Else the same empty 404 (`bad_token`).

### Places in the body

- The body is read only after the signature is right: JSON (`application/json`), or a form
  (`application/x-www-form-urlencoded`, every value a text, as Slack's slash commands send).
  At most 64 KiB.
- A place is names joined with `.` (`event.body`), at most 5. On a list, a name of digits (`0`
  to `99`) is the item at that position from 0 (`data.options.0.value`; earlier versions read
  no list item: an existing place onto a list now reads it); on an object it is a key as any
  other. Past the end, or on another value, it is missing. Headers and the query: never.
- A value goes into an input of its type: a text into `text`, `select`, a date or a time; a
  number into `number`, or into `text` as its decimal digits; `true`/`false` into `boolean`.
  A missing place or `null` passes nothing. Anything else (an object, a list, a text for a
  number) fails the delivery: nothing is made. Then the input is checked as for any command.
- `delivery`: a place whose text or whole number names the delivery. A delivery with a name
  already received in the last 90 days is not run again. Without it, the whole body names the delivery (two
  different events with the same body run once).
- `challenge`: a place; when it holds a text, the engine answers that text and runs nothing
  (Slack's URL verification: `challenge: challenge`). Or `{place, equals, answer}`: when the
  place's value equals `equals` (a text, number or `true`/`false`), the engine answers the JSON
  `answer` and runs nothing (Discord's PING: `{place: type, equals: 1, answer: {type: 1}}`).
  Instead of `answer`, `hmac: {token, as, hmac_as}` (`hmac_sha256` only; the body then read as JSON
  only) answers `{<as>: the token place's text, <hmac_as>: its HMAC-SHA256 with the key, lowercase
  hex}`; a text not 1-128 of `A-Za-z0-9_-` fails the delivery (Zoom: `{place: event, equals:
  endpoint.url_validation, hmac: {token: payload.plainToken, as: plainToken, hmac_as: encryptedToken}}`).
- `answer`: a JSON object, the body of the 200 after a delivery is handled, instead of
  `{"outcome": ...}`. It is the same for `done`, `skipped`, `failed` and `duplicate`, so its
  text holds for each (`受け付けました`); a reply that depends on the outcome is a `send`.
  `answer` and `challenge`'s `answer` are fixed (texts in them answered as written), at most 4 KiB.

### Who runs it, and what is recorded

In the management console's 接続 tab, for staging and production separately, the app owner (a
tenant administrator locally) enters the secret value, turns each webhook on and chooses the
member it runs as, from the people the environment is shared with one by one; the tab shows the
URL to give the service. The command runs with that member's rights now, through every check of
a click. A webhook is turned off until it is turned on again when a publication changes what it
can do (the webhook, its command, or a connection the command sends through), or when its secret
value is replaced. Two webhooks of the tenant cannot be on with the same secret value (one for
staging and one for production each need their own).

The tab lists the deliveries of the last 7 days: `done` (with the record), `skipped` (refused
by `requires`: write what the bot ignores as `requires`), `failed` (a value that does not fit,
permissions, a rule), `duplicate`, and requests refused before running (`bad_signature`,
`stale`, `disabled`, `too_large`, `limited`, `bad_token`). Bodies, signatures and headers are not kept.

| answer | when |
|---|---|
| 200 | received: `done`, `skipped`, `failed` and `duplicate` alike (the service should not resend); the body is `{"outcome": ...}`, or `answer` |
| 401 | the signature or the time is wrong, or the secret value is not set |
| 404 | no such webhook in the published version, or turned off; every refused `GET` |
| 413 | a body over 64 KiB |
| 429 | over 60 a minute for the webhook, or 10,000 a day for the environment |
| 503 | the app is publishing or busy (`Retry-After: 5`): the service may resend, and it still runs once |

## Sending from a command: `send`

```yaml
effects:
  - send:
      connection: chat                                  # a connection of app.yaml
      method: POST                                      # one of the connection's methods
      path: "'/rooms/' + input.room + '/messages'"
      form: { body: "'受け付けました'" }
```

- After the command commits, the engine sends the request through the connection at most once,
  as the person who ran the command (the webhook's member, or the person who clicked). A command
  that fails sends nothing. The answer is not used: the connection's send log shows the outcome
  (`ok`, `refused`, `failed`, or `unknown` when it is not known whether it arrived) and the
  command. Nothing is resent.
- `path` (an expression) follows the connection's rules for a path. `query` (names and
  expressions, optional), and one of `json`, `form` (names and expressions) or `text` (an
  expression); none with `GET` or `DELETE`. `json` values are texts, numbers, `true`/`false` or
  `null`; `form` and `query` values are texts. `when` (optional) as for other effects.
- Its expressions read what every expression of the command reads (values before the command,
  with the runner's rights).
- The runner must hold one of the connection's `roles` when it is sent, or it is refused (and
  recorded). The rights list says which commands send through which connection.
- At most 3 `send` effects a command, no `each`, 64 KiB a body. Sends count in the connection's
  limits of the day, with the UI's.

A reply to a later step works the same: a command run from a button (`approve`) with a `send`
effect posts to the room kept in the record (`record.room`).

Discord: the bot posts the reply to the interaction's channel with its token (not the interaction's).
```yaml
connections:                       # app.yaml; the webhook's secret is the app's public key (hex)
  - { id: discord, name: Discord, base_url: https://discord.com/api/v10, methods: [POST], roles: [bot],
      auth: { header: Authorization, prefix: "Bot ", secret: DISCORD_BOT_TOKEN } }
webhooks:
  - id: discord_command
    name: Discord のコマンド
    command: receiveCommand
    signature: { algorithm: ed25519, header: X-Signature-Ed25519, secret: DISCORD_PUBLIC_KEY, encoding: hex, signed: "{timestamp}{body}", timestamp: X-Signature-Timestamp }
    challenge: { place: type, equals: 1, answer: { type: 1 } }
    answer: { type: 4, data: { content: 受け付けました } }      # within Discord's 3 seconds
    delivery: id
    input: { channel: channel_id, text: data.options.0.value }    # a command with one option
# commands/receiveCommand.yaml: effects: [{ send: { connection: discord, method: POST,
#   path: "'/channels/' + input.channel + '/messages'", json: { content: "'記録しました: ' + input.text" } } }]
```

One option only: with several, their order is not fixed, so they cannot be read by position.
