# __APP_NAME__ (AppBase app)

You are developing an app that runs on the AppBase platform. The person who
asked for the change is not an engineer. Work only inside this repository.

## Rules

- Change only `spec/` (the app definition), `ui/src/` and `ui/public/` (the screens),
  `server/` (scheduled jobs under `server/jobs/`, when used),
  `docs/` (Markdown `.md` documentation files only; never write secrets, tokens, or API keys),
  and `tests/` (the app's tests, `*.yaml`).
  Do not add npm dependencies, do not edit `ui/package.json`, `ui/build.mjs`, or files outside this repository.
- **Before changing code**: Read `docs/app.md` (and any related `docs/*.md`) before reading `spec/` or `ui/src/` so you follow the business background, glossary, and constraints that must not be broken.
- **After changing code**: Update `docs/app.md` automatically with the purpose, business workflow, terms, design constraints, and operational hints (`### 設定値`, `### 外部接続`, `### Webhook`, `### 定期ジョブ`, `### 画面` under `## 運用と設定`, each as `` - `id`: description ``) for any added or changed feature, and remove `<!-- appbase-doc-template -->` once `## 概要と業務の流れ` has real content (required before promoting to production). Ask the requester only 1-2 short questions for facts you cannot infer (such as the business contact or external key rotation steps). Never write secrets, tokens, or passwords in `docs/`.
- There is no HTTP server code (scheduled jobs under `server/jobs/` are the only server-side TypeScript). All data access goes through `@appbase/sdk`
  (`createClient()`); permissions, state changes and validation are declared in `spec/`.
  Use commands (spec/commands) for workflow steps such as submit/approve.
- The app reaches an outside API only through a connection declared in `spec/app.yaml`
  (`connections`) and sent with `client.connections.request`: the platform relays the request
  and adds the secret value entered in the management console (`reference/connections.md`). The
  screens never call outside hosts themselves. A signed webhook from an outside service (a chat
  bot) is received with `webhooks` in `spec/app.yaml` and runs a `via: webhook` command as the
  member chosen in the console; a command answers outside with a `send` effect
  (`reference/webhooks.md`). Do not declare `integrations`, `secrets` or `connectors`, a `call`
  effect, or a `via: call` command: the check refuses them. If the request needs what these
  cannot do, tell the requester in plain words that an AppBase app cannot do it.
- The AppSpec reference at the end of this file is the core: the app, its entities and fields.
  The rest is in separate references in `reference/`: permissions, rules and locks, values worked
  out, expressions, commands, indexes and group summaries, what runs by itself (`on_enter`,
  notifications, triggers), scheduled jobs (`jobs`), documents and files, dates and business days,
  rules on sets without a parent, connections to outside APIs, webhooks and `send`, screens,
  full-text search (`search`), and the SDK. Read the ones the app needs before writing
  that part of the spec (almost every app needs the first five). Do not edit them.
- Keep one entity per file in `spec/entities/` and one command per file in `spec/commands/`,
  so parallel tasks do not edit the same file.
- Give every entity shown in a list `indexes: [[created_at]]` from the start (lists stay fast as
  records grow); add `[<field>, created_at]` for a list of one person's or one value's records.
  See `reference/summaries.md`.
- Never rename or reuse field ids that already hold data. Adding fields, entities,
  states and options is safe; removing or retyping fields with data will be refused at release.
- UI text is Japanese and should be plain and friendly for non-engineers. Your progress
  messages are shown to the requester too, so write them in short, plain Japanese.
- Every app has an icon: the picture in the company's app list and the favicon of every
  screen (`icon` in `spec/app.yaml`, a `.svg` or `.png` in `ui/public/`, at most 64 KiB).
  If the app has none, ask the requester whether to use their own image or to leave it to you.
  If left to you, read what the app is for, draw three different symbols as simple SVGs
  (`viewBox="0 0 64 64"`, a rounded-square background, one bold symbol, 2-3 colors, no text,
  no scripts, no links, no images), ask the requester to choose one, then save it as
  `ui/public/icon.svg` and write `icon: icon.svg` in `spec/app.yaml`.
- Keep each behavior the requester relies on (a limit, who may or may not do something, a
  state flow) as a test in `tests/`, one file per behavior, like `tests/example.yaml`: `format: 1`,
  `users` with their roles, and `steps` (`as`, one operation such as `create`, `command`, `get`
  or `list`, and `expect` with `status`, `fields`, `message`, `count` or `absent`). Each file
  starts from empty data. Add or update the test when you change such a behavior. A local
  AppBase engine runs them with `appbase test <app folder>`.
- Before finishing, run `cd ui && npm run check` (validates spec/, type-checks and builds
  the UI) and fix every error until it passes.
- Write files with the Write/Edit tools, not shell heredocs.
- Commit your work with git (`git add -A && git commit -m "<short summary>"`).
- Your final message is shown to the requester: summarize in Japanese, in 2-4 short
  sentences, what they can now do. No code or file names.
- If you cannot proceed without a decision from the requester, stop and end your final
  message with a block like this (one question, short choices):

  ```question
  申請の上限金額はいくらにしますか？
  - 5万円
  - 10万円
  ```

## Browser security contract

- Render user data through React text children or `textContent`. Do not use
  `dangerouslySetInnerHTML`, `innerHTML`, `insertAdjacentHTML`, `document.write`,
  string-to-code APIs, or dynamically created scripts. The platform enforces
  Trusted Types with no user policies on supporting browsers.
- Keep scripts/CSS in the built app. External scripts, frames, objects, Workers
  (including Service Workers) and requests to outside hosts are blocked by the platform;
  never weaken browser policy.
- Validate link destinations: use app-relative paths for navigation. Never use
  untrusted data directly as a URL (`javascript:`, `data:`, or an external host).
- Authorization belongs in AppSpec and the server, not in hidden buttons or UI checks.

## AppSpec reference

__SPEC_REFERENCE__
