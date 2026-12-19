import { checkPort } from "./preflight";
import { signedRelay } from "./signing";
import { mkdir, readFile, chmod, rename } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
const home = process.env.HOME!;
const dir = join(home, "Library/Application Support/TallylightLocal");
const label = "ca.kbit.tallylight.local";
const agent = join(home, "Library/LaunchAgents", label + ".plist");
const mode = Bun.argv[2];
if (!["serve","dry-run"].includes(mode)) throw Error("Choose dry-run or serve");
const clientId = process.env.TALLYLIGHT_ZOOM_CLIENT_ID;
if (!clientId || !/^[A-Za-z0-9_-]+$/.test(clientId)) throw Error("Set TALLYLIGHT_ZOOM_CLIENT_ID to the public ID of your Zoom app");
const domain = "gui/"+process.getuid!();
await checkPort(domain+"/"+label);
process.umask(0o077);
async function existing(path: string) {
  try { return await readFile(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
async function save(path: string, data: Buffer | string, executable = false) {
  const old = await existing(path);
  if (old?.equals(Buffer.from(data))) return;
  const tmp = path + "." + randomBytes(8).toString("hex");
  if (await existing(tmp)) throw Error("Temporary file exists");
  await Bun.write(tmp, data);
  await chmod(tmp, executable ? 0o700 : 0o600);
  await rename(tmp,path);
}
function run(args:string[]) {
  const result = Bun.spawnSync(args,{stdout:"inherit",stderr:"inherit"});
  if (result.exitCode) throw Error(args[0] + " failed");
}
run(["cargo","build","--locked","--release"]);
await checkPort(domain+"/"+label);
await mkdir(join(dir,"extension"),{recursive:true,mode:0o700});
await mkdir(join(home,"Library/LaunchAgents"),{recursive:true});
const relay = await signedRelay("target/release/meet-presence", dir, label);
// Keep the approved helper byte-for-byte stable across relay-only rebuilds.
const helper = join(dir,"meet-presence-zoom");
const stamp = join(dir,"zoom-helper-build");
const hash = new Bun.CryptoHasher("sha256");
hash.update(clientId);
for (const path of ["src/bin/meet-presence-zoom.rs","src/zoom.rs","src/logging.rs","src/rate.rs","Cargo.lock","Cargo.toml",join(dir,"signing-identity")]) {
  hash.update(await readFile(path));
}
const version = hash.digest("hex");
const fingerprint = (await readFile(join(dir,"signing-identity"),"utf8")).trim();
const requirement = 'identifier "' + label + '.zoom" and certificate leaf = H"' + fingerprint + '"';
if ((await existing(stamp))?.toString() !== version ||
    Bun.spawnSync(["/usr/bin/codesign","--verify","--strict","-R="+requirement,helper]).exitCode !== 0) {
  await save(helper,await signedRelay("target/release/meet-presence-zoom",dir,label+".zoom"),true);
  await save(stamp,version);
}
const keyFile = join(dir,"key");
const key = (await existing(keyFile))?.toString().trim() ?? randomBytes(32).toString("hex");
if (!/^[0-9a-f]{64}$/.test(key)) throw Error("Invalid local key");
await save(keyFile,key);
for (const file of ["meet.user.js","manifest.json","worker.js"]) {
  const source = await Bun.file("extension/"+file).text();
  await save(join(dir,"extension",file),source.replaceAll("__INSTALL_KEY__",key));
}
const bin = join(dir,"meet-presence");
await save(bin,relay,true);
const xmlDir=dir.replaceAll("&","&amp;").replaceAll("<","&lt;");
await save(agent,`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xmlDir}/meet-presence</string><string>${mode}</string></array>
<key>WorkingDirectory</key><string>${xmlDir}</string>
<key>StandardErrorPath</key><string>${xmlDir}/relay.log</string>
<key>KeepAlive</key><true/>
<key>ProcessType</key><string>Background</string>
</dict></plist>`);
if (Bun.spawnSync(["launchctl","print",domain+"/"+label]).exitCode===0) {
  run(["launchctl","bootout",domain+"/"+label]);
}
run(["launchctl","bootstrap",domain,agent]);
run(["ardia","scripts","install",join(dir,"extension/meet.user.js")]);
