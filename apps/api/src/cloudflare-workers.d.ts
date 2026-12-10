// Only the runtime surface this Worker uses; workerd provides the implementation.
declare module "cloudflare:workers" {
  /** The asynchronous key-value subset of DurableObjectStorage. */
  export interface DurableObjectStorage {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T, options?: { allowUnconfirmed?: boolean }): Promise<void>;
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
