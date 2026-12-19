// Run with Bun. Stage only named extension resources, never a whole project folder.
import { mkdir, mkdtemp, rename } from "node:fs/promises";
import { join } from "node:path";

const root = import.meta.dir;
const source = join(root, "extension");
const manifest = await Bun.file(join(source, "manifest.json")).json();
const origin = new URL(manifest.homepage_url).origin;
if (manifest.host_permissions.length !== 1 || manifest.host_permissions[0] !== origin + "/*") {
  throw Error("Check production host permissions");
}
const dist = join(root, "dist");
await mkdir(dist, { recursive: true });
const stage = await mkdtemp(join(dist, "extension-"));
const files = ["manifest.json", "popup.html", "popup.js", "popup.css", "meet.js", "worker.js",
  ...Object.values(manifest.icons) as string[]];
for (const name of files) {
  const shared = name === "worker.js" || name === "meet.js";
  const input = Bun.file(join(shared ? join(root, "../extension") : source, name));
  let bytes: Uint8Array = await input.bytes();
  if (name === "worker.js") {
    const code = new TextDecoder().decode(bytes);
    const replaced = code.replace(/^const origin = "https:\/\/relay\.example\.com";/,
      "const origin = " + JSON.stringify(origin) + ";");
    if (code === replaced) throw Error("Worker origin placeholder changed. Check the production build.");
    bytes = new TextEncoder().encode(replaced);
  }
  await Bun.write(join(stage, name), bytes);
}
const output = join(dist, "Tallylight-" + manifest.version + ".zip");
const temp = stage + ".zip";
const zipped = Bun.spawnSync(["zip", "-Xq", temp, ...files], { cwd: stage });
if (!zipped.success) throw Error(zipped.stderr.toString());
if ((await Bun.file(output).exists())) await Bun.file(output).bytes();
await rename(temp, output);
console.log(JSON.stringify({ stage, output, origin, files }));
