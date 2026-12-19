import { configured, production, review } from "./access";
import { authenticate, callback, pair, response, start } from "./auth";
import { digest } from "./crypto";
import { webhook } from "./webhook";
import type { Env } from "./env";
import type { PresenceResult } from "./presence-types";
export { Presence } from "./presence";
export { Pairing } from "./pairing";

async function parse(
  request: Request,
): Promise<Record<string, unknown> | null> {
  if (
    request.headers.get("content-type")?.split(";")[0].trim() !==
    "application/json"
  )
    return null;
  const size = Number(request.headers.get("content-length") ?? "NaN");
  if (!Number.isSafeInteger(size) || size < 2 || size > 2048) return null;
  try {
    const body = await request.json<Record<string, unknown>>();
    return body && typeof body === "object" && !Array.isArray(body)
      ? body
      : null;
  } catch {
    return null;
  }
}
function result(value: PresenceResult) {
  if ("error" in value)
    return response(
      value,
      {
        unauthorized: 401,
        invalid_event: 400,
        too_many_tabs: 409,
        test_in_progress: 409,
        reauthorize: 401,
        unavailable: 503,
      }[value.error],
    );
  return response(value);
}
async function route(request: Request, env: Env): Promise<Response> {
  const { origin, pathname, searchParams } = new URL(request.url);
  const method = request.method;
  if (
    production(env) &&
    !["TLSv1.2", "TLSv1.3"].includes(String(request.cf?.tlsVersion))
  )
    return response({ error: "tls_1_2_required" }, 403);
  if (pathname === "/health" && method === "GET")
    return response({
      ok: true,
      shadow:
        env.SHADOW_MODE !== "false" || (production(env) && !configured(env)),
      ...(production(env) ? { ready: configured(env) } : {}),
      trialConfigured: !!(env.LIVE_DEVICE_HASH || env.LIVE_UNTIL_MS),
    });
  if (origin !== env.ORIGIN) return response({ error: "wrong_origin" }, 403);
  if (pathname === "/zoom/deauthorize") return webhook(request, env);
  if (
    (production(env) && pathname === "/review") ||
    pathname === "/connect" ||
    pathname === "/oauth/callback" ||
    pathname === "/api/pair"
  ) {
    const { success } = await env.AUTH_LIMIT.limit({
      key: request.headers.get("CF-Connecting-IP") ?? "local",
    });
    if (!success) return response({ error: "slow_down" }, 429);
    if (!configured(env)) return response({ error: "setup_pending" }, 503);
    if (pathname === "/review") return review(request, env);
    if (pathname === "/connect" && method === "GET")
      return start(env, searchParams.get("challenge") ?? "");
    if (pathname === "/oauth/callback" && method === "GET")
      return callback(request, env);
    if (pathname === "/api/pair" && method === "POST") {
      const body = await parse(request);
      return typeof body?.code === "string" && typeof body.verifier === "string"
        ? pair(env, body.code, body.verifier)
        : response({ error: "invalid_pairing" }, 400);
    }
    return response({ error: "invalid_method" }, 405);
  }
  if (pathname.startsWith("/api/")) {
    if (production(env) && !configured(env))
      return response({ error: "setup_pending" }, 503);
    const auth = await authenticate(request, env);
    if (!auth) return response({ error: "unauthorized" }, 401);
    const user = env.PRESENCE.getByName(auth.user);
    if (method === "GET" && pathname === "/api/status") {
      const state = await user.status(auth.device);
      return "error" in state
        ? result(state)
        : response({ ...state, deviceHash: await digest(auth.device) });
    }
    if (method !== "POST") return response({ error: "invalid_method" }, 405);
    const body = await parse(request);
    if (!body) return response({ error: "invalid_request" }, 400);
    if (pathname === "/api/revoke")
      return result(await user.revoke(auth.device));
    if (pathname === "/api/disconnect")
      return result(await user.disconnect(auth.device));
    if (pathname === "/api/event") {
      const { tabId, seq, active } = body;
      if (
        typeof tabId !== "string" ||
        typeof seq !== "number" ||
        typeof active !== "boolean"
      )
        return response({ error: "invalid_event" }, 400);
      return result(await user.event(auth.device, { tabId, seq, active }));
    }
    return response({ error: "not_found" }, 404);
  }
  if (env.ASSETS && (method === "HEAD" || method === "GET"))
    return env.ASSETS.fetch(request);
  if (pathname === "/" && method === "GET")
    return new Response("Tallylight · Private pilot", {
      headers: { "content-type": "text/plain;charset=utf-8" },
    });
  return response({ error: "not_found" }, 404);
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const r = await route(request, env);
      const output = new Response(r.body, r);
      output.headers.set("X-Content-Type-Options", "nosniff");
      output.headers.set("X-Frame-Options", "DENY");
      output.headers.set("Referrer-Policy", "no-referrer");
      if (!output.headers.has("Content-Security-Policy"))
        output.headers.set(
          "Content-Security-Policy",
          "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
        );
      return output;
    } catch {
      return response({ error: "unavailable" }, 503);
    }
  },
} satisfies ExportedHandler<Env>;
