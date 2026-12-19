import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import {
  accessFor,
  configured,
  entitled,
  protectedProfile,
  review,
} from "../src/access";
import { digest, nonce } from "../src/crypto";
import { callback, start, pair, authenticate } from "../src/auth";
import { Presence } from "../src/presence";
import type { Env } from "../src/env";

const prod: Env = {
  ...env,
  DEPLOYMENT: "production",
  PILOT_EMAILS: undefined,
  ALLOWED_EMAILS: "protected@example.org, staff@EXAMPLE.org",
  SHADOW_EMAILS: "protected@example.org",
  ZOOM_WEBHOOK_SECRET: "test-key",
  SHADOW_MODE: "false",
  ORIGIN: "https://tallylight.example.org",
};
function request(path: string, tls = "TLSv1.3") {
  const req = new Request(prod.ORIGIN + path);
  Object.defineProperty(req, "cf", { value: { tlsVersion: tls } });
  return req;
}
async function consent(email: string, status = "active") {
  const verifier = nonce();
  const redirect = await start(prod, await digest(verifier));
  const location = new URL(redirect.headers.get("location")!);
  const cookie = redirect.headers.get("set-cookie")!.split(";")[0];
  const req = new Request(
    prod.ORIGIN +
      "/oauth/callback?code=example&state=" +
      location.searchParams.get("state"),
    { headers: { cookie } },
  );
  const mock: typeof fetch = async (input) => {
    if (input === "https://zoom.us/oauth/token")
      return Response.json({
        access_token: "test",
        refresh_token: "test",
        expires_in: 3600,
      });
    if (input === "https://api.zoom.us/v2/users/me")
      return Response.json({ id: nonce(), email, status });
    if (input === "https://zoom.us/oauth/revoke")
      return new Response(null, { status: 200 });
    throw Error("Unexpected provider call");
  };
  return { result: await callback(req, prod, mock), verifier };
}
describe("Production release controls", () => {
  it("requires production credentials, rejects trial overrides and blocks older TLS", async () => {
    expect(configured(prod)).toBe(true);
    for (const override of [
      { ZOOM_WEBHOOK_SECRET: "" },
      { SHADOW_EMAILS: "" },
      { ALLOWED_EMAILS: undefined },
      { ALLOWED_EMAILS: " , " },
      { ZOOM_CLIENT_ID: "" },
      { TOKEN_KEY: "" },
      { PILOT_EMAILS: "pilot@example.com" },
      { LIVE_DEVICE_HASH: "a" },
      { LIVE_UNTIL_MS: "1" },
    ]) {
      const gated = { ...prod, ...override };
      expect(configured(gated)).toBe(false);
      expect((await worker.fetch(request("/connect"), gated)).status).toBe(503);
      expect((await worker.fetch(request("/api/status"), gated)).status).toBe(
        503,
      );
    }
    expect(
      (await worker.fetch(request("/health", "TLSv1.1"), prod)).status,
    ).toBe(403);
    expect(
      (await worker.fetch(new Request(prod.ORIGIN + "/health"), prod)).status,
    ).toBe(403);
    for (const tls of ["TLSv1.2", "TLSv1.3"])
      expect(
        await (await worker.fetch(request("/health", tls), prod)).json(),
      ).toEqual({
        ok: true,
        ready: true,
        shadow: false,
        trialConfigured: false,
      });
  });
  it("restricts production to active, individually approved Zoom accounts and separates credentials from staging", async () => {
    expect((await consent("pilot@example.com")).result.status).toBe(403);
    expect((await consent("other@example.org")).result.status).toBe(403);
    expect(
      (await consent("staff@example.org.example")).result.status,
    ).toBe(403);
    expect(
      (await consent("staff@example.org", "inactive")).result.status,
    ).toBe(502);
    const { result, verifier } = await consent("staff@example.org");
    expect(result.status).toBe(200);
    const code = (await result.text()).match(/<code>(.*?)<\/code>/)![1];
    const { token } = await (
      await pair(prod, code, verifier)
    ).json<{ token: string }>();
    const req = new Request(prod.ORIGIN + "/api/status", {
      headers: { authorization: "Bearer " + token },
    });
    expect(await authenticate(req, prod)).not.toBeNull();
    expect(await authenticate(req, env)).toBeNull();
    expect(
      await authenticate(req, { ...prod, ALLOWED_EMAILS: "other@example.org" }),
    ).toBeNull();
    expect(await entitled(prod, "staff")).toBe(false);
  });
  it("limits each private reviewer invitation to a single redemption and a fixed expiry", async () => {
    const code = nonce(),
      hash = await digest(code),
      expires = Date.now() + 3600000;
    const settings = { ...prod, REVIEW_INVITES: hash + ":" + expires };
    const form = (origin: string, value: string) =>
      new Request(prod.ORIGIN + "/review", {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(value.length + 5),
        },
        body: "code=" + value,
      });
    expect(
      (await review(form("https://other.example", code), settings)).status,
    ).toBe(400);
    expect((await review(form(prod.ORIGIN, nonce()), settings)).status).toBe(
      403,
    );
    const page = await review(form(prod.ORIGIN, code), settings);
    const cookie = page.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).not.toContain(code);
    const html = await page.text();
    expect(html).not.toContain(code);
    expect(html).toContain(
      "Complete Zoom authorization in this browser profile within ten minutes",
    );
    const req = new Request(prod.ORIGIN + "/oauth/callback", {
      headers: { cookie: cookie.split(";")[0] },
    });
    expect(
      (
        await Promise.all(
          ["a", "b"].map((x) => accessFor(req, settings, x + "@example.com")),
        )
      ).sort(),
    ).toEqual(["", hash]);
    expect(await entitled(settings, hash)).toBe(true);
    expect(
      await entitled({ ...settings, REVIEW_INVITES: hash + ":1" }, hash),
    ).toBe(false);
    expect(await entitled(prod, hash)).toBe(false);
    expect(await entitled(env, hash)).toBe(false);
  });
  it("keeps a protected profile in shadow without disabling other users", async () => {
    const mock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () =>
        Response.json({ status: "Available" }),
      )
      .mockImplementationOnce(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", mock);
    try {
      for (const email of [
        "protected@example.org",
        "other@example.org",
      ]) {
        await runInDurableObject(
          env.PRESENCE.getByName(nonce()),
          async (_, ctx) => {
            const person = new Presence(ctx, prod);
            const protect = protectedProfile(prod, email);
            await person.linkDevice(
              { access_token: "test", refresh_token: "test", expires_in: 3600 },
              "browser",
              Date.now() + 300000,
              Date.now(),
              protect,
            );
            const result = await person.event("browser", {
              tabId: "tab",
              seq: 1,
              active: true,
            });
            if (email.startsWith("protected")) {
              expect(result).toEqual({ active: 1, shadow: true });
              expect(mock).not.toHaveBeenCalled();
            } else {
              expect(result).toEqual({
                active: 1,
                shadow: false,
                confirmed: "In_A_Zoom_Meeting",
              });
              expect(mock).toHaveBeenCalledTimes(2);
            }
          },
        );
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
