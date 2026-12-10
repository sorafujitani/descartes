import { Hono } from "hono";
import {
  measureRequest,
  requirePrivateRepository,
  type ApiEnv,
  type ResolveRepository,
} from "./api-middleware.ts";
import { assets } from "./assets.ts";
import { documents } from "./documents.ts";
import { errorResponse, json } from "./http.ts";
import type { RequestReport } from "./metrics.ts";

/** The resolver is the only environment-specific part; demo and production use identical routes. */
export function createApi<Bindings extends object>(
  resolve: ResolveRepository<Bindings>,
  options: { report?: (report: RequestReport) => void } = {},
) {
  return new Hono<ApiEnv & { Bindings: Bindings }>({ strict: true })
    .onError(errorResponse)
    .use("*", measureRequest(options.report))
    .use("*", requirePrivateRepository(resolve))
    .route("/api", documents)
    .route("/api/assets", assets)
    .notFound(() => json({ error: "Not found." }, 404));
}
