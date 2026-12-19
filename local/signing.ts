import { copyFile, mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

export async function signedRelay(source: string, dir: string, label: string) {
  const pin = join(dir, "signing-identity");
  const identity = (await readFile(pin, "utf8")).trim();
  if (!/^[a-f0-9]{40}$/i.test(identity)) throw Error("Expected a signing certificate fingerprint in " + pin);

  // Bind future builds to this certificate and identifier, not a build-specific hash.
  const requirement = `identifier "${label}" and certificate leaf = H"${identity}"`;
  const stage = await mkdtemp(join(tmpdir(), "meet-sign-"));
  const file = join(stage, "meet-presence");
  try {
    await copyFile(source, file, constants.COPYFILE_EXCL);
    const codesign = (...args: string[]) => {
      const result = Bun.spawnSync(["/usr/bin/codesign", ...args, file], {stderr:"inherit"});
      if (result.exitCode !== 0) throw Error("Could not sign or verify the relay. Installation stopped.");
    };
    codesign("--force", "--sign", identity, "--identifier", label,
      "--timestamp=none", "--requirements", "=designated => " + requirement);
    codesign("--verify", "--strict", "-R=" + requirement);
    return await readFile(file);
  } finally {
    if (await Bun.file(file).exists()) await unlink(file);
    await rmdir(stage);
  }
}
