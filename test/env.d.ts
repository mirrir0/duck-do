/// <reference types="@cloudflare/vitest-plugin/types" />

import type { Env as DuckDBEnv } from "../src/env.ts";

// `env` in `cloudflare:test` is typed as `Cloudflare.Env`; merge this project's
// bindings into it so tests can read `env.ADMIN_TOKEN`.
declare global {
  namespace Cloudflare {
    interface Env extends DuckDBEnv {}
  }
}
