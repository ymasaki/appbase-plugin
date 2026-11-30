# AppSpec reference: connections to outside APIs

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when an app
reads from or sends to an outside service's API (a chat, a weather service). The UI never talks
to the outside itself (its CSP blocks it): it asks the engine, and the engine sends the request
to a destination declared in `spec/app.yaml`, adding the secret value entered in the management console (by a tenant administrator locally,
by the app owner in the cloud).

## Declaring: `connections`

```yaml
# spec/app.yaml
connections:
  - id: chat                          # lowercase letters, digits and _, 1-40 characters
    name: チャット
    base_url: https://api.chat.example.com/v2
    methods: [GET, POST]              # default [GET]
    roles: [manager]                  # required; everyone only when written: [all_app_users]
    auth: { header: X-Chat-Token, secret: CHAT_TOKEN }
  - id: weather
    name: 天気
    base_url: https://api.example.com/weather/v1
    roles: [all_app_users]
    auth: { query: appid, secret: WEATHER_KEY }
```

- `base_url`: `https://` only, no port (443), an exact ASCII host name: no IP address, no
  userinfo (`user@`), no query, no fragment, no trailing dot. A path is optional; no trailing `/`.
  AppBase's own hosts (apps, the management console, the platform) are refused.
- `methods`: from `GET`, `POST`, `PUT`, `PATCH`, `DELETE`.
- `roles`: ids of the app's `roles`, or `all_app_users`; empty or missing is refused.
- `auth` (none when left out), one of:
  - `{header: <name>, secret: <KEY>, prefix?: <text>}`: a header with `prefix` + the value
    (`{header: Authorization, prefix: "Bearer ", secret: API_TOKEN}`). Not a name that controls
    the exchange (`Host`, `Cookie`, `Content-Type`, `Content-Length`, `Transfer-Encoding`,
    `Connection` and the like) nor one starting `Proxy-` or `X-Forwarded-`.
  - `{query: <name>, secret: <KEY>}`: a query parameter with the value.
  - `{basic: {user: <KEY>, password: <KEY>}}`: Basic authentication.
- A secret's key is written like a property's (`A-Z`, `0-9`, `_`); connections may share a key.
- At most 20 connections an app. `appbase check` names each mistake.

## Calling from the UI

```ts
const res = await client.connections.request("chat", {
  method: "POST",
  path: "/rooms/123456/messages",            // under base_url, starts with /
  query: { force: "1" },                     // optional; string values
  form: { body: "今日の予定は 3 件です" },   // one of json / form / text (not with GET or DELETE)
});
// res: { status: number, body: string }
const data = JSON.parse(res.body);
```

- `status` and `body` are the outside service's; `body` is a UTF-8 string (parse JSON yourself).
  A 4xx or 5xx is returned, not thrown; a 3xx is not followed but returned. The outside
  service's response headers are not returned. Only when the engine refuses or fails does the
  call throw `AppBaseError` (see Refusals).
- `json`, `form` and `text` set `Content-Type`; `Accept` is `*/*`. The caller sets no headers,
  and never the authentication.
- `path` starts with `/` and has only unencoded `A-Za-z0-9` and `-._~/:,=+@`: `%` and every other
  character are refused (so no double encoding); Japanese goes in the query or the body. `.`,
  `..` and empty (`//`) segments are refused. At most 2,000 characters. The URL is `base_url` +
  `path`, and must stay under `base_url`'s path (`/v2` does not allow `/v20`).
- `query`: names with string values, at most 50 pairs and 8 KiB in all, encoded by the engine.
  With `auth: {query: ...}` the caller cannot use that name.

## Limits

| limit | value |
|---|---|
| time | 5 s to connect, 20 s in all |
| size | 1 MiB sent, 1 MiB received (more stops reading: 502); compressed responses are refused |
| sends a day | 1,000 per environment (Japan's day). Counted before sending, also when it then fails |
| sends a minute | 30 per user |
| at once | 2 per user, 4 per environment; more is refused, not queued |

Only HTTPS with the certificate checked, to public addresses only (a name that resolves to any
internal address is refused). The limits are fixed for now.

## Refusals

Checked in this order; when one refuses, nothing is sent.

| status | when | message |
|---|---|---|
| 401 / 403 | not signed in / cannot open the app in this environment | as for other calls |
| 404 | no such connection in the published version | `接続がありません` |
| 403 | the user has none of `roles` | `この接続を使う権限がありません` |
| 403 | the method is not in `methods` | `この接続ではそのメソッドを使えません` |
| 400 | a body with GET or DELETE, two kinds of body, a path or query the rules above refuse | `送る内容が正しくありません（…）` naming what is wrong |
| 409 | not allowed by the tenant's policy, or stopped | `接続が許可されていません` |
| 409 | a secret value it uses is not set | `秘密の値が設定されていません` |
| 429 | the per-minute or at-once limit | `送信の回数が上限に達しました。しばらくしてから送ってください` |
| 429 | the day's limit | `今日の送信の上限（1,000回）に達しました` |
| 502 | the name, the address, the connection or TLS failed, or the response came compressed | `接続先に届きませんでした` |
| 502 | the response is over 1 MiB | `応答が大きすぎます` |
| 504 | no response in time (sent or not, unknown) | `接続先の応答がありませんでした` |
| 503 | the environment's cloud cell cannot send outside yet | `この環境では外部の接続を使えません` |

## Who allows a connection, and who stops an app

The tenant administrator decides the tenant's outside-access policy on the organization page
(外部アクセス): 全面許可 (every declared public destination) or 申請制. Under 申請制 a connection
needs no request when its app owner is on the tenant's list of people, or its `base_url` matches
a listed URL pattern (`https://` with a leading `*.` in the host and a trailing `/*` only, e.g.
`https://*.example.com/api/*`); any other connection needs the app owner's request
(`appbase.mjs request`), which the tenant administrator approves or rejects. An approval holds
for the connection's current destination, methods, roles and kind of authentication; a
declaration that changes them needs a new request (a change of `name` alone does not).

Until each declared connection is allowed, staging, production, rollback and resume are refused
with `external_access_required`, naming the connections. Where the environment cannot check the
tenant's policy yet, a version declaring connections is refused the same way
(`この環境ではまだ外部アクセスの方針を確かめられません`, reason `unavailable`; no request helps);
a version without connections publishes as before. Taking access away (a narrower policy,
a removed person or pattern, a revoked approval) stops the publication of the app environments it
affects (公開停止: the app answers 503) with the reason in the console; once allowed again, the
app owner resumes it (再開).

In the management console's 接続 tab, for staging and production separately, the app owner:

- enters each secret value (pasted, never shown again; can be removed);
- stops and resumes a connection (a send already under way finishes), and stops and resumes the
  whole app environment, with a reason;
- reads the send log, newest first: when, who, which command (a command's `send`), connection,
  method and path (query names, never values), outcome (`ok` with the status, `refused` with its
  reason, `failed`, `unknown`), sizes and time; no bodies, kept 90 days.

The tenant administrator can stop any app environment of the tenant from the organization page,
with a reason; each side lifts only its own stop. Moving an app to another cell does not carry
secret values: enter them again there. The 権限 tab and `appbase check --rights` show, per role,
which connections it may use to send which methods where.

## What is guaranteed, and what is not

- Secret values never appear in AppBase's responses, logs or database (they are stored
  encrypted). A response containing the value, or the form actually sent (with `prefix`, the
  Basic `base64(user:password)`, the encoded query value), has it replaced with `***`. A
  destination that transforms the credentials and sends them back cannot be masked: do not
  allow such a destination.
- Anyone holding the roles (and any screen they open) can use the key within the allowed
  `base_url` and methods as often as the limits allow, for any operation the destination accepts.
- A send is outside commands' transactions and guarantees. Nothing is resent automatically; when
  it is not known whether the request arrived (a timeout after sending), the log says `unknown`.
- A command's `send` effect ([webhooks.md](webhooks.md)) is queued with the command and sent at
  most once after it commits, as the person who ran it, through the same checks and limits.

## Example: posting to a chat service from a button

With the `chat` connection declared above (`methods` with `POST`):

```tsx
async function post(roomId: string, text: string) {
  const res = await client.connections.request("chat", {
    method: "POST", path: `/rooms/${roomId}/messages`, form: { body: text },
  });
  if (res.status >= 400) throw new Error(`chat: ${res.status} ${res.body}`);
  return JSON.parse(res.body).message_id;
}
// <button onClick={() => post("123456", summary)}>チャットへ送る</button>
```

The app owner pastes the API token as `CHAT_TOKEN` in each environment, and requests `chat`
(`appbase.mjs request`) unless the tenant's policy already allows it.

Not available yet: services that need OAuth (Google Calendar), per-user connections, files.
