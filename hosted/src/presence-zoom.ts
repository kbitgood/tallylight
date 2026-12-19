import { configured, production } from "./access";
import { seal, unseal } from "./crypto";
import type { Env } from "./env";
import { retryAfter } from "./presence-state";
import type { Writable, ZoomTokens } from "./presence-types";

const PRESENCE = "https://api.zoom.us/v2/users/me/presence_status";
const TOKEN = "https://zoom.us/oauth/token";
const REVOKE = "https://zoom.us/oauth/revoke";
const TOKEN_KEY = "grant";

export class Reauthorize extends Error {}
export class Throttle extends Error {
  constructor(readonly delay?: number, readonly perSecond = false) {
    super("Zoom request limited");
  }
}

type Grant = ZoomTokens & { expiresAt: number };

async function request(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(9_000) });
  if (res.status === 429) {
    const data = await res.json<{ message?: string }>().catch(() => null);
    throw new Throttle(retryAfter(res.headers, Date.now()), /per-second/i.test(data?.message ?? ""));
  }
  if (res.status === 401 || (url === TOKEN && res.status === 400)) throw new Reauthorize();
  if (!res.ok) throw new Error(`Zoom request failed (${res.status})`);
  return res;
}

// Only call within the DO's serialized Zoom operations. Each refresh replaces
// the previous single-use refresh token before another operation can start.
export class Zoom {
  constructor(private ctx: DurableObjectState, private env: Env) {}

  async store(tokens: ZoomTokens, issuedAt = Date.now()): Promise<Grant> {
    const { access_token, refresh_token, expires_in } = tokens;
    if (!access_token || !refresh_token || !Number.isFinite(expires_in) || expires_in <= 0) {
      throw new Reauthorize();
    }
    const grant = { access_token, refresh_token, expires_in, expiresAt: issuedAt + 1000 * expires_in };
    const ciphertext = await seal(this.env.TOKEN_KEY, JSON.stringify(grant), this.ctx.id.toString());
    this.ctx.storage.kv.put(TOKEN_KEY, ciphertext);
    return grant;
  }

  private async grant(): Promise<Grant> {
    const ciphertext = this.ctx.storage.kv.get<string>(TOKEN_KEY);
    if (!ciphertext) throw new Reauthorize();
    return JSON.parse(await unseal(this.env.TOKEN_KEY, ciphertext, this.ctx.id.toString()));
  }

  private async refresh(grant: Grant): Promise<Grant> {
    const res = await request(TOKEN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token", refresh_token: grant.refresh_token, client_id: this.env.ZOOM_CLIENT_ID,
      }),
    });
    return this.store(await res.json<ZoomTokens>());
  }

  async access(): Promise<Grant> {
    const grant = await this.grant();
    return grant.expiresAt - Date.now() < 60_000 ? this.refresh(grant) : grant;
  }

  async read(): Promise<{ status: string; token: string }> {
    const grant = await this.access();
    const get = (token: string) => request(PRESENCE, { headers: { authorization: "Bearer " + token } });
    let token = grant.access_token;
    const res = await get(token).catch(async err => {
      if (!(err instanceof Reauthorize)) throw err;
      token = (await this.refresh(grant)).access_token;
      return get(token);
    });
    const { status } = await res.json<{ status?: string }>();
    if (!status) throw new Error("Missing Zoom presence");
    return { status, token };
  }

  async write(token: string, status: Writable, trialUntil?: number) {
    if (production(this.env) && (!configured(this.env) || this.ctx.storage.kv.get<boolean>("protected") !== false || trialUntil !== undefined)) {
      throw new Error("Production writes disabled");
    }
    if (this.env.SHADOW_MODE !== "false") {
      // After the deadline only restoration of an earlier write is allowed.
      if (!trialUntil || (status === "In_A_Zoom_Meeting" &&
        (Date.now() >= trialUntil || Number(this.env.LIVE_UNTIL_MS) !== trialUntil || !this.env.LIVE_DEVICE_HASH))) {
        throw new Error("Zoom writes disabled");
      }
    }
    await request(PRESENCE, {
      method: "PUT",
      body: JSON.stringify({ status }),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    });
  }

  async revoke() {
    const grant = await this.access();
    await request(REVOKE, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: grant.access_token, client_id: this.env.ZOOM_CLIENT_ID }),
    });
  }
}
