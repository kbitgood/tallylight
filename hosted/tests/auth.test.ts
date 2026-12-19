import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { callback, start } from "../src/auth";
import { digest, nonce, seal, unseal } from "../src/crypto";

function api(path: string, token = "", body?: object) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = "Bearer " + token;
  const text = body ? JSON.stringify(body) : undefined;
  if (text) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(text.length);
  }
  return worker.fetch(
    new Request(env.ORIGIN + path, {
      method: body ? "POST" : "GET",
      headers,
      body: text,
    }),
    env,
  );
}

async function begin(verifier: string) {
  const r = await start(env, await digest(verifier));
  const url = new URL(r.headers.get("Location")!);
  expect(url.origin).toBe("https://zoom.us");
  expect(url.searchParams.get("redirect_uri")).toBe(
    env.ORIGIN + "/oauth/callback",
  );
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  const state = url.searchParams.get("state")!;
  const cookie = r.headers.get("Set-Cookie")!.split(";")[0];
  return new Request(
    env.ORIGIN + "/oauth/callback?code=example&state=" + state,
    { headers: { cookie } },
  );
}

async function issue(
  verifier: string,
  id: string,
  email = "pilot@example.com",
) {
  const request = await begin(verifier);
  const mock: typeof fetch = async (input, init) => {
    if (input === "https://zoom.us/oauth/token") {
      expect((init?.body as URLSearchParams).get("code_verifier")).toHaveLength(
        43,
      );
      return Response.json({
        access_token: "test-access",
        refresh_token: "test-refresh",
        expires_in: 3600,
      });
    }
    if (input === "https://api.zoom.us/v2/users/me")
      return Response.json({ email, id, status: "active" });
    if (input === "https://zoom.us/oauth/revoke")
      return new Response(null, { status: 200 });
    throw Error("Unexpected request");
  };
  return callback(request, env, mock);
}
async function grant(id: string) {
  const verifier = nonce();
  const html = await (await issue(verifier, id)).text();
  expect(html).not.toContain("test-refresh");
  return { code: html.match(/<code>(.*?)<\/code>/)![1], verifier };
}
async function authorize(id: string) {
  const r = await api("/api/pair", "", await grant(id));
  expect(r.status).toBe(200);
  const data = await r.json<{ token: string; shadow: boolean }>();
  expect(data.shadow).toBe(true);
  expect(data.token).not.toContain("test-access");
  return data.token;
}

describe("Hosted pairing", () => {
  it("identifies Tallylight throughout browser authorization", async () => {
    const pages = [
      await api("/connect"),
      await api("/oauth/callback"),
      await issue(nonce(), nonce(), "other@example.com"),
      await issue(nonce(), nonce()),
    ];
    expect(pages.map((page) => page.status)).toEqual([400, 400, 403, 200]);
    for (const page of pages) {
      const html = await page.text();
      expect(html).toContain("<title>Tallylight</title>");
      expect(html).toContain("<strong>Tallylight</strong>");
      expect(html).toContain("Back to Tallylight");
    }
  });
  it("binds ciphertext to context", async () => {
    const value = await seal(env.TOKEN_KEY, "test", "one");
    expect(await unseal(env.TOKEN_KEY, value, "one")).toBe("test");
    await expect(unseal(env.TOKEN_KEY, value, "two")).rejects.toThrow();
  });
  it("rejects unsolicited callbacks and unauthorized profiles", async () => {
    expect((await api("/oauth/callback?state=bad&code=aaa")).status).toBe(400);
    expect((await issue(nonce(), nonce(), "other@example.com")).status).toBe(
      403,
    );
    expect((await api("/api/status")).status).toBe(401);
  });
  it("binds the one-use code to a browser across concurrent attempts", async () => {
    const entry = await grant(nonce());
    expect(
      (await api("/api/pair", "", { ...entry, verifier: nonce() })).status,
    ).toBe(400);
    const outcomes = await Promise.all([
      api("/api/pair", "", entry),
      api("/api/pair", "", entry),
    ]);
    expect(outcomes.map((r) => r.status).sort()).toEqual([200, 400]);
  });
  it("isolates users, shares multiple browsers and revokes independently", async () => {
    const id = nonce(),
      first = await authorize(id),
      second = await authorize(id),
      other = await authorize(nonce());
    const event = { tabId: "tab", seq: 1, active: true };
    expect(await (await api("/api/event", first, event)).json()).toEqual({
      active: 1,
      shadow: true,
    });
    expect(await (await api("/api/status", other)).json()).toEqual({
      active: 0,
      shadow: true,
      deviceHash: expect.any(String),
    });
    expect(await (await api("/api/event", second, event)).json()).toEqual({
      active: 2,
      shadow: true,
    });
    expect(await (await api("/api/revoke", first, {})).json()).toEqual({
      active: 1,
      shadow: true,
    });
    expect((await api("/api/status", first)).status).toBe(401);
    expect((await api("/api/status", second)).status).toBe(200);
  });
});

describe("Zoom deauthorization", () => {
  const secret = "only-a-test";
  async function mac(value: string) {
    const bytes = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      bytes.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return Buffer.from(
      await crypto.subtle.sign("HMAC", key, bytes.encode(value)),
    ).toString("hex");
  }
  async function deliver(body: object, age = 0, alter = false) {
    const timestamp = String(Math.floor(Date.now() / 1000) - age);
    const raw = JSON.stringify(body, null, 2);
    const signature = await mac("v0:" + timestamp + ":" + raw);
    const data = alter ? raw + " " : raw;
    const req = new Request(env.ORIGIN + "/zoom/deauthorize", {
      method: "POST",
      body: data,
      headers: {
        "content-type": "application/json",
        "content-length": String(data.length),
        "x-zm-request-timestamp": timestamp,
        "x-zm-signature": "v0=" + signature,
      },
    });
    return worker.fetch(req, {
      ...env,
      ZOOM_WEBHOOK_SECRET: secret,
      ZOOM_WEBHOOK_CLIENT_ID: "app-id",
    });
  }
  it("requires a configured signing key and a fresh, signed request", async () => {
    const body = {
      event: "endpoint.url_validation",
      payload: { plainToken: "challenge" },
    };
    expect((await api("/zoom/deauthorize", "", body)).status).toBe(503);
    expect((await deliver(body, 301)).status).toBe(401);
    expect((await deliver(body, 0, true)).status).toBe(401);
    expect(await (await deliver(body)).json()).toEqual({
      plainToken: "challenge",
      encryptedToken: await mac("challenge"),
    });
  });
  it("also accepts the signed General App ID for uninstall", async () => {
    const id = nonce();
    const token = await authorize(id);
    const payload = {
      user_id: id,
      client_id: "app-id",
      deauthorization_time: new Date().toISOString(),
    };
    expect((await deliver({ event: "app_deauthorized", payload })).status).toBe(
      200,
    );
    expect((await api("/api/status", token)).status).toBe(401);
  });
  it("removes only the matching user's devices and blocks earlier pairing codes", async () => {
    const id = nonce(),
      token = await authorize(id),
      other = await authorize(nonce());
    const entry = await grant(id);
    const payload = {
      user_id: id,
      client_id: env.ZOOM_CLIENT_ID,
      deauthorization_time: new Date().toISOString(),
    };
    const event = "app_deauthorized";
    expect(
      (await deliver({ event, payload: { ...payload, client_id: "wrong" } }))
        .status,
    ).toBe(401);
    expect((await api("/api/status", token)).status).toBe(200);
    expect((await deliver({ event, payload })).status).toBe(200);
    expect((await api("/api/status", token)).status).toBe(401);
    expect((await api("/api/pair", "", entry)).status).toBe(400);
    expect((await api("/api/status", other)).status).toBe(200);
  });
});
