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

export interface Member {
  id: string;
  name: string;
  roles: string[];
}

/**
 * Someone who can open this app environment, with the attributes (company, department,
 * employee number...) the tenant administrator shows to members. Empty when the one reading is a
 * guest from outside the company.
 */
export interface Person extends Member {
  attributes: Record<string, string>;
}

/** One page of people, by id; `next` is where the following page starts (`null` at the end). */
export interface PeoplePage {
  people: Person[];
  next: string | null;
}

/** An attribute the tenant shows to members: its key and display name. */
export interface UserAttribute {
  key: string;
  label: string;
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
    close.addEventListener("click", () => notice.remove());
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

// Actions may have committed earlier transactions even when a later step failed.
// Never replay one after a transport error, a release switch or a sign-in.
function retryDelay(method: string, status: number, json: { error?: unknown; reason?: unknown } | undefined, retryAfter: string | null | undefined, attempt: number): number | undefined {
  const code = json?.error;
  if (method !== "GET") return undefined;
  const safe = (status === 503 && code === "publishing") ||
    (status === 429 && code === "concurrency_limited") ||
    (status === 503 && (code === "control_unavailable" || json === undefined)) ||
    status === 502 || status === 504;
  if (!safe) return undefined;
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) return Math.min(Number(retryAfter) * 1000, RETRY_MAX_WAIT_MS);
  // Jitter keeps many clients from returning at the same moment.
  return Math.min(Math.round(500 * 2 ** attempt * (1 + Math.random() * 0.25)), RETRY_MAX_WAIT_MS);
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

async function request<T>(method: string, path: string, body?: unknown, operatorLogin?: "login"): Promise<T> {
  watchActivity();
  const url = new URL(`api/${path}`, base());
  // Serialized once so every retry sends exactly the same bytes.
  const init: RequestInit = {
    method,
    credentials: "same-origin",
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  // Monotonic where there is one: a changed wall clock must not stretch the window.
  const clock = () => globalThis.performance?.now?.() ?? Date.now();
  const started = clock();
  const reading = method === "GET";
  // Gives up when the next attempt would start after the window, instead of waiting for nothing.
  const wait = async (delay: number | undefined): Promise<boolean> => {
    if (delay === undefined || clock() - started + delay > RETRY_WINDOW_MS) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    // A suspended tab wakes long after its timer: never send a write that late.
    return clock() - started <= RETRY_WINDOW_MS;
  };
  let reconnected = false;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (error) {
      // A failed connection says nothing about whether a write ran, so only reads are repeated.
      if (method === "GET" && await wait(retryDelay(method, 502, undefined, undefined, attempt))) continue;
      throw error;
    }
    if (res.status === 401) {
      // The engine sets the document base to the declared screen entry.
      const next = operatorLogin ? location.pathname + location.search : new URL(document.baseURI).pathname;
      const loginPath = operatorLogin ?? "api/login";
      const loginUrl = new URL(`${loginPath}?next=${encodeURIComponent(next)}`, base()).toString();
      const unauthenticated = new AppBaseError("ログインが必要です", 401, "unauthenticated", []);
      if (reconnected) throw unauthenticated;
      // No window to sign in with: the page moves to the sign-in as before.
      if (typeof window === "undefined" || typeof window.open !== "function") {
        location.href = loginUrl;
        throw unauthenticated;
      }
      const before = knownUser;
      const user = await reconnect(loginUrl);
      if (user === undefined) throw unauthenticated;
      if (before !== undefined && user !== "" && user !== before) {
        // Someone else signed in: nothing of the earlier person's page is kept or sent.
        location.reload();
        throw new AppBaseError("別の人でログインしました", 401, "reauthenticated", []);
      }
      if (user !== "") knownUser = user;
      // A write is never sent again by itself: another tab may have signed someone else in
      // between this check and the write. What was typed stays; the person sends it again.
      if (!reading) {
        throw new AppBaseError("ログインし直しました。もう一度操作してください", 401, "reauthenticated", []);
      }
      reconnected = true;
      continue;
    }
    let parsed = true;
    const json = await res.json().catch(() => { parsed = false; return {}; });
    if (!res.ok) {
      if (await wait(retryDelay(method, res.status, parsed ? json : undefined, res.headers?.get("Retry-After"), attempt))) continue;
      // A connection's own send limits (#128) are the app's answer to show, not the platform being busy.
      const connectionLimit = ["daily_limit", "send_limit"].includes(json.error);
      const resourceFailure = (res.status === 429 && !connectionLimit) || (res.status === 503 && ["query_timeout", "control_unavailable", "publishing"].includes(json.error));
      const error = new AppBaseError(
        json.message ?? (resourceFailure ? "処理が混み合っています。時間をおいて再試行してください" : res.statusText),
        res.status, json.error ?? (res.status === 429 ? "rate_limited" : "error"), json.details ?? [],
        typeof json.request_id === "string" ? json.request_id : typeof json.requestId === "string" ? json.requestId : undefined,
        typeof json.retryable === "boolean" ? json.retryable : undefined,
      );
      if (resourceFailure) showResourceError(error);
      throw error;
    }
    return json as T;
  }
}

export interface Client {
  me(): Promise<Me>;
  users(): Promise<Member[]>;
  /**
   * The people who can open this app environment (the same as `users()`), with the attributes
   * the tenant shows to members, like a directory. A guest reading sees no one's attributes.
   */
  people: {
    /** One page (100 at most, by id). */
    list(options?: { after?: string; limit?: number }): Promise<PeoplePage>;
    /** Every page, one after another. */
    all(): Promise<Person[]>;
    /** One person; `AppBaseError` 404 for someone who cannot open the app. */
    get(id: string): Promise<Person>;
    /** The attributes shown, in the tenant's order. */
    attributes(): Promise<UserAttribute[]>;
  };
  /** Invoke one exported action with a JSON value. */
  call<T = unknown>(name: string, input?: unknown): Promise<T>;
  /**
   * Settings a tenant administrator (in the cloud, the app owner) sets per environment in the
   * management console.
   * Read-only, and visible to every user of the app: never secrets.
   */
  properties: {
    getAll(): Promise<Record<string, string>>;
    get(key: string): Promise<string | undefined>;
  };
  /** The person's notifications, newest first (100 at most). */
  notifications: {
    list(options?: { unread?: boolean }): Promise<Notification[]>;
    /** Marks the given ones read, or all of them. */
    markRead(ids: string[] | "all"): Promise<number>;
  };
  files: {
    /** Pass the returned id to the action that attaches the file. */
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
    users: () => request("GET", "users"),
    people: {
      list: (options = {}) => {
        const query = new URLSearchParams();
        if (options.after !== undefined) query.set("after", options.after);
        if (options.limit !== undefined) query.set("limit", String(options.limit));
        const text = query.toString();
        return request("GET", text ? `people?${text}` : "people");
      },
      all: async () => {
        const out: Person[] = [];
        let after: string | undefined;
        for (;;) {
          const query = after === undefined ? "people" : `people?${new URLSearchParams({ after })}`;
          const page = await request<PeoplePage>("GET", query);
          out.push(...page.people);
          if (page.next === null || page.next === after) return out;
          after = page.next;
        }
      },
      get: (id) => request("GET", `people/${encodeURIComponent(id)}`),
      attributes: async () => (await request<{ attributes: UserAttribute[] }>("GET", "user-attributes")).attributes,
    },
    async call<T>(name: string, input: unknown = null) {
      if (!/^[a-z][A-Za-z0-9_]{0,63}$/.test(name)) {
        throw new TypeError("関数名を確認してください");
      }
      return request<T>("POST", `call/${name}`, input);
    },
    properties: {
      getAll: () => request("GET", "properties"),
      get: async (key) => {
        const all = await request<Record<string, string>>("GET", "properties");
        // Only the environment's own keys: never Object.prototype members like "constructor".
        return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : undefined;
      },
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

/** Server-authorized platform reads. Exporting this client never grants a capability. */
export interface OperatorEnvironment {
  app: string; env: string;
  state: "active" | "maintenance" | "unpublished" | "unknown";
  records: number | null; members: number | null;
  requests: number | null; compute_mb_ms: number | null;
}
export interface OperatorMetric {
  key: string; label: string; unit: string; value: number | null;
  failed: boolean; snapshot: boolean; series: [number, number][];
}
export interface OperatorCatalogPage {
  catalog_id: string;
  apps: { id: string; envs: string[] }[];
  total: number;
  next_cursor: string | null;
}
export interface OperatorPageQuery {
  /** A registered cell ID, never a function ARN. */
  cell: string;
  cursor?: string;
  prefix?: string;
}
export type OperatorTotals = Record<"requests" | "compute_mb_ms", { complete_total: number | null; known_subtotal: number | null }>;
export interface OperatorReport {
  registry_revision: string;
  window: { start: number; end: number; period: number };
  registered_cells: number; complete_cells: number;
  companies: {
    cell_id: string; tenant: string; name: string;
    /** Legacy complete inventory. Catalog replies carry only result.page.apps. */
    registered_apps: { id: string; envs: string[] }[];
    registered_app_count?: number;
    registered_environment_count?: number;
    status: "complete" | "partial" | "not_started" | "failed" | "timeout" | "contract_mismatch" | "oversized" | "unsupported_contract";
    result: null | {
      observed_at: number; users: number | null;
      environments: OperatorEnvironment[]; missing: string[];
      page?: OperatorCatalogPage;
      /** Whole-cell totals, independent of the displayed page. */
      totals?: OperatorTotals;
      infrastructure: null | {
        groups: { id: string; title: string; kind: string; limit: number | null; metrics: OperatorMetric[] }[];
        alarms: null | { name: string; state: string; since: number }[];
        missing: string[]; snapshot_end: number;
      };
    };
  }[];
  totals: OperatorTotals;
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
  const first = text.replace(/^[ \u3000]+/, "").charAt(0);
  return first !== "" && "=+-@\t\r\n＝＋－＠".includes(first);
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
  return (options.bom === false ? "" : "\uFEFF") + lines.map((l) => `${l}\r\n`).join("");
}

/** Saves CSV text as a file in the browser (`name` should end with .csv). */
export function downloadCsv(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function createOperatorClient() {
  const read = (path: string, range: "1h" | "24h" | "7d", page?: OperatorPageQuery) => {
    const query = new URLSearchParams({ range });
    if (page) {
      query.set("cell", page.cell);
      if (page.cursor !== undefined) query.set("cursor", page.cursor);
      if (page.prefix !== undefined) query.set("prefix", page.prefix);
    }
    return request<OperatorReport>("GET", `${path}?${query}`, undefined, "login");
  };
  return {
    me: () => request<{ user_id: string }>("GET", "me", undefined, "login").then((me) => remember(me, me.user_id)),
    overview: (range: "1h" | "24h" | "7d" = "24h", page?: OperatorPageQuery) => read("overview", range, page),
    tenants: (range: "1h" | "24h" | "7d" = "24h", page?: OperatorPageQuery) => read("tenants", range, page),
    usage: (range: "1h" | "24h" | "7d" = "24h", page?: OperatorPageQuery) => read("usage", range, page),
    infrastructure: (range: "1h" | "24h" | "7d" = "24h", page?: OperatorPageQuery) => read("infrastructure", range, page),
  };
}
