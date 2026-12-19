import { digest, seal, unseal } from "./crypto";
import type { Env } from "./env";

const REVIEW_COOKIE = "__Host-tallylight-review";
const INVITATION_MS = 14 * 86400000;

export const production = (env: Env) => env.DEPLOYMENT === "production";
export function configured(env: Env) {
  if (!env.TOKEN_KEY || !env.ZOOM_CLIENT_ID) return false;
  if (!production(env)) return !!env.PILOT_EMAILS;
  return (
    !!env.ZOOM_WEBHOOK_SECRET &&
    !!env.SHADOW_EMAILS?.trim() &&
    addresses(env.ALLOWED_EMAILS).length > 0 &&
    !env.PILOT_EMAILS &&
    !env.LIVE_DEVICE_HASH &&
    !env.LIVE_UNTIL_MS
  );
}

function addresses(value?: string) {
  return (value ?? "")
    .toLowerCase()
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

export function protectedProfile(env: Env, email: string) {
  return production(env) && addresses(env.SHADOW_EMAILS).includes(email);
}

// Provision only the digest and a fixed deadline. No raw code is stored.
export function invitationExpiry(env: Env, id: string) {
  if (!production(env) || !/^[A-Za-z0-9_-]{43}$/.test(id)) return 0;
  for (const entry of env.REVIEW_INVITES?.split(",") ?? []) {
    const [hash, deadline] = entry.trim().split(":");
    const expires = Number(deadline);
    if (
      hash === id &&
      Number.isSafeInteger(expires) &&
      expires > Date.now() &&
      expires <= Date.now() + INVITATION_MS
    )
      return expires;
  }
  return 0;
}

export async function entitled(env: Env, access: string) {
  if (!production(env))
    return (
      await Promise.all(addresses(env.PILOT_EMAILS).map(digest))
    ).includes(access);
  if (!access.startsWith("member:")) return !!invitationExpiry(env, access);
  // Check membership on every authenticated request so removing an email takes effect immediately.
  const members = await Promise.all(addresses(env.ALLOWED_EMAILS).map(digest));
  return members.includes(access.slice("member:".length));
}

export async function accessFor(request: Request, env: Env, email: string) {
  if (!production(env)) return digest(email);
  if (addresses(env.ALLOWED_EMAILS).includes(email))
    return "member:" + (await digest(email));
  const cookie = request.headers
    .get("cookie")
    ?.split(/; */)
    .find((v) => v.startsWith(REVIEW_COOKIE + "="))
    ?.slice(REVIEW_COOKIE.length + 1);
  if (!cookie) return "";
  try {
    const { id, expires } = JSON.parse(
      await unseal(env.TOKEN_KEY, cookie, "review:" + env.ORIGIN),
    );
    const deadline = invitationExpiry(env, id);
    if (
      deadline &&
      expires > Date.now() &&
      (await env.PAIRING.getByName("review:" + id).redeem(deadline))
    )
      return id;
  } catch {
    /* Invalid or expired reviewer cookie. */
  }
  return "";
}

function reviewPage(text: string, status: number, cookie?: string) {
  const form =
    '<form method="post" action="/review"><label>Invitation code <input name="code" type="password" autocomplete="off" required maxlength="43"></label> <button>Continue</button></form>';
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Tallylight reviewer access</title>
<link rel="stylesheet" href="/site.css"><main><h1>Tallylight reviewer access</h1><p>${text}</p>
${cookie ? "" : form}<p><a href="/">Back to Tallylight</a></p></main></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html;charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        ...(cookie
          ? {
              "Set-Cookie":
                REVIEW_COOKIE +
                "=" +
                cookie +
                "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=600",
            }
          : {}),
      },
    },
  );
}

export async function review(request: Request, env: Env) {
  if (request.method === "GET")
    return reviewPage(
      "Use the browser profile where you installed the extension. Each invitation works once.",
      200,
    );
  const length = Number(request.headers.get("content-length"));
  if (
    request.method !== "POST" ||
    request.headers.get("origin") !== env.ORIGIN ||
    !request.headers
      .get("content-type")
      ?.startsWith("application/x-www-form-urlencoded") ||
    !(length > 0 && length <= 256)
  )
    return reviewPage("Please submit the form on this page.", 400);
  const code = new URLSearchParams(await request.text()).get("code") ?? "";
  const id = await digest(code);
  if (!/^[A-Za-z0-9_-]{43}$/.test(code) || !invitationExpiry(env, id))
    return reviewPage("This invitation is invalid or expired.", 403);
  const cookie = await seal(
    env.TOKEN_KEY,
    JSON.stringify({ id, expires: Date.now() + 600000 }),
    "review:" + env.ORIGIN,
  );
  return reviewPage(
    "Open Tallylight and choose Connect Zoom. Complete Zoom authorization in this browser profile within ten minutes using your own Zoom account.",
    200,
    cookie,
  );
}
