import { test, expect } from "bun:test";
import { runInNewContext } from "node:vm";

const source = await Bun.file(new URL("./extension/worker.js", import.meta.url)).text();
const meet = { id: "test", frameId: 0, origin: "https://meet.google.com", url: "https://meet.google.com/fixture" };
const popup = { id: "test", url: "chrome-extension://test/popup.html" };
const event = { op: "event", tabId: crypto.randomUUID(), active: true, seq: 1 };

function fixture(response) {
  let listener;
  const requests = [];
  const local = {
    token: "device",
    setAccessLevel: async ({ accessLevel }) => { local.level = accessLevel },
    get: async () => ({ token: local.token }),
    remove: async () => { delete local.token },
  };
  const chrome = {
    storage: { local, session: { get: async () => ({}) } },
    runtime: {
      id: "test", getURL: file => "chrome-extension://test/" + file,
      onMessage: { addListener: fn => { listener = fn } },
    },
  };
  runInNewContext(source, {
    chrome, AbortSignal,
    fetch: async (url, init) => {
      requests.push({ url, ...init });
      return Response.json(response, { status: response.error ? 401 : 200 });
    },
  });
  const send = (msg, sender = meet) => new Promise(resolve => listener(msg, sender, resolve));
  return { send, requests, local };
}

test("only top-level Meet events reach the relay and meeting details stay local", async () => {
  const { send, requests, local } = fixture({ shadow: true });
  expect(local.level).toBe("TRUSTED_CONTEXTS");
  await send(event, { ...meet, frameId: 2 });
  await send(event, { ...meet, origin: "https://example.com" });
  await send({ op: "disconnect" });
  await send({ ...event, seq: 0 });
  expect(requests).toHaveLength(0);
  await send({ ...event, title: "Private", url: meet.url });
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0].body)).toEqual({ tabId: event.tabId, active: true, seq: 1 });
  expect(requests[0].credentials).toBe("omit");
  expect(requests[0].headers.Authorization).toBe("Bearer device");
});

test("only a confirmed live update reaches the Meet banner", async () => {
  const confirmed = "In_A_Zoom_Meeting";
  expect(await fixture({ shadow: true, confirmed }).send(event)).toEqual({});
  expect(await fixture({ shadow: false, pending: true }).send(event)).toEqual({});
  expect(await fixture({ error: "unauthorized" }).send(event)).toEqual({});
  expect(await fixture({ shadow: false, confirmed, active: 1 }).send(event)).toEqual({ confirmed });
});

test("expired devices and unlinked browsers return to setup", async () => {
  for (const [op, result] of [["status", { error: "unauthorized" }], ["revoke", { active: 0 }]]) {
    const { send, local } = fixture(result);
    expect((await send({ op }, popup)).connected).toBe(false);
    expect(local.token).toBeUndefined();
  }
});
