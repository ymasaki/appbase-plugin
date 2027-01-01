// Browser SDK. AppBase selects the tenant, app and environment from the signed-in page.
export interface Me {
  user: string;
  name: string;
  roles: string[];
  app: { id: string; name: string; env: string };
  screens?: Screen[];
  attributes?: Record<string, string>;
}

/** A screen of the app: its id, display name and entry path (`/` or `/<id>/`). */
export interface Screen {
  id: string;
  name: string;
  path: string;
}

export interface Notification {
  id: string;
  table: string;
  record: string;
  action: string;
  title: string;
  body: string;
  created_at: string;
  read: boolean;
}

export interface FileRef {
  id: string;
  name?: string;
  size?: number;
  type?: string;
}

export class AppBaseError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details: string[],
    readonly requestId?: string,
    readonly retryable?: boolean,
  ) {
    super(message);
    this.name = "AppBaseError";
  }
}

// An SDK-owned, non-modal notice keeps application form state and focus intact.
let resourceNotice: { dialog: HTMLDialogElement; message: HTMLParagraphElement; reference: HTMLParagraphElement } | undefined;
function showResourceError(error: AppBaseError): void {
  if (typeof document === "undefined" || !document.body) return;
  if (!resourceNotice?.dialog.isConnected) {
    const notice = document.createElement("dialog");
    notice.id = "appbase-resource-notice";
    notice.open = true;
    notice.setAttribute("role", "alert");
    notice.setAttribute("aria-label", "処理を実行できませんでした");
    Object.assign(notice.style, {
      position: "fixed", top: "16px", left: "16px", right: "16px", bottom: "auto",
      margin: "0 auto", width: "calc(100% - 32px)", maxWidth: "32rem",
      boxSizing: "border-box", maxHeight: "calc(100dvh - 32px)", overflow: "auto", zIndex: "2147483647",
    });
    const message = document.createElement("p");
    const reference = document.createElement("p");
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "閉じる";
    close.addEventListener("click", () => {
      notice.remove();
      if (resourceNotice?.dialog === notice) resourceNotice = undefined;
    });
    notice.append(message, reference, close);
    document.body.append(notice);
    resourceNotice = { dialog: notice, message, reference };
  }
  resourceNotice.message.textContent = error.message;
  resourceNotice.reference.textContent = error.requestId ? `問い合わせ番号: ${error.requestId}` : "";
}

function base(): URL {
  return new URL("/", location.origin);
}

const RETRY_WINDOW_MS = 30_000;
const RETRY_MAX_WAIT_MS = 4_000;

interface ErrorResponse {
  error?: string;
  message?: string;
  details?: string[];
  request_id?: unknown;
  requestId?: unknown;
  retryable?: unknown;
}

function transientResponse(status: number, json?: ErrorResponse): boolean {
  return status === 502 || status === 504 ||
    (status === 429 && json?.error === "concurrency_limited") ||
    (status === 503 && (json === undefined || json?.error === "publishing" || json?.error === "control_unavailable"));
}

let knownRelease: string | undefined;
let releaseNotice: HTMLDialogElement | undefined;
function showReleaseNotice(): void {
  if (typeof document === "undefined" || !document.body || releaseNotice?.isConnected) return;
  const notice = document.createElement("dialog");
  notice.id = "appbase-release-notice";
  notice.open = true;
  notice.setAttribute("role", "status");
  notice.setAttribute("aria-label", "新しいバージョンが公開されました");
  Object.assign(notice.style, {
    position: "fixed", top: "16px", left: "16px", right: "16px", bottom: "auto",
    margin: "0 auto", width: "calc(100% - 32px)", maxWidth: "32rem",
    boxSizing: "border-box", zIndex: "2147483647",
  });
  const message = document.createElement("p");
  message.textContent = "新しいバージョンが公開されました。入力中の内容を保存してから再読み込みしてください。";
  const reload = document.createElement("button");
  reload.type = "button";
  reload.textContent = "再読み込み";
  reload.addEventListener("click", () => location.reload());
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "閉じる";
  close.addEventListener("click", () => {
    notice.remove();
    if (releaseNotice === notice) releaseNotice = undefined;
  });
  notice.append(message, reload, close);
  document.body.append(notice);
  releaseNotice = notice;
}

function observeRelease(res: Response): void {
  const tag = res.headers?.get("X-AppBase-Release")?.trim();
  if (!tag) return;
  if (knownRelease === undefined) {
    knownRelease = tag;
  } else if (knownRelease !== tag) {
    knownRelease = tag;
    showReleaseNotice();
  }
}

// Monotonic where there is one: a changed wall clock must not stretch the window.
const clock = () => globalThis.performance?.now?.() ?? Date.now();

async function waitForRetry(started: number, attempt: number, retryAfter?: string | null): Promise<boolean> {
  // Jitter keeps many clients from returning at the same moment.
  const requested = retryAfter && /^\d+$/.test(retryAfter.trim())
    ? Number(retryAfter) * 1000
    : Math.round(500 * 2 ** attempt * (1 + Math.random() * 0.25));
  const delay = Math.min(requested, RETRY_MAX_WAIT_MS);
  if (clock() - started + delay > RETRY_WINDOW_MS) return false;
  await new Promise<void>((resolve) => setTimeout(resolve, delay));
  // A suspended tab can wake long after its timer.
  return clock() - started <= RETRY_WINDOW_MS;
}

function responseFailure(res: Response, json: ErrorResponse = {}) {
  // A connection's own send limits (#128) are the app's answer to show.
  const code = json.error ?? (res.status === 429 ? "rate_limited" : "error");
  const resourceFailure = (res.status === 429 && code !== "daily_limit" && code !== "send_limit") ||
    (res.status === 503 && ["query_timeout", "control_unavailable", "publishing"].includes(code));
  const error = new AppBaseError(
    json.message ?? (resourceFailure ? "処理が混み合っています。時間をおいて再試行してください" : res.statusText),
    res.status, code, json.details ?? [],
    typeof json.request_id === "string" ? json.request_id : typeof json.requestId === "string" ? json.requestId : undefined,
    typeof json.retryable === "boolean" ? json.retryable : undefined,
  );
  return { error, resourceFailure };
}

// --- When the session ends (docs/design/native-login/session-lifetime.md, #319) ------------------------------
// A session lasts an hour without activity and twelve hours from typing the password. Only the
// person's own activity moves the hour; an expired session is signed in again in a small window,
// so this page and what was typed into it stay as they are.

/** The person this page has seen through `me()`: compared after signing in again, so the page reloads when someone else did. */
let knownUser: string | undefined;
function remember<T>(me: T, user: unknown): T {
  if (typeof user === "string" && user) knownUser = user;
  return me;
}
const ACTIVITY_EVERY_MS = 5 * 60_000;
let lastActivity = Number.NEGATIVE_INFINITY;
let watching = false;

/** Tells the server, at most every five minutes, that the person is acting on this page. */
function watchActivity(): void {
  if (watching || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  watching = true;
  const report = () => {
    const now = Date.now();
    if (now - lastActivity < ACTIVITY_EVERY_MS) return;
    lastActivity = now;
    void fetch(new URL("api/me", base()), { credentials: "same-origin", headers: { "X-AppBase-Activity": "1" } }).catch(() => undefined);
  };
  for (const type of ["pointerdown", "keydown", "wheel"]) document.addEventListener(type, report, { capture: true, passive: true });
}

let reconnectNotice: HTMLDialogElement | undefined;
function hideReconnect(): void {
  reconnectNotice?.remove();
  reconnectNotice = undefined;
}
/** A notice that keeps the page as it is: what was typed is not saved yet, and how to go on. */
function showReconnect(failed: boolean, again: () => void, close: () => void): void {
  hideReconnect();
  if (typeof document === "undefined" || !document.body) return close();
  const notice = document.createElement("dialog");
  notice.id = "appbase-signin-notice";
  notice.open = true;
  notice.setAttribute("role", "alert");
  Object.assign(notice.style, {
    position: "fixed", top: "16px", left: "16px", right: "16px", bottom: "auto",
    margin: "0 auto", width: "calc(100% - 32px)", maxWidth: "32rem", boxSizing: "border-box", zIndex: "2147483647",
  });
  const message = document.createElement("p");
  message.textContent = failed
    ? "ログインできませんでした。入力した内容はまだ保存されていません。"
    : "ログインの有効期限が切れました。入力した内容はまだ保存されていません。";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "ログインし直す";
  retry.addEventListener("click", again);
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.textContent = "閉じる";
  dismiss.addEventListener("click", close);
  notice.append(message, retry, dismiss);
  document.body.append(notice);
  reconnectNotice = notice;
}

/** Who is signed in on this host now: their id, "" when the answer names none, or undefined. */
async function signedIn(): Promise<string | undefined> {
  try {
    const res = await fetch(new URL("api/me", base()), { credentials: "same-origin" });
    if (!res.ok) return undefined;
    const me = await res.json().catch(() => ({}));
    return typeof me.user === "string" ? me.user : typeof me.user_id === "string" ? me.user_id : "";
  } catch {
    return undefined;
  }
}

/** The sign-in screens' own paths: a window still on one of them has not finished. */
const SIGNIN_PATH = /^\/(?:auth\/|login(?:\/|$)|api\/)/;
let reconnecting: Promise<string | undefined> | undefined;

/**
 * Signs in again in a small window and resolves with who is signed in afterwards, or undefined
 * when the person gave up. Done only once the window is back on this host outside the sign-in
 * screens and this page's own `me` answers. Every caller waiting meanwhile shares one window.
 */
function reconnect(loginUrl: string): Promise<string | undefined> {
  reconnecting ??= new Promise<string | undefined>((resolve) => {
    let popup: Window | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    // Checks of `me` that failed after the window came back: a few more, then it is given up.
    let misses = 0;
    let busy = false;
    const done = (user: string | undefined) => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      hideReconnect();
      try { popup?.close(); } catch { /* already gone */ }
      resolve(user);
    };
    const offer = (failed: boolean) => showReconnect(failed, open, () => done(undefined));
    const look = async () => {
      if (busy) return;
      busy = true;
      try {
        if (!popup || popup.closed) {
          clearInterval(timer);
          timer = undefined;
          const user = await signedIn();
          return user === undefined ? offer(true) : done(user);
        }
        let here = "";
        try {
          if (popup.location.origin === location.origin && !SIGNIN_PATH.test(popup.location.pathname)) here = popup.location.href;
        } catch { /* still on the central sign-in host */ }
        if (!here) return;
        const user = await signedIn();
        if (user !== undefined) return done(user);
        if (++misses < 3) return;
        clearInterval(timer);
        timer = undefined;
        try { popup.close(); } catch { /* already gone */ }
        offer(true);
      } finally {
        busy = false;
      }
    };
    function open() {
      hideReconnect();
      misses = 0;
      popup = window.open(loginUrl, "appbase-signin", "popup,width=480,height=720");
      if (!popup) return offer(false);
      timer = setInterval(() => void look(), 500);
    }
    open();
  }).finally(() => { reconnecting = undefined; });
  return reconnecting;
}

async function signInAgain(reconnected: boolean): Promise<void> {
  const unauthenticated = new AppBaseError("ログインが必要です", 401, "unauthenticated", []);
  if (reconnected) throw unauthenticated;
  // The engine sets the document base to the declared screen entry.
  const next = new URL(document.baseURI).pathname;
  const loginUrl = new URL(`api/login?next=${encodeURIComponent(next)}`, base()).toString();
  if (typeof window === "undefined" || typeof window.open !== "function") {
    location.href = loginUrl;
    throw unauthenticated;
  }
  const before = knownUser;
  const user = await reconnect(loginUrl);
  if (user === undefined) throw unauthenticated;
  if (before !== undefined && user !== "" && user !== before) {
    location.reload();
    throw new AppBaseError("別の人でログインしました", 401, "reauthenticated", []);
  }
  if (user !== "") knownUser = user;
}

// A write may have committed even after a transport error or release switch. Another tab
// may also change the signed-in user. Only a read can be repeated without the person.
async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  watchActivity();
  const url = new URL(`api/${path}`, base());
  const init: RequestInit = {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  const started = clock();
  const reading = method === "GET";
  let reconnected = false;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (error) {
      if (reading && await waitForRetry(started, attempt)) continue;
      throw error;
    }
    observeRelease(res);
    if (res.status === 401) {
      await signInAgain(reconnected);
      if (!reading) {
        throw new AppBaseError("ログインし直しました。もう一度操作してください", 401, "reauthenticated", []);
      }
      reconnected = true;
      continue;
    }
    if (res.ok) return res.json().catch(() => ({}));
    const json: ErrorResponse | undefined = await res.json().catch(() => undefined);
    if (reading && transientResponse(res.status, json) && await waitForRetry(started, attempt, res.headers?.get("Retry-After"))) continue;
    const { error, resourceFailure } = responseFailure(res, json);
    if (resourceFailure) showResourceError(error);
    throw error;
  }
}

export interface Client {
  me(): Promise<Me>;
  /** Invoke one exported action with a JSON value. */
  call<T = unknown>(name: string, input?: unknown): Promise<T>;
  /** The person's notifications, newest first (100 at most). */
  notifications: {
    list(options?: { unread?: boolean }): Promise<Notification[]>;
    /** Marks the given ones read, or all of them. */
    markRead(ids: string[] | "all"): Promise<number>;
  };
  files: {
    /** Only what the server's uploads.file allows. Pass the returned id to the action that attaches the file. */
    upload(file: Blob, name?: string): Promise<FileRef>;
    /** The server authorizes each download through downloads.file. */
    url(id: string): string;
  };
  logout(): Promise<void>;
}

async function sha256(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function uploadFile(file: Blob, name?: string): Promise<FileRef> {
  const type = file.type;
  const started = await request<{ id: string; upload: { method: string; url: string; headers: Record<string, string> } }>("POST", "files", {
    name: name ?? (file instanceof File ? file.name : "file"),
    size: file.size,
    type,
    sha256: await sha256(file),
  });
  // The browser sets the length itself; every other signed header is sent as given.
  const headers = Object.fromEntries(Object.entries(started.upload.headers).filter(([k]) => !["content-length", "host"].includes(k.toLowerCase())));
  const target = new URL(started.upload.url, base());
  const sent = await fetch(target, { method: started.upload.method, credentials: target.origin === location.origin ? "same-origin" : "omit", headers, body: file });
  if (!sent.ok) {
    const json = await sent.json().catch(() => ({}));
    throw new AppBaseError(json.message ?? "ファイルを送れませんでした", sent.status, json.error ?? "upload_failed", json.details ?? []);
  }
  return request<FileRef>("POST", `files/${started.id}/complete`, {});
}

export function createClient(): Client {
  return {
    me: () => request<Me>("GET", "me").then((me) => remember(me, me.user)),
    async call<T>(name: string, input: unknown = null) {
      if (!/^[a-z][A-Za-z0-9_]{0,63}$/.test(name)) {
        throw new TypeError("関数名を確認してください");
      }
      return request<T>("POST", `call/${name}`, input);
    },
    notifications: {
      list: async (options) =>
        (await request<{ notifications: Notification[] }>("GET", `notifications${options?.unread ? "?unread=1" : ""}`)).notifications,
      markRead: async (ids) =>
        (await request<{ read: number }>("POST", "notifications/read", ids === "all" ? { all: true } : { ids })).read,
    },
    files: {
      upload: uploadFile,
      url: (id) => {
        if (!/^[a-f0-9]{32}$/.test(id)) throw new TypeError("ファイルIDを確認してください");
        return new URL(`api/files/${id}`, base()).toString();
      },
    },
    async logout() {
      // /api/login may redirect to the central sign-in host. Navigate there as a page,
      // rather than following it as a fetch outside the app's connect-src policy.
      const response = await fetch(new URL("api/logout", base()), { method: "POST", credentials: "same-origin", redirect: "manual" });
      if (!response.ok && response.type !== "opaqueredirect") throw new Error("ログアウトできませんでした");
      location.href = new URL("api/login", base()).toString();
    },
  };
}

/** The most rows `toCsv` writes, as many as `findAll` reads by default. */
export const MAX_CSV_ROWS = 10000;

/** One column of a CSV: its header and a field name or a function of the row. */
export interface CsvColumn<R> {
  header: string;
  value: keyof R | ((row: R) => unknown);
}

/**
 * Whether a text would start a formula in a spreadsheet (OWASP CSV Injection): its first
 * character, after leading spaces (ASCII or ideographic), is one of = + - @, a tab, CR or LF,
 * or a full-width ＝ ＋ － ＠. The same rule as the platform's CSV (docs/generation-design.md §17.2).
 */
function startsFormula(text: string): boolean {
  let i = 0;
  const len = text.length;
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 0x20 || c === 0x3000) {
      i++;
      continue;
    }
    return (
      c === 0x3d || // '='
      c === 0x2b || // '+'
      c === 0x2d || // '-'
      c === 0x40 || // '@'
      c === 0x09 || // '\t'
      c === 0x0d || // '\r'
      c === 0x0a || // '\n'
      c === 0xff1d || // '＝'
      c === 0xff0b || // '＋'
      c === 0xff0d || // '－'
      c === 0xff20 // '＠'
    );
  }
  return false;
}

function csvField(value: unknown): string {
  let text: string;
  if (value === null || value === undefined) {
    text = "";
  } else if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    // Numbers are written as they are: a negative number is not a formula.
    text = String(value);
  } else {
    text = typeof value === "string" ? value : JSON.stringify(value);
    if (startsFormula(text)) text = `'${text}`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * The rows as CSV text: a header line, then one line per row, each ended by CRLF, fields with a
 * comma, quote or line break quoted (RFC 4180), text that could start a formula prefixed with '
 * (guarding a file opened as it is in a spreadsheet, not one edited and saved again). With a
 * UTF-8 BOM unless `{ bom: false }`. At most 10,000 rows (more throws). Pass `findAll()`'s records for all of a list (the fields the
 * reader cannot read are not there). For Shift_JIS, use a `type: csv` template on the server.
 */
export function toCsv<R>(rows: readonly R[], columns: readonly CsvColumn<R>[], options: { bom?: boolean } = {}): string {
  if (rows.length > MAX_CSV_ROWS) {
    throw new Error(`a CSV takes at most ${MAX_CSV_ROWS} rows (${rows.length}); narrow the filters`);
  }
  const read = (row: R, c: CsvColumn<R>) => (typeof c.value === "function" ? c.value(row) : row[c.value]);
  const lines = [columns.map((c) => csvField(c.header)).join(",")];
  for (const row of rows) lines.push(columns.map((c) => csvField(read(row, c))).join(","));
  return (options.bom === false ? "" : "\uFEFF") + lines.join("\r\n") + "\r\n";
}

/** Saves CSV text as a file in the browser (`name` should end with .csv). */
export function downloadCsv(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
