# AppSpec reference: screens: several screens in one app

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when one app
has screens for different people on the same data: a screen where members file requests and a
screen where managers handle them. Keep them in one app: they share the data, the roles and the
releases. Separate apps cannot read each other's data.

## Declaring: `screens`

```yaml
# spec/app.yaml
screens:
  - { id: main, name: 経費の申請 }
  - { id: admin, name: 経費の管理 }
```

| key | meaning |
|---|---|
| `id` | lowercase identifier (`a-z`, `0-9`, `_`, starting with a letter), at most 30 characters. `api` is reserved |
| `name` | display name, shown on the service site and in the management console |

Optional; when written, 1 to 10 screens with different ids. The first screen opens at `/`, every other one at `/<id>/`. An app without
`screens` has one screen, `{id: main, name: <the app's name>}`: keep `main` as the first screen's
id when adding screens to an app that is already shared, since its sharing is the sharing of `main`.
The engine handles app APIs and sign-in under `/api/`. Screen ids can include `login`, `logout`, and `auth`.

## Who opens a screen

The spec does not say who opens a screen. The app owner shares each screen in the management
console (共有), as an app is shared today: with people one by one, each with roles, or with
everyone in the organization or every account, with roles. A person's roles are the roles of every
screen they may open, put together. Those roles decide, as always, what they read and change: a
screen gives no rights to data. Someone who may open only `admin` reads exactly what their roles
allow, whichever screen sends the request.

A range lets many people in: `client.users()` then refuses (`413`) when more than 1,000 people
may open the app, rather than return part of them. In the cloud, a guest opens a screen shared
with every account from a direct link to it; guests do not use the service site.

The engine sends a screen's pages and non-public files only to people who may open it. Someone who may not gets
`403` for its page, SPA paths, dotfiles, `.svg`, `.json`, and `.map`; a request for `/` itself from someone who
may not open the first screen and may open another is sent to that one. Canonical public static assets
(`.js`, `.mjs`, `.css`, `.png`, `.jpg`, `.jpeg`, `.ico`, `.woff2`) are served without login or screen permission checks
while keeping app suspension checks (`503`). All screens share the app's host, sign-in and session, so a screen is
not a boundary against the app's own code: keep anything sensitive out of static assets and behind roles in the spec.

Publishing refuses a version that removes a screen that is still shared (someone shared with it
other than the app owner, a range other than 共有した人だけ, or an invitation not used yet), and a
version that removes a role a range gives. Stop sharing it in the console first.

## Building the screens

Each screen is its own page with its own `index.html`: the first screen's build goes in
`ui/dist/`, every other screen's in `ui/dist/<id>/`, with the assets only it uses (`index.html`, SPA routes,
and non-public files under `ui/dist/<id>/` are sent only to people who may open that screen). A path inside a screen without a file and
without an extension gets that screen's `index.html`, so each screen can route on its own paths.
Each screen's `index.html` is served with the screen's path as `<base href>`, the app's favicon, and
`?v=<build>` on a quoted `src` of `<script>` or `href` of `<link rel="stylesheet">`/`"modulepreload"` naming a
`.js`, `.mjs` or `.css` file of the same screen by a plain path: the browser keeps those until a publication
changes them. A script whose file name appears in any script of the build keeps its URL. Do not import the
page's own script again by a URL built without that `?v=` (from its file name): it would run a second time.
Publishing refuses a build without an `index.html` for each declared screen. Link between screens
with plain links (`<a href="/admin/">`), and show only the links to screens the person may open:

```ts
const me = await client.me();
me.screens; // [{ id: "main", name: "経費の申請", path: "/" }, { id: "admin", name: "経費の管理", path: "/admin/" }], only those they may open
```
