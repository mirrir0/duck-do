/**
 * `duck-do` — DuckDB's wasm build, driven in-thread.
 *
 * The library surface is the binding (`DuckDB`) and the store that keeps a
 * database image in key-value storage (`DuckDBStore`). `DuckDBObject` is the
 * reference Durable Object; it is exported separately so importing the library
 * does not pull in `cloudflare:workers`.
 */

export {
  DuckDB,
  DuckDBError,
  type DuckDBConfig,
  type RemoteOptions,
  type RemoteFile,
} from "./duckdb-wasm/bindings.ts";
export { DuckDBStore, type DuckDBStoreOptions, type ImageStorage } from "./store.ts";
export {
  signS3Request,
  s3Url,
  amzDate,
  type S3Credentials,
  type SignedRequest,
} from "./duckdb-wasm/sigv4.ts";
