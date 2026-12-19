import { response, userName } from "./auth";
import type { Env } from "./env";

const utf8 = new TextEncoder();
const bad = () => response({ error: "invalid_event" }, 400);
const denied = () => response({ error: "unauthorized" }, 401);

// Verify Zoom's signature on the original bytes before interpreting any fields.
// https://developers.zoom.us/docs/api/webhooks/
export async function webhook(request: Request, env: Env) {
  if (request.method !== "POST")
    return response({ error: "invalid_method" }, 405);
  if (!env.ZOOM_WEBHOOK_SECRET)
    return response({ error: "setup_pending" }, 503);
  const length = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(length) || length < 2 || length > 16384)
    return bad();
  const timestamp = request.headers.get("x-zm-request-timestamp") ?? "";
  const signature = request.headers.get("x-zm-signature") ?? "";
  if (
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(Date.now() - Number(timestamp) * 1000) > 300000 ||
    !/^v0=[0-9a-f]{64}$/.test(signature)
  )
    return denied();
  const key = await crypto.subtle.importKey(
    "raw",
    utf8.encode(env.ZOOM_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const raw = new Uint8Array(await request.arrayBuffer());
  const prefix = utf8.encode("v0:" + timestamp + ":");
  const message = new Uint8Array(prefix.length + raw.length);
  message.set(prefix);
  message.set(raw, prefix.length);
  const mac = Uint8Array.from(signature.slice(3).match(/../g)!, (x) =>
    parseInt(x, 16),
  );
  if (!(await crypto.subtle.verify("HMAC", key, mac, message))) return denied();
  let body: { event?: string; payload?: Record<string, unknown> };
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return bad();
  }
  if (!body?.payload) return bad();
  if (body.event === "endpoint.url_validation") {
    const { plainToken } = body.payload;
    if (typeof plainToken !== "string" || !plainToken) return bad();
    const bytes = await crypto.subtle.sign(
      "HMAC",
      key,
      utf8.encode(plainToken),
    );
    const encryptedToken = Array.from(new Uint8Array(bytes), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    return response({ plainToken, encryptedToken });
  }
  if (body.event !== "app_deauthorized") return bad();
  const { user_id, client_id, deauthorization_time } = body.payload;
  if (
    !client_id ||
    (client_id !== env.ZOOM_CLIENT_ID &&
      client_id !== env.ZOOM_WEBHOOK_CLIENT_ID)
  )
    return denied();
  if (
    typeof user_id !== "string" ||
    !user_id ||
    typeof deauthorization_time !== "string"
  )
    return bad();
  const removed = Date.parse(deauthorization_time);
  if (
    !Number.isFinite(removed) ||
    removed <= 0 ||
    removed > Date.now() + 300000
  )
    return bad();
  const user = env.PRESENCE.getByName(await userName(user_id));
  const result = await user.disconnect(undefined, removed);
  return "error" in result
    ? response({ error: "unavailable" }, 503)
    : response({ ok: true });
}
