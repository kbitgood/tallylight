import { bannerFixture } from "../../banner.fixture";
import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { join } from "node:path";

const root = import.meta.dir;
const read = (name: string) => Bun.file(join(root, name)).text();
const manifest = await Bun.file(join(root, "extension/manifest.json")).json();
const origin = new URL(manifest.homepage_url).origin;
const dist = join(root, "dist/Tallylight-" + manifest.version + ".zip");
function unzip(...args: string[]) {
  const result = Bun.spawnSync(["unzip", ...args]);
  if (!result.success) throw Error("Run bun production/build.ts before testing. " + result.stderr);
  return result.stdout;
}
const file = (name: string) => unzip("-p", dist, name);
const code = file("worker.js").toString();

test("ZIP contains exactly the production manifest, popup, icons and two shared scripts", async () => {
  const own = ["manifest.json", "popup.html", "popup.js", "popup.css", ...Object.values(manifest.icons) as string[]];
  const actual = unzip("-Z1", dist).toString().trim().split("\n").sort();
  expect(actual).toEqual([...own, "meet.js", "worker.js"].sort());
  for (const path of own) {
    expect(file(path).equals(await Bun.file(join(root, "extension", path)).bytes())).toBe(true);
  }
  expect(file("meet.js").toString()).toEqual(await read("../extension/meet.js"));
  const pilot = await read("../extension/worker.js");
  expect(code).toEqual(pilot.replace("https://relay.example.com", origin));
  for (const path of actual.filter(p => !p.endsWith(".png"))) {
    expect(file(path).toString()).not.toMatch(/workers\.dev|localhost|127\.0\.0\.1/);
  }
});

test("production origin and minimum permissions agree with the Worker and popup", async () => {
  const worker = await Bun.file(join(root, "../wrangler.production.jsonc")).json();
  expect(origin).toBe(worker.vars.ORIGIN);
  expect(manifest.host_permissions).toEqual([origin + "/*"]);
  expect(manifest.permissions).toEqual(["storage"]);
  expect(manifest.content_scripts).toEqual([{ matches: ["https://meet.google.com/*"], js: ["meet.js"] }]);
  expect(manifest.description.length).toBeLessThanOrEqual(132);
  const popup = file("popup.html").toString();
  for (const slug of ["setup", "privacy", "support"]) expect(popup).toContain(origin + "/" + slug);
  for (const [size, path] of Object.entries(manifest.icons)) {
    const bytes = file(path as string);
    expect(bytes.readUInt32BE(16)).toBe(Number(size));
    expect(bytes.readUInt32BE(20)).toBe(Number(size));
  }
});

test("only confirmed live changes reach Meet, without passing credentials to the tab", async () => {
  const popup = { id: "extension", url: "chrome-extension://extension/popup.html" };
  let listener: Function;
  const requests: Array<{url: string; init: RequestInit}> = [];
  const local = new Map(), session = new Map();
  const storage = (values: Map<string,string>) => ({
    get: async (key: string) => ({ [key]: values.get(key) }),
    set: async (o: Record<string,string>) => Object.entries(o).forEach(([k,v]) => values.set(k,v)),
    remove: async (key: string) => values.delete(key),
    setAccessLevel: async ({accessLevel}: {accessLevel: string}) => expect(accessLevel).toBe("TRUSTED_CONTEXTS"),
  });
  let opened = "";
  const chrome = {
    storage: { local: storage(local), session: storage(session) },
    runtime: {
      id: popup.id, getURL: () => popup.url,
      onMessage: { addListener: (fn: Function) => { listener = fn; } },
    },
    tabs: { create: async ({url}: {url:string}) => { opened = url; } },
  };
  const responses = [
    { token: "test-browser-token", shadow: false }, { shadow: true, confirmed: "Away" },
    { shadow: false, pending: true }, { shadow: false, confirmed: "Available" }, { active: 0 }
  ];
  runInNewContext(code, {
    chrome, crypto, btoa, AbortSignal, TextEncoder,
    fetch: async (url:string, init:RequestInit) => {
      requests.push({url, init});
      return Response.json(responses.shift());
    },
  });
  const send = (msg: object, sender: object = popup) => new Promise(resolve => listener(msg, sender, resolve));
  expect(await send({op:"begin"})).toEqual({waiting:true});
  expect(new URL(opened).origin).toBe(origin);
  expect(new URL(opened).searchParams.get("challenge")).toHaveLength(43);
  expect(await send({op:"pair",code:"test-only"})).toEqual({connected:true, shadow:false});
  expect(session.size).toBe(0);
  const sender = { id:popup.id, frameId:0, origin:"https://meet.google.com",url:"https://meet.google.com/example" };
  const message = { op:"event",tabId:crypto.randomUUID(),seq:1,active:true, title:"ignored" };
  expect(await send(message,sender)).toEqual({});
  expect(await send({...message,seq:2},sender)).toEqual({});
  expect(await send({...message,seq:3,active:false},sender)).toEqual({confirmed:"Available"});
  expect(JSON.parse(String(requests[1].init.body))).toEqual({tabId:message.tabId,seq:1,active:true});
  await send({op:"disconnect"});
  expect(local.size).toBe(0);
  expect(requests.map(r=>r.url)).toEqual(["pair","event","event","event","disconnect"].map(s=>origin+"/api/"+s));
});

test("the public site links to the source and points support to GitHub Issues", async () => {
  const repo = "https://github.com/kbitgood/tallylight";
  expect(await read("public/index.html")).toContain('href="' + repo + '"');
  expect(await read("public/support.html")).toContain('href="' + repo + '/issues"');
  for (const slug of ["index", "setup", "privacy", "support", "terms", "zoom-test-plan"]) {
    expect(await read("public/" + slug + ".html")).not.toContain("mailto:");
  }
});

test("site and store assets have correct links, formats and dimensions", async () => {
  const pages = ["index", "support", "setup", "terms", "privacy", "zoom-test-plan"];
  for (const slug of pages) {
    const html = await read("public/" + slug + ".html");
    expect(html).not.toContain("<script");
    for (const match of html.matchAll(/href="\/([^"#]+)/g)) {
      const path = match[1];
      if (["review", "mark.svg", "site.css"].includes(path)) continue;
      expect(pages).toContain(path);
    }
  }
  for (const [name,w,h] of [
    ["icon",512,512],["zoom-cover",1824,176],["chrome-tile",440,280],
    ["chrome-start",1280,800],["chrome-finish",1280,800],["zoom-start",1200,780],["zoom-finish",1200,780],
  ] as const) {
    const bytes = Buffer.from(await Bun.file(join(root, "store/"+name+".png")).bytes());
    expect(bytes.readUInt32BE(16)).toBe(w);
    expect(bytes.readUInt32BE(20)).toBe(h);
    expect(bytes.length).toBeLessThan(1_000_000);
    if (name.startsWith("chrome-")) expect(bytes[25]).toBe(2);
  }
});

test("packaged Meet script brands only confirmed changes that match the current call", async () => {
  const banner = bannerFixture();
  let active = true;
  let inspect: () => void;
  const replies: ((value: object) => void)[] = [];
  runInNewContext(file("meet.js").toString(), {
    crypto,
    chrome: { runtime: { sendMessage: () => new Promise(resolve => replies.push(resolve)) } },
    document: {
      ...banner.document,
      querySelectorAll: () => active ? [{ getClientRects: () => [{}], getAttribute: () => null }] : [],
    },
    addEventListener(name: string, handler: () => void) {
      if (name === "visibilitychange") inspect = handler;
    },
    getComputedStyle: () => ({visibility: "visible"}),
    MutationObserver: class { observe() {} },
    setTimeout: banner.setTimeout, clearTimeout() {}, setInterval() {}, clearInterval() {},
  });
  const change = () => { active = !active; inspect(); };
  async function reply(value: object) {
    replies.shift()!(value);
    await Bun.sleep(0);
  }
  expect(banner.messages()).toEqual([]);
  await reply({confirmed: "In_A_Zoom_Meeting"});
  change(); await reply({confirmed: "Available"});
  change(); await reply({pending: true});
  change(); await reply({error: "unavailable"});
  change(); change();
  await reply({confirmed: "In_A_Zoom_Meeting"});
  await reply({confirmed: "Away"});
  expect(banner.messages()).toEqual([
    "Zoom status updated to In a meeting", "Zoom status updated to Available", "Zoom status updated to Away",
  ]);
  banner.checkDismissal();
});
