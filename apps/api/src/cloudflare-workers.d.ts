// Only the runtime surface this Worker uses; workerd provides the implementation.
declare module "cloudflare:workers" {
  export interface SqlStorageCursor<T> {
    toArray(): T[];
    one(): T;
  }
  export interface SqlStorage {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlStorageCursor<T>;
  }
  /** The synchronous SQLite subset of DurableObjectStorage. */
  export interface DurableObjectStorage {
    readonly sql: SqlStorage;
    transactionSync<T>(closure: () => T): T;
  }
  export interface DurableObjectState {
    readonly storage: DurableObjectStorage;
  }
  export abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
}
