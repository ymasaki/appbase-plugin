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

export type BinaryData = Uint8Array | ArrayBuffer;

export interface FetchOptions {
  method?: string;
  headers?: Record<string, string> | [string, string][];
  body?: string;
  /** Choose explicitly if more than one connection matches. */
  connection?: string;
}

/** Only immediate requests can send binary data. */
export interface ImmediateFetchOptions extends Omit<FetchOptions, "body"> {
  body?: string | BinaryData;
}

export interface FetchHeaders extends Iterable<[string, string]> {
  get(key: string): string | null;
  has(key: string): boolean;
  entries(): IterableIterator<[string, string]>;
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
  bytes(): Promise<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface FileMeta {
  id: string;
  name: string;
  size: number;
  type: string;
  sha256: string;
  created_at: string;
}

export interface FileFetchOptions extends ImmediateFetchOptions {
  /** Override the stored filename (defaults to Content-Disposition or URL basename). */
  name?: string;
  /** Override the stored media type (defaults to Content-Type or extension). */
  type?: string;
}

export interface FileFetchResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: FetchHeaders;
  readonly file: FileMeta | null;
}

export interface ZipEntry {
  path: string;
  size: number;
  compressedSize: number;
  isDir: boolean;
}

export interface ExtractedZipEntry {
  path: string;
  file: FileMeta;
}

export type ZipCreateEntry =
  | { path: string; fileId: string }
  | { path: string; data: string | BinaryData };

export interface ServerFiles {
  /** Save text or binary bytes (up to 1.5 MiB) directly into app file storage. Call outside db.transaction. */
  save(input: { name: string; type?: string; data: string | BinaryData }): Promise<FileMeta>;
  /** Download an external file (up to 25 MiB) through an approved connection directly into app file storage. */
  fetch(url: string, options?: FileFetchOptions): Promise<FileFetchResponse>;
  /** Fetch metadata for an attached file, or null if missing/deleted. */
  meta(id: string): Promise<FileMeta | null>;
  /** List attached files in id order (default 50, max 100 per page). */
  list(options?: { after?: string; limit?: number }): Promise<FileMeta[]>;
  /** Read raw bytes (up to 1.5 MiB per call; use offset/length for larger files). */
  read(id: string, options?: { offset?: number; length?: number }): Promise<Uint8Array>;
  /**
   * Read and decode text (up to 1.5 MiB per call; supports utf-8, shift_jis, cp932, euc-jp,
   * iso-2022-jp, etc.). ISO-2022-JP requires a whole-file read. For large UTF-8 files,
   * create `const decoder = new TextDecoder("utf-8")` once. Concatenate the results of
   * `decoder.decode(chunk, { stream: true })` for each `read()` chunk, then append `decoder.decode()`.
   */
  readText(id: string, options?: { encoding?: string; offset?: number; length?: number }): Promise<string>;
  /**
   * Delete an attached file. Blocks new AppBase lookups/downloads immediately; on cloud, once 600s
   * have passed since file creation, the Worker writes an S3 delete marker (prior versions follow
   * bucket retention) and asynchronously drops the DB row and releases quota (already-issued
   * presigned GET URLs may remain valid for up to 60 seconds until expiry).
   */
  delete(id: string): Promise<boolean>;
  /** List entries inside a stored ZIP archive (max 500 entries). */
  listZip(id: string): Promise<ZipEntry[]>;
  /** Read a single entry from a stored ZIP archive as raw bytes (up to 1.5 MiB). */
  readZipEntry(id: string, path: string): Promise<Uint8Array>;
  /** Read a single entry from a stored ZIP archive decoded as text (up to 1.5 MiB). */
  readZipEntryText(id: string, path: string, encoding?: string): Promise<string>;
  /** Extract entries from a stored ZIP archive into app file storage (max 500 files / 100 MiB total). */
  extractZip(id: string, options?: { paths?: string[]; maxEntries?: number }): Promise<ExtractedZipEntry[]>;
  /** Create a new ZIP archive in app file storage from stored file IDs or inline data (max 25 MiB output). */
  zip(input: { name: string; entries: ZipCreateEntry[] }): Promise<FileMeta>;
}

export interface ServerUtilities {
  decodeText(data: BinaryData, encoding?: string): Promise<string>;
  encodeText(text: string, encoding?: string): Promise<Uint8Array>;
  gzip(data: string | BinaryData): Promise<Uint8Array>;
  gunzip(data: BinaryData): Promise<Uint8Array>;
  sha256(data: string | BinaryData): Promise<string>;
  hmacSha256(key: string | BinaryData, data: string | BinaryData, encoding?: "hex" | "base64"): Promise<string>;
  uuid(): Promise<string>;
  parseCsv(text: string, options?: { headers?: false; delimiter?: string }): Promise<string[][]>;
  parseCsv(text: string, options: { headers: true; delimiter?: string }): Promise<Record<string, string>[]>;
}

export interface ServerProperties {
  getAll(): Promise<Record<string, string>>;
  get(key: string): Promise<string | undefined>;
}

/** Someone who can open this app environment, and the attributes (department, employee number...)
 * the tenant administrator shows to members. Empty when a guest from outside the company calls. */
export interface Person {
  id: string;
  name: string;
  roles: string[];
  attributes: Record<string, string>;
}

/** The people who can open this app environment now. Return only the names a screen needs: what a
 * function returns reaches everyone who may call it. Call it outside a transaction. */
export interface ServerPeople {
  /** One page, by id, at most 100; `next` is where the following page starts (`null` at the end). */
  list(options?: { after?: string; limit?: number }): Promise<{ people: Person[]; next: string | null }>;
  all(): Promise<Person[]>;
  /** `null` when they cannot open the app. */
  get(id: string): Promise<Person | null>;
  /** The attributes shown to members: key and display name. */
  attributes(): Promise<{ key: string; label: string }[]>;
}

declare global {
  function fetch(url: string, options?: ImmediateFetchOptions): Promise<FetchResponse>;
  /** Kept in the app's log: read it on the console's ログ page or with `appbase.mjs logs`. */
  interface Console {
    debug(...values: unknown[]): void;
    log(...values: unknown[]): void;
    info(...values: unknown[]): void;
    warn(...values: unknown[]): void;
    error(...values: unknown[]): void;
  }
  var console: Console;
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
  /** Queue a request with a text body or no body. Use fetch outside the transaction for binary data. */
  deferFetch(url: string, options?: FetchOptions): Promise<string>;
}

export interface Database extends Transaction {
  transaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T>;
}

export interface Context {
  user: { id: string; roles: string[]; screens: string[] | null };
  db: Database;
  deferFetch: Transaction["deferFetch"];
  files: ServerFiles;
  util: ServerUtilities;
  properties: ServerProperties;
  people: ServerPeople;
}

/** Scheduled functions can write Markdown only to the spaces and paths granted by an administrator. */
export interface ScheduleContext extends Context {
  knowledge: {
    write(doc: { space: string; path: string; content: string; message?: string }): Promise<{
      id: string; revision: number; unchanged: boolean
    }>;
  };
}
