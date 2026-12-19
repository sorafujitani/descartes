import { createRemoteJWKSet, jwtVerify } from "jose";
import { Lru } from "./lru.ts";

export interface AccessEnv {
  ACCESS_ISSUER: string;
  ACCESS_AUD: string;
}

const keysets = new Lru<string, ReturnType<typeof createRemoteJWKSet>>(8);
export async function authorize(req: Request, env: AccessEnv) {
  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || !env.ACCESS_AUD || !env.ACCESS_ISSUER) return false;
  try {
    const issuer = env.ACCESS_ISSUER.replace(/\/$/, "");
    let keys = keysets.touch(issuer);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(issuer + "/cdn-cgi/access/certs"));
      keysets.set(issuer, keys);
    }
    await jwtVerify(token, keys, {
      issuer,
      audience: env.ACCESS_AUD,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
    return true;
  } catch {
    return false;
  }
}
