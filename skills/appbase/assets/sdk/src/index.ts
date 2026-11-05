// AppBase SDK: the only way an app UI talks to the platform.
// The app and environment come from the page's host (staging.<app>.<domain>),
// which the platform serves; the UI never chooses them.

export type Op = "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains";

export interface RecordMeta {
  id: string;
  state?: string;
  revision: number;
  created_at: string;
  updated_at: string;
}

export type AppRecord<T = Record<string, unknown>> = T & RecordMeta;

export interface Me {
  user: string;
  name: string;
  roles: string[];
  app: { id: string; name: string; env: string };
}

export interface Member {
  id: string;
  name: string;
  roles: string[];
}

export interface HistoryEntry {
  revision: number;
  action: string;
  actor: string;
  state: string | null;
  at: string;
}

export interface CommandOptions {
  recordId: string;
  expectedRevision?: number;
  input?: Record<string, unknown>;
  /** Generated automatically when omitted, so a retried click is not applied twice. */
  idempotencyKey?: string;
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
  return new URL(".", document.baseURI);
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(new URL(`api/${path}`, base()), {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    const next = location.pathname + location.search;
    location.href = new URL(`login?next=${encodeURIComponent(next)}`, base()).toString();
    throw new AppBaseError("ログインが必要です", 401, "unauthenticated", []);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const resourceFailure = res.status === 429 || (res.status === 503 && ["query_timeout", "control_unavailable"].includes(json.error));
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

export class Collection<T> {
  private filters: { field: string; op: Op; value: unknown }[] = [];
  private sort?: { field: string; dir: "asc" | "desc" };
  private max?: number;

  constructor(private readonly entity: string) {}

  where(field: keyof T & string | "state" | "created_at" | "updated_at", op: Op, value: unknown): Collection<T> {
    const next = this.clone();
    next.filters.push({ field, op, value });
    return next;
  }

  orderBy(field: keyof T & string | "created_at" | "updated_at", dir: "asc" | "desc" = "asc"): Collection<T> {
    const next = this.clone();
    next.sort = { field, dir };
    return next;
  }

  limit(n: number): Collection<T> {
    const next = this.clone();
    next.max = n;
    return next;
  }

  async findMany(): Promise<AppRecord<T>[]> {
    const res = await request<{ records: AppRecord<T>[] }>("POST", `entities/${this.entity}/query`, {
      where: this.filters,
      order: this.sort,
      limit: this.max,
    });
    return res.records;
  }

  get(id: string): Promise<AppRecord<T>> {
    return request("GET", `entities/${this.entity}/${encodeURIComponent(id)}`);
  }

  create(data: Partial<T>): Promise<AppRecord<T>> {
    return request("POST", `entities/${this.entity}`, { data });
  }

  update(id: string, data: Partial<T>, expectedRevision: number): Promise<AppRecord<T>> {
    return request("PATCH", `entities/${this.entity}/${encodeURIComponent(id)}`, { data, expectedRevision });
  }

  async history(id: string): Promise<HistoryEntry[]> {
    const res = await request<{ history: HistoryEntry[] }>("GET", `entities/${this.entity}/${encodeURIComponent(id)}/history`);
    return res.history;
  }

  private clone(): Collection<T> {
    const c = new Collection<T>(this.entity);
    c.filters = [...this.filters];
    c.sort = this.sort;
    c.max = this.max;
    return c;
  }
}

export interface SecretRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Added after the url in app.yaml. Letters, digits and `- . _ ~ : , = +` only; no `%`. */
  path?: string;
  query?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
}

export interface IntegrationRequest {
  operation: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  json?: Record<string, string | number | boolean>;
  form?: Record<string, string>;
  text?: string;
}

export interface SecretResponse {
  /** The outside API's status; a 404 from it is an answer, not a thrown error. */
  status: number;
  body: string;
  requestId?: string;
}

export interface ConnectorRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Added after the service's base URL. Japanese and `!` are fine; no `%`, `.`, `..` or empty parts. */
  path?: string;
  query?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
}

export interface Client {
  me(): Promise<Me>;
  users(): Promise<Member[]>;
  collection<T = Record<string, unknown>>(entity: string): Collection<T>;
  commands: {
    execute<T = Record<string, unknown>>(name: string, options: CommandOptions): Promise<AppRecord<T>>;
  };
  /**
   * Settings the owner sets per environment in the management console.
   * Read-only, and visible to every user of the app: never secrets.
   */
  properties: {
    getAll(): Promise<Record<string, string>>;
    get(key: string): Promise<string | undefined>;
  };
  /**
   * Calls the outside API declared under `secrets` in app.yaml. The engine
   * adds the key: the value never reaches the app.
   */
  secrets: {
    request(key: string, options: SecretRequest): Promise<SecretResponse>;
  };
  /**
   * Calls a service declared under `connectors` in app.yaml, as the account an
   * admin connected in the management console. The token never reaches the app.
   */
  connectors: {
    request(id: string, options: ConnectorRequest): Promise<SecretResponse>;
  };
  integrations: { request(id: string, options: IntegrationRequest): Promise<SecretResponse> };
  logout(): Promise<void>;
}

export function createClient(): Client {
  return {
    me: () => request("GET", "me"),
    users: () => request("GET", "users"),
    collection: <T>(entity: string) => new Collection<T>(entity),
    commands: {
      execute: (name, options) =>
        request("POST", `commands/${name}`, {
          ...options,
          idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
        }),
    },
    properties: {
      getAll: () => request("GET", "properties"),
      get: async (key) => {
        const all = await request<Record<string, string>>("GET", "properties");
        // Only the environment's own keys: never Object.prototype members like "constructor".
        return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : undefined;
      },
    },
    secrets: {
      request: (key, options) => request("POST", `secrets/${encodeURIComponent(key)}/request`, options),
    },
    connectors: {
      request: (id, options) => request("POST", `connectors/${encodeURIComponent(id)}/request`, options),
    },
    integrations: { request: (id, options) => request("POST", `integrations/${encodeURIComponent(id)}/request`, options) },
    async logout() {
      await fetch(new URL("logout", base()), { method: "POST", credentials: "same-origin" });
      location.href = new URL("login", base()).toString();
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
export interface OperatorReport {
  registry_revision: string;
  window: { start: number; end: number; period: number };
  registered_cells: number; complete_cells: number;
  companies: {
    cell_id: string; tenant: string; name: string;
    registered_apps: { id: string; envs: string[] }[];
    status: "complete" | "partial" | "not_started" | "failed" | "timeout" | "contract_mismatch" | "oversized" | "unsupported_contract";
    result: null | {
      observed_at: number; users: number | null;
      environments: OperatorEnvironment[]; missing: string[];
      infrastructure: null | {
        groups: { id: string; title: string; kind: string; limit: number | null; metrics: OperatorMetric[] }[];
        alarms: null | { name: string; state: string; since: number }[];
        missing: string[]; snapshot_end: number;
      };
    };
  }[];
  totals: Record<"requests" | "compute_mb_ms", { complete_total: number | null; known_subtotal: number | null }>;
}
export function createOperatorClient() {
  const read = (path: string, range: "1h" | "24h" | "7d") =>
    request<OperatorReport>("GET", `${path}?range=${encodeURIComponent(range)}`);
  return {
    me: () => request<{ user_id: string }>("GET", "me"),
    overview: (range: "1h" | "24h" | "7d" = "24h") => read("overview", range),
    tenants: (range: "1h" | "24h" | "7d" = "24h") => read("tenants", range),
    usage: (range: "1h" | "24h" | "7d" = "24h") => read("usage", range),
    infrastructure: (range: "1h" | "24h" | "7d" = "24h") => read("infrastructure", range),
  };
}
