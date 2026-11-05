# AppSpec v0

An app is a directory with a declarative spec and a UI:

```
spec/app.yaml             app id, name, roles
spec/entities/<id>.yaml   one entity (data type) per file
spec/commands/<id>.yaml   one business command per file
ui/                       React + TypeScript, talks to the platform only through @appbase/sdk
ui/dist/                  build output that gets installed
```

Validate with `appbase check <app-dir>`. The validator is the source of truth
(`engine/crates/appspec`); unknown keys are rejected.

## app.yaml

| key | meaning |
|---|---|
| `id` | lowercase identifier, at most 63 characters, not `www`. Names the app's hosts: `<id>.<domain>` (production), `staging.<id>.<domain>`; `_` becomes `-` in host names |
| `name` | display name |
| `format` | `0` |
| `roles` | list of `{id, name}`; users get roles per app environment |
| `secrets` | outside APIs the app calls (see SDK), optional |
| `connectors` | connected services such as Google Calendar (see SDK), optional |

Each entry of `secrets`:

| key | meaning |
|---|---|
| `key` | name of the API key; the owner sets its value in the console |
| `url` | `https://` base URL of the API. Calls stay under it. Letters, digits and `- . _ ~ : , = +` in the path |
| `header`, `prefix` | how the key is sent; default `Authorization` and `"Bearer "` |
| `headers` | other fixed headers, not secret (e.g. `anthropic-version: "2023-06-01"`) |
| `methods` | allowed of GET POST PUT PATCH DELETE; default all |
| `roles` | roles that may call it; default everyone who can open the app |

Each entry of `connectors`:

| key | meaning |
|---|---|
| `id` | `google_calendar` or `google_sheets` |
| `access` | `read` (default, GET only) or `write` |
| `roles` | roles that may call it; default everyone who can open the app |

## Entity

| key | meaning |
|---|---|
| `id`, `name` | identifier and display name |
| `fields` | list of fields (below) |
| `owner_field` | a `user` field with `editable: false`; set to the creator, used by `rows: own` |
| `states` | `{initial, values: [{id, name}]}`. Stored as the record's `state`; only commands change it |
| `permissions` | `read`, `create`, `update`: lists of grants |

Field: `id`, `name`, `type` (`text` `number` `boolean` `date` `select` `user`),
`required`, `editable` (default true; false means only commands write it),
`min`/`max` (number), `max_length` (text), `options` (select).
Reserved ids: `id`, `state`, `revision`, `created_at`, `updated_at`.

Grant: `role`, `rows` (`all` default, or `own`), `states` (update only: record must be in one of these).
A member's effective rights are the union of grants for their roles.

## Command

A command is the only way to change `state` and non-editable fields. It runs in one
transaction: permission check, state check, optional revision check, `requires`,
assignments, history, idempotency.

| key | meaning |
|---|---|
| `id` | camelCase, called as `client.commands.execute("<id>", ...)` |
| `entity` | target entity |
| `allow` | grants (same shape as entity grants) |
| `from` | states the record must be in (empty = any) |
| `to` | resulting state |
| `input` | fields the caller passes (`user` type not allowed) |
| `requires` | conditions `{field, op, value, message}`; `field` may be `state` or `$input.<id>`; `value` may be `$user` (with `eq`/`ne` on a user field, e.g. "applicant ne $user" forbids self-approval) |
| `set` | assignments `{field, value}`; value is a literal, `$user`, `$now` (date) or `$input.<id>` |

Operators: `eq` `ne` `gt` `gte` `lt` `lte` (number/date) `contains` (text).

## SDK

```ts
import { createClient } from "@appbase/sdk";
const client = createClient();
const rows = await client.collection<Expense>("expense").where("amount", "gte", 5000).orderBy("amount", "desc").findMany();
await client.collection<Expense>("expense").create({ title, amount });
await client.commands.execute("approveExpense", { recordId, expectedRevision });
const notice = await client.properties.get("notice_text");   // string | undefined
```

`client.properties` reads the environment's properties, which the owner sets in the
management console (staging and production each have their own). They are read-only
for apps and visible to every user of the app, so never put secrets in them.
To call an outside API, declare an `integration` and its operations as described in
[外部連携（ローカル版）](#外部連携ローカル版). Saving a secret does not approve network access.
The legacy `secrets` declaration alone cannot send requests. Never put a key in the
UI, spec or a property; the owner enters its value in the management console.

Google Calendar and Sheets are `connectors`, not `secrets`. An admin connects a Google
account in the console; the app never sees a token and needs no key:

```ts
const res = await client.connectors.request("google_sheets", {
  method: "GET",
  path: "/spreadsheets/SPREADSHEET_ID/values/シート1!A1:C10",   // after the service's base URL
});
const { values } = JSON.parse(res.body);
```

Base URLs: `https://www.googleapis.com/calendar/v3`, `https://sheets.googleapis.com/v4`.
Every call runs as the connected account, so everyone allowed to call it reaches all of
that account's calendars or spreadsheets within `access`; limit `roles` to who needs it.

The console can also run a command on schedule (triggers), as a member the owner
chooses and with that member's permissions; the app does nothing to support it.

The platform owns login, sessions and the app/environment boundary. People sign in
with their AppBase account on the service site and open the apps shared with them;
who may open each environment (only people it is shared with, everyone in the
organization, or every account including guests) and which roles they get are set by
organization admins, not by the app. `client.users()` lists everyone who can open it. The UI never
passes tenant, app or environment ids, and is served with a CSP that blocks
outside scripts and requests.

## 外部連携（ローカル版）

`app.yaml` に `integrations` を宣言し、管理者が環境ごとに許可します。認証不要でも許可が必要です。ブラウザから外部への直接fetchは許可しません。

```yaml
integrations:
  - id: weather
    title: 天気API
    base_url: https://api.example.com/v1
    roles: []
    all_app_users: true
    operations:
      - id: forecast
        method: GET
        path: /forecast
        query: [city]
```

```ts
const result = await client.integrations.request('weather', {
  operation: 'forecast', query: { city: '東京' }
});
// result.status / result.body。外部HTTPエラーも結果として返る。自動再試行しない。
```

認証付き接続は `auth: {secret: WEATHER_KEY, header: Authorization, prefix: 'Bearer '}` を追加し、秘密の値を管理画面で保存します。保存操作と外部連携の許可は別です。

操作の `body_type` は省略時none、JSONはjson、フォームはform、文字列はtext。JSON/formには `fields: {quantity: number, product: string}` と `required: [product]` を宣言し、未宣言項目は拒否します。JSONの型はstring/number/boolean、formはstringだけです。SDKはそれぞれ `json`/`form`/`text` を指定します。

`path: /items/{item}` のパラメーターは `params: {item: 'abc'}`。安全なASCIIセグメントだけに限定します。固定 `headers` と `dynamic_headers: [X-Request-ID]` を宣言でき、後者の値はSDKの `headers` で指定します。認証headerや通信制御headerは上書きできません。

旧 `client.secrets.request` は `legacy_secret_key` で接続に結び、method/path/query/bodyに一致する操作が厳密に1つある場合だけ通ります。既存の広いURL承認は移行されず、対応する接続と操作の宣言・再許可まで送信を拒否します。クラウド版は未対応です。

制限・失敗・移行条件: [外部URL連携設計](../docs/external-fetch-design.md)。外部APIが受け取ったデータを回収することや、timeoutした更新の未実行は保証できません。
