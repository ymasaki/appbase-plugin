/** Types for server/index.ts. AppBase provides the values at invocation time. */
export type Row<T extends object> = T & {
  readonly id: string;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
};

export interface Change {
  revision: number;
  actor: string;
  action: string;
  at: string;
}

export interface Table<T extends object> {
  get(id: string): Promise<Row<T> | null>;
  /** Read in id order. Pass the last id as after for the next page. */
  list(options?: { after?: string; limit?: number }): Promise<Row<T>[]>;
  /** Query a declared index. Range is [gte, lt), limit 1–40. Retry index_building later. */
  query?(name: string, options?: {
    eq?: string;
    gte?: number | string;
    lt?: number | string;
    direction?: "asc" | "desc";
    limit?: number;
    after?: string | null;
  }): Promise<{ rows: Row<T>[]; hasMore: boolean; next: string | null }>;
  create(data: T, id?: string): Promise<Row<T>>;
  update(id: string, patch: Partial<T>, revision?: number): Promise<Row<T>>;
  delete(id: string, revision?: number): Promise<void>;
  history(id: string): Promise<Change[]>;
}

export interface FetchOptions {
  method?: string;
  headers?: Record<string, string> | [string, string][];
  body?: string;
  /** Choose explicitly if more than one connection matches. */
  connection?: string;
}

export interface FetchResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly bodyUsed: boolean;
  readonly headers: Iterable<[string, string]> & {
    get(key: string): string | null;
    has(key: string): boolean;
    entries(): IterableIterator<[string, string]>;
  };
  text(): Promise<string>;
  json(): Promise<unknown>;
}

declare global {
  function fetch(url: string, options?: FetchOptions): Promise<FetchResponse>;
}

export interface Notice {
  to?: string[];
  roles?: string[];
  title: string;
  body?: string;
  email?: boolean;
  table?: string;
  record?: string;
}

export interface DocumentRequest {
  kind: "pdf" | "csv";
  design: string;
  data: unknown;
  assets?: Record<string, string>;
  fileName: string;
  record?: string;
  then: string;
}

export interface Transaction {
  notify(...messages: Notice[]): Promise<void>;
  generate(document: DocumentRequest): Promise<void>;
  attach(id: string): Promise<{ id: string; name: string; size: number; type: string }>;
  table<T extends object = Record<string, unknown>>(name: string): Table<T>;
  deferFetch(url: string, options?: FetchOptions): Promise<string>;
}

export interface Database extends Transaction {
  transaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T>;
}

export interface Context {
  user: { id: string; roles: string[]; screens: string[] | null };
  db: Database;
  deferFetch: Transaction["deferFetch"];
}

/** Scheduled functions can write Markdown only to the spaces and paths granted by an administrator. */
export interface ScheduleContext extends Context {
  knowledge: {
    write(doc: { space: string; path: string; content: string; message?: string }): Promise<{
      id: string; revision: number; unchanged: boolean
    }>;
  };
}
