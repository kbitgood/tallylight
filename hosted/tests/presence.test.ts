import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Presence } from "../src/presence";
import { count, empty, expire, LEASE_MS, retryAfter, target, update, type State } from "../src/presence-state";
import type { Env } from "../src/env";
import { digest, unseal } from "../src/crypto";

const binding = env as unknown as Env;
const person = () => binding.PRESENCE.getByName(crypto.randomUUID());
const grant = { access_token: "fake-access", refresh_token: "fake-refresh", expires_in: 3600 };
const tab = (seq: number, active = true, tabId = "a") => ({ seq, active, tabId });
const device = "browser1";
const other = "browser2";
const response = (status: string) => Response.json({ status });
const ok = () => new Response(null, { status: 204 });
const zoom = vi.fn<typeof fetch>();
function deferred<T>() {
  let resolve!: (value:T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  zoom.mockReset().mockRejectedValue(new Error("unexpected request"));
  vi.stubGlobal("fetch", zoom);
});
afterEach(() => vi.unstubAllGlobals());

// Run in the Workers runtime using real SQLite-backed storage but no live
// credentials or network requests. Production bindings stay in shadow mode.
async function live<T>(test: (p: Presence, ctx: DurableObjectState) => Promise<T>) {
  return runInDurableObject(person(), async (_, ctx) => {
    const p = new Presence(ctx, { ...binding, SHADOW_MODE: "false" });
    await p.linkDevice(grant, device);
    return test(p, ctx);
  });
}

describe("isolated SQLite state", () => {
  it("keeps shadow mode offline, rejects unknown devices and survives eviction", async () => {
    const a = person(), b = person();
    await a.linkDevice(grant, device);
    await a.linkDevice(grant, other);
    await b.linkDevice(grant, other);
    expect(await b.event(device, tab(1))).toEqual({ error: "unauthorized" });
    expect(await a.event(device, tab(1))).toEqual({ active: 1, shadow: true });
    expect(await a.event(other, tab(1))).toEqual({ active: 2, shadow: true });
    await evictDurableObject(a);
    expect(await a.status(device)).toEqual({ active: 2, shadow: true });
    expect(await b.status(other)).toEqual({ active: 0, shadow: true });
    expect(await a.event(other, tab(2, false))).toEqual({ active: 1, shadow: true });
    expect(await a.event(other, tab(1))).toEqual({ active: 1, shadow: true });
    expect(await a.event(device, tab(2))).toEqual({ active: 1, shadow: true });
    expect(await a.revoke(device)).toEqual({ active: 0, shadow: true });
    expect(await a.event(device, tab(3))).toEqual({ error: "unauthorized" });
    expect(await a.event(other, tab(3, true, "invalid tab"))).toEqual({ error: "invalid_event" });
    expect(zoom).not.toHaveBeenCalled();
  });

  it("expires a crashed tab on alarm, then deletes all data on deauthorization", async () => {
    const a = person();
    await a.linkDevice(grant, device);
    await a.event(device, tab(1));
    await runInDurableObject(a, async (_, ctx) => {
      const state = ctx.storage.kv.get<State>("presence")!;
      state.tabs[0].until = Date.now() - 1;
      ctx.storage.kv.put("presence", state);
      const cipher = ctx.storage.kv.get<string>("grant")!;
      expect(cipher).not.toContain(grant.refresh_token);
      await expect(unseal(binding.TOKEN_KEY, cipher, "other")).rejects.toThrow();
      expect(await ctx.storage.getAlarm()).toBeTruthy();
    });
    expect(await runDurableObjectAlarm(a)).toBe(true);
    expect(await a.status(device)).toEqual({ active: 0, shadow: true });
    await a.disconnect();
    expect(await a.status(device)).toEqual({ error: "unauthorized" });
    await runInDurableObject(a, async (_, ctx) => {
      expect([...ctx.storage.kv.list()]).toEqual([]);
      expect(await ctx.storage.getAlarm()).toBeNull();
    });
    expect(zoom).not.toHaveBeenCalled();
  });
});

describe("Zoom synchronization using a mock provider", () => {
  it("confirms only successful writes, preserves Away and ignores duplicate and overlapping tabs", async () => {
    await live(async p => {
      zoom.mockResolvedValueOnce(response("Away")).mockResolvedValueOnce(ok())
        .mockResolvedValueOnce(response("Offline")).mockResolvedValueOnce(ok());
      const start = Date.now();
      expect(await p.event(device, tab(1))).toEqual({ active: 1, shadow: false, confirmed: "In_A_Zoom_Meeting" });
      expect(Date.now() - start).toBeGreaterThanOrEqual(1100);
      expect(await p.event(device, tab(1))).toEqual({ active: 1, shadow: false });
      expect(await p.event(device, tab(2))).toEqual({ active: 1, shadow: false });
      expect(await p.event(device, tab(1, true, "b"))).toEqual({ active: 2, shadow: false });
      expect(await p.event(device, tab(3, false))).toEqual({ active: 1, shadow: false });
      expect(await p.event(device, tab(2, false, "b"))).toEqual({ active: 0, shadow: false, confirmed: "Away" });
      expect(zoom.mock.calls.map(([, opts]) => opts?.method ?? "GET")).toEqual(["GET", "PUT", "GET", "PUT"]);
      expect(zoom.mock.calls[3][1]?.body).toBe('{"status":"Away"}');
    });
  });

  it("abandons the write when a leave arrives during a read", async () => {
    await live(async p => {
      const read = deferred<Response>();
      const started = deferred<void>();
      zoom.mockImplementationOnce(() => { started.resolve(); return read.promise; });
      const first = p.event(device, tab(1));
      await started.promise;
      await p.event(device, tab(2, false));
      read.resolve(response("Available"));
      expect(await first).toEqual({ active: 0, shadow: false });
      expect(zoom).toHaveBeenCalledTimes(1);
    });
  });

  it("reconciles a late successful PUT after reversal and suppresses its stale banner", async () => {
    await live(async (p, ctx) => {
      const write = deferred<Response>();
      const started = deferred<void>();
      zoom.mockResolvedValueOnce(response("Available")).mockImplementationOnce(() => {
        started.resolve(); return write.promise;
      });
      const first = p.event(device, tab(1));
      await started.promise;
      await p.event(device, tab(2, false));
      write.resolve(ok());
      expect(await first).toEqual({ active: 0, shadow: false, pending: true });
      const state = ctx.storage.kv.get<State>("presence")!;
      expect(state.previous).toBe("Available");
      expect(state.pending).toBeDefined();
    });
  });

  it("honors 429 timing, retries the PUT without another GET and never repeats confirmations", async () => {
    await live(async (p, ctx) => {
      zoom.mockResolvedValueOnce(response("Available"))
        .mockResolvedValueOnce(Response.json({ message: "per-second" }, { status: 429, headers: { "retry-after": "9" } }))
        .mockResolvedValueOnce(ok());
      expect(await p.event(device, tab(1))).toEqual({ active: 1, shadow: false, pending: true });
      expect(await p.event(device, tab(2))).toEqual({ active: 1, shadow: false, pending: true });
      const state = ctx.storage.kv.get<State>("presence")!;
      expect(state.pending!.due - Date.now()).toBeGreaterThan(8000);
      state.pending!.due = Date.now() - 1;
      ctx.storage.kv.put("presence", state);
      await p.alarm();
      expect(await p.event(device, tab(3))).toEqual({ active: 1, shadow: false });
      expect(zoom.mock.calls.map(([,opts]) => opts?.method ?? "GET")).toEqual(["GET", "PUT", "PUT"]);
    });
  });

  it("rotates an expired grant and never overwrites Do Not Disturb", async () => {
    await live(async (p, ctx) => {
      await p.linkDevice({ ...grant, expires_in: 1 }, other);
      zoom.mockResolvedValueOnce(Response.json({ ...grant, refresh_token: "rotated", access_token: "new" }))
        .mockResolvedValueOnce(response("Do_Not_Disturb")).mockResolvedValueOnce(ok());
      expect(await p.event(device, tab(1))).toEqual({ active: 1, shadow: false });
      expect(zoom).toHaveBeenCalledTimes(2);
      const grantText = await unseal(binding.TOKEN_KEY, ctx.storage.kv.get<string>("grant")!, ctx.id.toString());
      expect(JSON.parse(grantText).refresh_token).toBe("rotated");
      expect(await p.disconnect(device)).toEqual({ active: 0, shadow: false });
      expect(zoom.mock.calls[2][0]).toBe("https://zoom.us/oauth/revoke");
      for (const i of [0, 2]) {
        expect(new Headers(zoom.mock.calls[i][1]?.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
      }
      expect([...ctx.storage.kv.list()].map(([key]) => key)).toEqual(["removed"]);
      expect(await p.linkDevice(grant, other, Date.now()+60000, Date.now()-1000)).toEqual({ error: "unauthorized" });
    });
  });
});

it("rejects stale events after expiry, protects manual changes and handles date hints", () => {
  const state = empty();
  update(state, device, tab(1), 1);
  expire(state, LEASE_MS + 1);
  expect(update(state, device, tab(1), LEASE_MS+2)).toBe("duplicate");
  expect(count(state)).toBe(0);
  state.previous = "Available";
  expect(target(state, "Busy")).toBeUndefined();
  expect(target(state, "On_A_Call")).toBeUndefined();
  expect(retryAfter(new Headers({"Retry-After":new Date(95000).toUTCString()}),90000)).toBe(5000);
});

it("keeps a newer connection when Zoom retries an earlier removal", async () => {
  const a = person();
  const now = Date.now();
  await a.linkDevice(grant, device, now + 60000, now - 2000);
  await a.disconnect(undefined, now - 3000);
  expect(await a.status(device)).toEqual({ active: 0, shadow: true });
  await a.disconnect(undefined, now - 1000);
  expect(await a.status(device)).toEqual({ error: "unauthorized" });
  expect(await a.linkDevice(grant, device, now + 60000, now - 2000)).toEqual({ error: "unauthorized" });
  await a.linkDevice(grant, other, now + 60000, now);
  await a.disconnect(undefined, now - 1000);
  expect(await a.status(other)).toEqual({ active: 0, shadow: true });
  expect(zoom).not.toHaveBeenCalled();
});

it("removes expired devices and their tabs without removing a newer device", async () => {
  const a = person();
  await a.linkDevice(grant, device);
  await a.linkDevice(grant, other);
  await a.event(device, tab(1));
  await runInDurableObject(a, async (_, ctx) => {
    const expiry = ctx.storage.kv.get<Record<string, number>>("expiry")!;
    expiry[device] = Date.now() - 1;
    ctx.storage.kv.put("expiry", expiry);
  });
  expect(await runDurableObjectAlarm(a)).toBe(true);
  expect(await a.status(device)).toEqual({ error: "unauthorized" });
  expect(await a.status(other)).toEqual({ active: 0, shadow: true });
  expect(zoom).not.toHaveBeenCalled();
});

it("never follows a redirect with Zoom credentials or confirms it", async () => {
  await live(async p => {
    zoom.mockResolvedValueOnce(Response.redirect("https://example.com"));
    expect(await p.event(device, tab(1))).toEqual({ active: 1, shadow: false, pending: true });
    expect(zoom.mock.calls[0][1]?.redirect).toBe("manual");
    expect(zoom).toHaveBeenCalledTimes(1);
  });
});

describe("one-browser live trial", () => {
  it("restricts the test to one idle device, blocks overlap, then returns to shadow", async () => {
    await runInDurableObject(person(), async (_, ctx) => {
      const p = new Presence(ctx, { ...binding, LIVE_DEVICE_HASH: await digest(device),
        LIVE_UNTIL_MS: String(Date.now() + 120000) });
      await p.linkDevice(grant, device);
      await p.linkDevice(grant, other);
      expect(await p.event(other, tab(1))).toEqual({ active: 1, shadow: true });
      expect(await p.event(device, tab(1))).toEqual({ active: 2, shadow: true });
      await p.event(other, tab(2, false));
      await p.event(device, tab(2, false));
      expect(zoom).not.toHaveBeenCalled();
      zoom.mockResolvedValueOnce(response("Available")).mockResolvedValueOnce(ok())
        .mockResolvedValueOnce(response("In_A_Zoom_Meeting")).mockResolvedValueOnce(ok());
      expect(await p.event(device, tab(3))).toEqual({ active: 1, shadow: false, confirmed: "In_A_Zoom_Meeting" });
      expect(await p.event(other, tab(3))).toEqual({ error: "test_in_progress" });
      expect(await p.event(device, tab(1,true,"b"))).toEqual({ error: "test_in_progress" });
      expect(await p.event(device, tab(4, false))).toEqual({ active: 0, shadow: false, confirmed: "Available" });
      expect(await p.status(device)).toEqual({ active: 0, shadow: true });
      expect(await p.event(device, tab(5))).toEqual({ active: 1, shadow: true });
      expect(zoom).toHaveBeenCalledTimes(4);
    });
  });

  it("restores after timeout and 429 even when the test bindings are gone", async () => {
    await runInDurableObject(person(), async (_, ctx) => {
      const p = new Presence(ctx, { ...binding, LIVE_DEVICE_HASH: await digest(device),
        LIVE_UNTIL_MS: String(Date.now() + 120000) });
      await p.linkDevice(grant, device);
      zoom.mockResolvedValueOnce(response("Away")).mockResolvedValueOnce(ok())
        .mockResolvedValueOnce(response("Offline")).mockResolvedValueOnce(new Response(null, { status: 429 }))
        .mockResolvedValueOnce(ok());
      await p.event(device, tab(1));
      const state = ctx.storage.kv.get<State>("presence")!;
      state.trial!.until = Date.now() - 1;
      ctx.storage.kv.put("presence", state);
      const after = new Presence(ctx, binding);
      await after.alarm();
      expect(after.status(device)).toEqual({ active: 0, shadow: false, pending: true });
      const retry = ctx.storage.kv.get<State>("presence")!;
      retry.pending!.due = Date.now() - 1;
      ctx.storage.kv.put("presence", retry);
      await after.alarm();
      expect(after.status(device)).toEqual({ active: 0, shadow: true });
      expect(zoom.mock.calls[4][1]?.body).toBe('{"status":"Away"}');
    });
  });
});

it("never replays a stale trial restoration after consent expires and a user reconnects", async () => {
  await runInDurableObject(person(), async (_, ctx) => {
    const p = new Presence(ctx, { ...binding, LIVE_DEVICE_HASH: await digest(device),
      LIVE_UNTIL_MS: String(Date.now() + 120000) });
    await p.linkDevice(grant, device);
    zoom.mockResolvedValueOnce(response("Available")).mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }));
    await p.event(device, tab(1));
    expect(await p.event(device, tab(2, false))).toEqual({ error: "reauthorize" });
    expect(p.status(device)).toEqual({ error: "reauthorize" });
    expect(await p.linkDevice(grant, other)).toEqual({ active: 0, shadow: true });
    expect(await p.event(other, tab(1))).toEqual({ active: 1, shadow: true });
    await p.alarm();
    expect(zoom).toHaveBeenCalledTimes(4);
  });
});
