import {
  accessFor,
  entitled,
  invitationExpiry,
  production,
  protectedProfile,
} from "./access";
import { digest, nonce, seal, unseal } from "./crypto";
import type { Env } from "./env";
import type { ZoomTokens } from "./presence-types";

const COOKIE = "__Host-meet-auth";
const MIN = 60000;
type Flow = {
  state: string;
  challenge: string;
  verifier: string;
  expires: number;
};
type Device = { user: string; device: string; expires: number; pilot: string };
type Grant = {
  protected?: boolean;
  issuedAt: number;
  tokens: ZoomTokens;
  user: string;
  pilot: string;
  expires: number;
};

export const response = (body: object, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const cookie = (value: string, seconds: number) =>
  `${COOKIE}=${value}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=${seconds}`;

function page(title: string, text: string, status: number, code?: string) {
  // All copy is static. The only dynamic value is the generated base64url code.
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Tallylight</title>
<style>body{font:18px/1.55 system-ui;background:#f6faf8;color:#122d2a;margin:auto;padding:10vh 6vw;max-width:36rem}
h1{line-height:1.1}code{display:block;padding:1rem;background:#e0eee9;font-size:clamp(16px,4vw,26px);user-select:all;overflow-wrap:anywhere}
a{color:#155950}</style><main><strong>Tallylight</strong><h1>${title}</h1><p>${text}</p>
${code ? "<code>" + code + "</code><p>Expires in five minutes. Keep this code private.</p>" : ""}
<a href="/">Back to Tallylight</a></main></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": cookie("", 0),
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}

export async function start(env: Env, challenge: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return page(
      "Start in your extension",
      "Select Connect Zoom in Tallylight to pair this browser.",
      400,
    );
  }
  const flow: Flow = {
    state: nonce(),
    challenge,
    verifier: nonce(),
    expires: Date.now() + 10 * MIN,
  };
  const url = new URL("https://zoom.us/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: env.ZOOM_CLIENT_ID,
    response_type: "code",
    redirect_uri: env.ORIGIN + "/oauth/callback",
    state: flow.state,
    code_challenge_method: "S256",
    code_challenge: await digest(flow.verifier),
  }).toString();
  const value = await seal(
    env.TOKEN_KEY,
    JSON.stringify(flow),
    "oauth:" + env.ORIGIN,
  );
  return new Response(null, {
    status: 302,
    headers: {
      Location: url.href,
      "Set-Cookie": cookie(value, 600),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

class ConnectionError extends Error {}
async function zoomUser(
  client: typeof fetch,
  env: Env,
  code: string,
  verifier: string,
) {
  const result = await client("https://zoom.us/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: env.ZOOM_CLIENT_ID,
      redirect_uri: env.ORIGIN + "/oauth/callback",
    }),
  });
  if (!result.ok)
    throw new ConnectionError(
      "Token exchange returned HTTP " + result.status + ".",
    );
  const data = await result.json<ZoomTokens>();
  if (!data.access_token || !data.refresh_token || !(data.expires_in > 0))
    throw new ConnectionError("Zoom returned an incomplete grant.");
  const issuedAt = Date.now();
  const tokens = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_in: data.expires_in,
  };
  const profile = await client("https://api.zoom.us/v2/users/me", {
    headers: { Authorization: "Bearer " + tokens.access_token },
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
  });
  if (!profile.ok)
    throw new ConnectionError(
      "Profile lookup returned HTTP " + profile.status + ".",
    );
  const { id, email, status } = await profile.json<{
    id: string;
    email: string;
    status: string;
  }>();
  if (!id || !email)
    throw new ConnectionError(
      "Zoom profile is missing the email or identifier.",
    );
  if ((production(env) || status) && status !== "active")
    throw new ConnectionError("Zoom account is inactive.");
  return { id, issuedAt, email: email.toLowerCase().trim(), tokens };
}

export const userName = (id: string) => digest("zoom:" + id);

export async function callback(
  request: Request,
  env: Env,
  client: typeof fetch = fetch,
) {
  const url = new URL(request.url);
  const cookieValue = request.headers
    .get("Cookie")
    ?.split(/; */)
    .find((v) => v.startsWith(COOKIE + "="))
    ?.slice(COOKIE.length + 1);
  const invalid = () =>
    page(
      "Connection expired",
      "Open Tallylight and select Connect Zoom again.",
      400,
    );
  if (!cookieValue) return invalid();
  let flow: Flow;
  try {
    flow = JSON.parse(
      await unseal(env.TOKEN_KEY, cookieValue, "oauth:" + env.ORIGIN),
    );
  } catch {
    return invalid();
  }
  const code = url.searchParams.get("code");
  if (
    flow.expires <= Date.now() ||
    url.searchParams.get("state") !== flow.state ||
    !code
  )
    return invalid();
  let stage = "Zoom authentication";
  try {
    const { id, email, tokens, issuedAt } = await zoomUser(
      client,
      env,
      code,
      flow.verifier,
    );
    stage = "Access check";
    const pilot = await accessFor(request, env, email);
    if (!(await entitled(env, pilot))) {
      await client("https://zoom.us/oauth/revoke", {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({
          client_id: env.ZOOM_CLIENT_ID,
          token: tokens.access_token,
        }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => undefined);
      return page(
        production(env) ? "Access required" : "Pilot access required",
        production(env)
          ? "Use an approved Zoom account or start with a valid reviewer invitation."
          : "This Zoom account is outside the current pilot.",
        403,
      );
    }
    stage = "Pairing code encryption";
    const pairCode = nonce(16);
    const key = await digest(pairCode + ":" + flow.challenge);
    const grant: Grant = {
      issuedAt,
      protected: protectedProfile(env, email),
      tokens,
      pilot,
      user: await userName(id),
      expires: Date.now() + 5 * MIN,
    };
    const ciphertext = await seal(
      env.TOKEN_KEY,
      JSON.stringify(grant),
      "pair:" + key,
    );
    stage = "Pairing code registration";
    await env.PAIRING.getByName(key).issue(ciphertext, grant.expires);
    return page(
      "Pair your browser",
      "Paste this code into the Tallylight extension that opened this page.",
      200,
      pairCode,
    );
  } catch (err) {
    return page(
      "Zoom connection failed",
      (err instanceof ConnectionError ? err.message : stage + " failed.") +
        " Start over from the Tallylight extension.",
      502,
    );
  }
}

export async function pair(env: Env, code: string, verifier: string) {
  const failed = () => response({ error: "invalid_pairing" }, 400);
  if (
    !/^[A-Za-z0-9_-]{22}$/.test(code) ||
    !/^[A-Za-z0-9_-]{43}$/.test(verifier)
  )
    return failed();
  const key = await digest(code + ":" + (await digest(verifier)));
  const cipher = await env.PAIRING.getByName(key).claim();
  if (!cipher) return failed();
  const grant: Grant = JSON.parse(
    await unseal(env.TOKEN_KEY, cipher, "pair:" + key),
  );
  if (
    !Number.isSafeInteger(grant.issuedAt) ||
    grant.expires <= Date.now() ||
    !(await entitled(env, grant.pilot))
  )
    return failed();
  const device: Device = {
    user: grant.user,
    device: nonce(),
    pilot: grant.pilot,
    expires:
      production(env) && !grant.pilot.startsWith("member:")
        ? invitationExpiry(env, grant.pilot)
        : Date.now() + 90 * 24 * 60 * MIN,
  };
  const token = await seal(
    env.TOKEN_KEY,
    JSON.stringify(device),
    "device:" + env.ORIGIN,
  );
  const result = await env.PRESENCE.getByName(device.user).linkDevice(
    grant.tokens,
    device.device,
    device.expires,
    grant.issuedAt,
    grant.protected,
  );
  if ("error" in result)
    return result.error === "unauthorized" ? failed() : response(result, 503);
  return response({ token, shadow: result.shadow, expires: device.expires });
}

export async function authenticate(
  req: Request,
  env: Env,
): Promise<Device | null> {
  const authorization = req.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ") || authorization.length > 2048)
    return null;
  try {
    const device: Device = JSON.parse(
      await unseal(
        env.TOKEN_KEY,
        authorization.slice(7),
        "device:" + env.ORIGIN,
      ),
    );
    return device.expires > Date.now() && (await entitled(env, device.pilot))
      ? device
      : null;
  } catch {
    return null;
  }
}
