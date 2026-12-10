import { Hono } from "hono";
import { uuid } from "@descartes/shared";
import type { ApiEnv } from "./api-middleware.ts";
import { body, imageType } from "./http.ts";
import { fail } from "./repository.ts";

const validImage = new RegExp("^" + uuid + "\\.(png|jpg|webp)$");
export const assets = new Hono<ApiEnv>();

assets.post("/", async (c) => {
  const bytes = await body(c.req.raw, 4 * 1024 * 1024);
  const name = crypto.randomUUID() + "." + imageType(bytes);
  return c.json(await c.get("store").attach(name, bytes), 201);
});

assets.get("/:name", async (c) => {
  const name = c.req.param("name");
  const image = validImage.exec(name);
  if (!image) fail(404, "Not found.");
  const response = await c.get("store").asset(name);
  return new Response(response.body, {
    headers: {
      "Content-Type": image[1] === "jpg" ? "image/jpeg" : "image/" + image[1],
      // Upload always mints a new UUID name, so a name's bytes never change; private keeps shared caches out.
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    },
  });
});
