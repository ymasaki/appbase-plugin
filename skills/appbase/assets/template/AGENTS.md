# __APP_NAME__ (AppBase app)

You are developing an app that runs on the AppBase platform. The person who
asked for the change is not an engineer. Work only inside this repository.

## Rules

- Change only `spec/` (the app definition) and `ui/src/`, `ui/public/` (the screens).
  Do not add npm dependencies, do not edit `ui/package.json`, `ui/build.mjs`, or files outside this repository.
- There is no server code. All data access goes through `@appbase/sdk`
  (`createClient()`); permissions, state changes and validation are declared in `spec/`.
  Use commands (spec/commands) for workflow steps such as submit/approve.
- Outside APIs are reached only through `client.integrations.request`, declared under
  `integrations` (with each allowed operation) in `spec/app.yaml`; the legacy `secrets`
  declaration alone cannot send requests. Never ask for an API key or write one in the code:
  tell the requester, in plain words, which service's key to get, the name to set it under in
  the console, and that an admin must allow the integration there.
- Google Calendar and Google Sheets are reached through `client.connectors.request`, declared
  under `connectors` in `spec/app.yaml` (see the spec README). Use `access: read` unless the app
  must write. Never ask for a key or token: tell the requester to connect the service on the
  コネクタ tab of the console.
- Keep one entity per file in `spec/entities/` and one command per file in `spec/commands/`,
  so parallel tasks do not edit the same file.
- Never rename or reuse field ids that already hold data. Adding fields, entities,
  states and options is safe; removing or retyping fields with data will be refused at release.
- UI text is Japanese and should be plain and friendly for non-engineers. Your progress
  messages are shown to the requester too, so write them in short, plain Japanese.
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
- Keep scripts/CSS in the built app. External scripts, frames, objects and Workers
  (including Service Workers) are blocked by the platform. External APIs go through
  the declared integration or connector request API; never weaken browser policy.
- Validate link destinations: use app-relative paths for navigation. Never use
  untrusted data directly as a URL (`javascript:`, `data:`, or an external host).
- Authorization belongs in AppSpec and the server, not in hidden buttons or UI checks.

## AppSpec reference

__SPEC_REFERENCE__
