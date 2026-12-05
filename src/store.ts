/**
 * A DuckDB database whose image lives in key-value storage.
 *
 * This is the reusable half of `DuckDBObject`: open the module, restore the
 * image, run statements, serve quack, snapshot back to chunks. The Durable
 * Object adds routes and an alarm; a host that already has storage can use the
 * store directly.
 *
 * The image is chunked because a Durable Object value is capped at 128 KiB and
 * a database is not. `snapshot()` checkpoints first, so what is stored is a
 * self-contained database file, not a pile of blocks.
 */

import { DuckDB } from "./duckdb-wasm/bindings.ts";

/** The storage the image and token need. `ctx.storage` satisfies this. */
export interface ImageStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: ArrayBuffer | string | number): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export interface DuckDBStoreOptions {
  storage: ImageStorage;
  /** The path DuckDB opens. It is also the snapshot key. */
  path?: string;
  /** Where the quack token is kept. */
  tokenKey?: string;
  /** Prefix for the image chunks. */
  imagePrefix?: string;
  /** Bytes per stored chunk. Keep under the storage value limit. */
  chunkBytes?: number;
  /** A token to use instead of loading or generating one. */
  token?: string;
}

const DEFAULT_PATH = "/data/duck.duckdb";
const DEFAULT_TOKEN_KEY = "quack:token";
const DEFAULT_IMAGE_PREFIX = "image";
const DEFAULT_CHUNK_BYTES = 96 * 1024;

export class DuckDBStore {
  readonly path: string;
  readonly #storage: ImageStorage;
  readonly #tokenKey: string;
  readonly #imagePrefix: string;
  readonly #chunkBytes: number;

  #db: DuckDB | null = null;
  #token: string | null = null;
  #ready: Promise<void> | null = null;

  constructor(options: DuckDBStoreOptions) {
    this.#storage = options.storage;
    this.path = options.path ?? DEFAULT_PATH;
    this.#tokenKey = options.tokenKey ?? DEFAULT_TOKEN_KEY;
    this.#imagePrefix = options.imagePrefix ?? DEFAULT_IMAGE_PREFIX;
    this.#chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
    this.#token = options.token ?? null;
  }

  /** The module, once opened. */
  get db(): DuckDB | null {
    return this.#db;
  }

  /** Open the database, restoring the stored image when there is one. */
  async open(): Promise<DuckDB> {
    if (!this.#ready) {
      this.#ready = this.#init().catch((error) => {
        this.#ready = null;
        this.#db = null;
        throw error;
      });
    }
    await this.#ready;
    return this.#db!;
  }

  async #init(): Promise<void> {
    const db = await DuckDB.create();

    const count = (await this.#storage.get<number>(`${this.#imagePrefix}:chunks`)) ?? 0;
    if (count > 0) {
      const parts: Uint8Array[] = [];
      for (let i = 0; i < count; i++) {
        const chunk = await this.#storage.get<ArrayBuffer>(`${this.#imagePrefix}:${i}`);
        if (chunk) parts.push(new Uint8Array(chunk));
      }
      const total = parts.reduce((n, part) => n + part.byteLength, 0);
      if (total > 0) {
        const image = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          image.set(part, offset);
          offset += part.byteLength;
        }
        db.restore({ [this.path]: image });
      }
    }

    db.open(this.path);

    if (!this.#token) {
      this.#token = (await this.#storage.get<string>(this.#tokenKey)) ?? null;
    }
    if (!this.#token) {
      this.#token = randomHex(32);
      await this.#storage.put(this.#tokenKey, this.#token);
    }

    this.#db = db;

    // First boot: the seed is blank, so persist the (empty) database.
    if (count === 0) await this.persist();
  }

  /** The quack token for this store. */
  async token(): Promise<string> {
    await this.open();
    return this.#token!;
  }

  /** Run a statement on the synchronous entry point. */
  query(sql: string): Uint8Array {
    if (!this.#db) throw new Error("duckdb: store is not open");
    return this.#db.query(sql);
  }

  /** Run a statement on the entry point that may suspend on network I/O. */
  async queryAsync(sql: string): Promise<Uint8Array> {
    if (!this.#db) throw new Error("duckdb: store is not open");
    return this.#db.queryAsync(sql);
  }

  /**
   * Answer one quack protocol request.
   *
   * The server is created on first use with this store's token; a cold start
   * recreates it from the stored token.
   */
  /**
   * Answer one quack request on the entry point that may suspend.
   *
   * A quack statement can itself reach the network (`cypher(url, …)` on the
   * remote DuckDB does), so the server must run through the promising export.
   */
  async quackHandleAsync(request: Uint8Array, peer: string): Promise<Uint8Array> {
    if (!this.#db) throw new Error("duckdb: store is not open");
    if (!this.#token) throw new Error("duckdb: store has no quack token");
    return this.#db.quackHandleAsync(request, peer, this.#token);
  }

  /**
   * Checkpoint and store the image.
   *
   * Returns false rather than throwing when the checkpoint cannot run — most
   * often because a quack transaction is still open.
   */
  async persist(): Promise<boolean> {
    const db = this.#db;
    if (!db) return false;
    try {
      const image = db.snapshot()[this.path];
      if (!image) return true;
      const count = Math.ceil(image.byteLength / this.#chunkBytes);
      for (let i = 0; i < count; i++) {
        const slice = image.slice(i * this.#chunkBytes, (i + 1) * this.#chunkBytes);
        await this.#storage.put(`${this.#imagePrefix}:${i}`, slice.buffer as ArrayBuffer);
      }
      const previous = (await this.#storage.get<number>(`${this.#imagePrefix}:chunks`)) ?? 0;
      await this.#storage.put(`${this.#imagePrefix}:chunks`, count);
      for (let i = count; i < previous; i++) await this.#storage.delete(`${this.#imagePrefix}:${i}`);
      return true;
    } catch {
      return false;
    }
  }
}

function randomHex(bytes: number): string {
  const buffer = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(buffer, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
