import { defineMiddleware } from "hono/handler";
import { privateHeaders } from "./http.ts";
import { operationOf, RequestMetrics, type RequestReport } from "./metrics.ts";
import { fail, type Repository } from "./repository.ts";

export type ApiEnv = { Variables: { store: Repository; metrics: RequestMetrics } };
export type ResolveRepository<Bindings extends object> = (
  req: Request,
  env: Bindings,
) => Promise<Repository> | Repository;

export const measureRequest = (report?: (report: RequestReport) => void) =>
  defineMiddleware<ApiEnv>(async (c, next) => {
    const metrics = new RequestMetrics();
    const requestId = crypto.randomUUID();
    c.set("metrics", metrics);
    try {
      await next();
    } finally {
      c.header("Server-Timing", metrics.finish());
      c.header("X-Request-ID", requestId);
      // Never log paths, query strings, titles, bodies, credentials or upstream exception messages.
      try {
        report?.({
          event: "api_request",
          requestId,
          operation: operationOf(new URL(c.req.url).pathname, c.req.method),
          method: c.req.method,
          status: c.res.status,
          timings: metrics.timings,
        });
      } catch {
        /* Telemetry cannot fail a save. */
      }
    }
  });

export const requirePrivateRepository = <Bindings extends object>(
  resolve: ResolveRepository<Bindings>,
) =>
  defineMiddleware<ApiEnv & { Bindings: Bindings }>(async (c, next) => {
    c.header("Cache-Control", privateHeaders["Cache-Control"]);
    c.header("X-Content-Type-Options", privateHeaders["X-Content-Type-Options"]);
    const req = c.req.raw;
    const metrics = c.get("metrics");
    const store = await metrics.measure("auth", () => resolve(req, c.env));
    const read = req.method === "GET" || req.method === "HEAD";
    if (!read) {
      const origin = req.headers.get("Origin");
      if (
        req.headers.get("X-Descartes-Write") !== "1" ||
        (origin !== null && origin !== new URL(req.url).origin)
      )
        fail(403, "Invalid write origin.");
    }

    c.set("store", store);
    const privacy = metrics.measure("privacy", () => store.privateOnly({ fresh: !read }));
    if (!read) {
      // Nothing may be written to a repository that has not been confirmed private.
      await privacy;
      await next();
      return;
    }

    // Reads overlap the privacy round trip, but no response leaves before it succeeds.
    privacy.catch(() => {});
    await next();
    await privacy.catch((error: unknown) => {
      // Discard the response and its headers (e.g. an image's long-lived Cache-Control).
      void c.res.body?.cancel().catch(() => {});
      c.res = undefined;
      throw error;
    });
  });
