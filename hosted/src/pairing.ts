import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

type Claim = { ciphertext: string; expires: number };

// Names combine the one-time code with the extension's challenge. A different
// verifier routes to a different object and cannot consume a valid claim.
export class Pairing extends DurableObject<Env> {
  async issue(ciphertext: string, expires: number) {
    await this.ctx.storage.setAlarm(expires);
    await this.ctx.storage.put("claim", { ciphertext, expires });
  }

  claim(): string | null {
    return this.ctx.storage.transactionSync(() => {
      const claim = this.ctx.storage.kv.get<Claim>("claim");
      this.ctx.storage.kv.delete("claim");
      return claim && claim.expires > Date.now() ? claim.ciphertext : null;
    });
  }

  // Review codes are single-use across profiles, including concurrent callbacks.
  async redeem(expires: number) {
    if (expires <= Date.now()) return false;
    await this.ctx.storage.setAlarm(expires);
    return this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.kv.get("spent") || expires <= Date.now()) return false;
      this.ctx.storage.kv.put("spent", true);
      return true;
    });
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
