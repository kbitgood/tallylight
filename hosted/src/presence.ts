import { DurableObject } from "cloudflare:workers";
import { configured, production } from "./access";
import { digest } from "./crypto";
import type { Env } from "./env";
import type { PresenceEvent, PresenceResult, Writable, ZoomTokens } from "./presence-types";
import {
  count, empty, expire, READ_WRITE_GAP_MS, target, transition, update, valid, type State,
} from "./presence-state";
import { Reauthorize, Throttle, Zoom } from "./presence-zoom";

// One SQLite-backed object per authenticated Zoom user.
// The synchronous KV interface is SQLite-backed. A single state write records
// both the leases and the resulting intent, even if network I/O later fails.
export class Presence extends DurableObject<Env> {
  #zoom = new Zoom(this.ctx, this.env);
  #tail: Promise<void> = Promise.resolve();
  #closing = false;
  #writing = false;
  #wake?: number;

  // Serialize only credential and Zoom I/O. Incoming tab events must be able
  // to cancel a pending write during a GET, a refresh, or the spacing delay.
  #serialize<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.#tail.then(fn);
    this.#tail = task.then(() => {}, () => {});
    this.ctx.waitUntil(this.#tail);
    return task;
  }

  get #shadow() { return this.env.SHADOW_MODE !== "false" || (production(this.env) && (!configured(this.env) || this.#kv.get<boolean>("protected") !== false)); }
  get #kv() { return this.ctx.storage.kv; }
  get #devices() { return this.#kv.get<string[]>("devices") ?? []; }
  get #expiry() { return this.#kv.get<Record<string, number>>("expiry") ?? {}; }
  #load(): State { return this.#kv.get<State>("presence") ?? empty(); }

  #result(confirmed?: Writable): PresenceResult {
    const state = this.#load();
    const shadow = this.#shadow && !state.trial && !confirmed;
    return {
      active: count(state), shadow,
      ...(state.pending && !shadow ? { pending: true } : {}),
      ...(confirmed ? { confirmed } : {}),
    };
  }

  #save(state: State) {
    if (state.trial && !count(state) && !state.pending && !state.previous && !this.#writing) delete state.trial;
    this.#kv.put("presence", state);
    // Earlier alarms can safely run and reschedule themselves. Avoid resetting
    // the alarm on every heartbeat when the next deadline moves later.
    const deadlines = [...state.tabs.map(t => t.until), ...Object.values(this.#expiry)];
    const removed = this.#kv.get<number>("removed");
    if (removed && removed + 300_000 > Date.now()) deadlines.push(removed + 300_000);
    else if (removed) this.#kv.delete("removed");
    if (state.trial && count(state)) deadlines.push(state.trial.until);
    if (state.pending && (!this.#shadow || state.trial)) deadlines.push(state.pending.due);
    const next = Math.min(...deadlines);
    if (!Number.isFinite(next)) {
      this.#wake = undefined;
      return this.ctx.storage.deleteAlarm();
    }
    if (this.#wake !== undefined && this.#wake <= next) return Promise.resolve();
    this.#wake = next;
    return this.ctx.storage.setAlarm(next);
  }

  async linkDevice(tokens: ZoomTokens, deviceId: string,
    expires = Date.now() + 90 * 86_400_000, issuedAt = Date.now(), protectedProfile?: boolean): Promise<PresenceResult> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) return { error: "invalid_event" };
    return this.#serialize(async () => {
      if (this.#closing || expires <= Date.now() || issuedAt <= (this.#kv.get<number>("removed") ?? 0)) {
        return { error: "unauthorized" };
      }
      if (this.#devices.length >= 64 && !this.#devices.includes(deviceId)) return { error: "unavailable" };
      // A second browser may finish pairing before the first. Keep the newest grant.
      if (issuedAt >= (this.#kv.get<number>("issued") ?? 0)) {
        await this.#zoom.store(tokens, issuedAt);
        this.#kv.put("issued", issuedAt);
        if (production(this.env)) this.#kv.put("protected",protectedProfile !== false);
        this.#kv.delete("reauthorize");
      }
      this.#kv.put("devices", [...new Set([...this.#devices, deviceId])]);
      this.#kv.put("expiry", { ...this.#expiry, [deviceId]: expires });
      await this.#save(this.#load());
      return this.#result();
    });
  }

  status(deviceId: string): PresenceResult {
    if (this.#closing || !this.#devices.includes(deviceId)) return { error: "unauthorized" };
    if (this.#kv.get("reauthorize")) return { error: "reauthorize" };
    return this.#result();
  }

  async event(deviceId: string, e: PresenceEvent): Promise<PresenceResult> {
    if (this.#closing || !this.#devices.includes(deviceId)) return { error: "unauthorized" };
    if (!valid(e)) return { error: "invalid_event" };
    const until = Number(this.env.LIVE_UNTIL_MS);
    const matches = !production(this.env) && this.#shadow && e.active && this.env.LIVE_DEVICE_HASH
      && await digest(deviceId) === this.env.LIVE_DEVICE_HASH;
    if (this.#closing || !this.#devices.includes(deviceId)) return { error: "unauthorized" };
    if (this.#kv.get("reauthorize")) return { error: "reauthorize" };
    const now = Date.now();
    const state = this.#load();
    const wasActive = count(state) > 0;
    if (state.trial && (state.trial.device !== deviceId || state.trial.tabId !== e.tabId ||
        (e.active && (!wasActive || now >= state.trial.until)))) return { error: "test_in_progress" };
    expire(state, now);
    const change = update(state, deviceId, e, now);
    if (change === "full") return { error: "too_many_tabs" };
    if (change === "duplicate") return this.#result();
    // A test is a single join/leave cycle. Heartbeats cannot extend its deadline.
    if (matches && !wasActive && !state.trial && !state.previous && !state.pending &&
        Number.isSafeInteger(until) && until > now && until <= now + 300_000 && until > (state.usedUntil ?? 0)) {
      state.trial = { device: deviceId, tabId: e.tabId, until };
      state.usedUntil = until;
    }
    return this.#record(state, wasActive);
  }

  async revoke(deviceId: string): Promise<PresenceResult> {
    const devices = this.#devices;
    if (this.#closing || !devices.includes(deviceId)) return { error: "unauthorized" };
    if (devices.length === 1) return this.disconnect(deviceId);
    this.#kv.put("devices", devices.filter(id => id !== deviceId));
    const expiry = this.#expiry;
    delete expiry[deviceId];
    this.#kv.put("expiry", expiry);
    const state = this.#load();
    const wasActive = count(state) > 0;
    state.tabs = state.tabs.filter(t => t.device !== deviceId);
    return this.#record(state, wasActive);
  }

  // Only the Worker invokes the no-argument form, after verifying Zoom's
  // deauthorization webhook. In that case the grant is already invalid.
  async disconnect(deviceId?: string, deauthorizedAt?: number): Promise<PresenceResult> {
    if (deauthorizedAt !== undefined && deauthorizedAt < (this.#kv.get<number>("issued") ?? 0)) {
      return this.#result();
    }
    if (this.#closing || (deviceId !== undefined && !this.#devices.includes(deviceId))) {
      return { error: "unauthorized" };
    }
    this.#closing = true;
    return this.#serialize(async () => {
      try {
        if (deviceId !== undefined) {
          const state = this.#load();
          state.tabs = [];
          if ((!this.#shadow || state.trial) && state.previous) {
            // A best-effort restore must never prevent deleting the grant.
            await this.#restore(state).catch(() => {});
          }
          await this.#zoom.revoke().catch(() => {});
        }
      } finally {
        this.#wake = undefined;
        await this.ctx.storage.deleteAll();
        // Keep only a timestamp until any unclaimed browser pairing has expired.
        if (deauthorizedAt !== undefined || deviceId !== undefined) {
          this.#kv.put("removed", deauthorizedAt ?? Date.now());
          await this.ctx.storage.setAlarm(Date.now() + 300_000);
        }
        this.#closing = false;
      }
      return { active: 0, shadow: this.#shadow };
    });
  }

  async #restore(state: State) {
    const { status, token } = await this.#zoom.read();
    const desired = target(state, status);
    if (!desired) return;
    await new Promise(resolve => setTimeout(resolve, READ_WRITE_GAP_MS));
    await this.#zoom.write(token, desired, state.trial?.until);
  }

  async alarm() {
    this.#wake = undefined;
    if (this.#closing) return;
    if (this.#kv.get("removed") && !this.#devices.length) {
      await this.ctx.storage.deleteAll();
      return;
    }
    for (const [id, expires] of Object.entries(this.#expiry)) {
      if (expires <= Date.now()) await this.revoke(id);
    }
    if (!this.#devices.length) return;
    const state = this.#load();
    const wasActive = count(state) > 0;
    expire(state, Date.now());
    if (state.trial && Date.now() >= state.trial.until) {
      for (const tab of state.tabs) tab.active = false;
    }
    await this.#record(state, wasActive, true);
  }

  async #record(state: State, wasActive: boolean, alarm = false): Promise<PresenceResult> {
    const now = Date.now();
    const shadow = this.#shadow && !state.trial;
    const changed = transition(state, wasActive, now, shadow);
    if (shadow) delete state.pending;
    if ((changed || alarm) && state.pending && state.pending.due <= now) {
      // Persist a watchdog before crossing the network in case the isolate dies.
      state.pending.due = now + 45_000;
      await this.#save(state);
      return this.#serialize(() => this.#sync(state.revision));
    }
    await this.#save(state);
    return this.#result();
  }

  #current(revision: number) {
    const state = this.#load();
    if (this.#closing || (this.#shadow && !state.trial) || !state.pending || state.revision !== revision) return;
    if (state.trial && count(state) && Date.now() >= state.trial.until) return;
    if (state.tabs.some(t => t.active) && !state.tabs.some(t => t.active && t.until > Date.now())) return;
    return state;
  }

  async #sync(revision: number): Promise<PresenceResult> {
    const initial = this.#current(revision);
    if (!initial?.pending) return this.#result();
    let observed = initial.pending.observation;
    try {
      let token: string;
      if (observed && Date.now() - observed.at < 20_000) {
        token = (await this.#zoom.access()).access_token;
      } else {
        const read = await this.#zoom.read();
        token = read.token;
        observed = { status: read.status, at: Date.now() };
      }
      const state = this.#current(revision);
      if (!state) return this.#result();
      const desired = target(state, observed.status);
      if (!desired) {
        if (!count(state)) delete state.previous;
        delete state.pending;
        await this.#save(state);
        return this.#result();
      }
      const wait = observed.at + READ_WRITE_GAP_MS - Date.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      if (!this.#current(revision)) return this.#result();
      this.#writing = true;
      try {
        await this.#zoom.write(token, desired, state.trial?.until);
      } finally {
        this.#writing = false;
      }

      // A newer join or leave can arrive while Zoom is processing the PUT.
      // Record the actual effect, then reconcile with the latest desired state.
      const latest = this.#load();
      if (desired === "In_A_Zoom_Meeting") {
        latest.previous = observed.status === "Away" ? "Away" : "Available";
      } else delete latest.previous;
      delete latest.cooldown;
      delete latest.pending;
      const reversed = !!count(latest) !== !!latest.previous;
      if (reversed) latest.pending = { due: Date.now() + READ_WRITE_GAP_MS, failures: 0 };
      await this.#save(latest);
      return this.#result(!this.#closing && latest.revision === revision ? desired : undefined);
    } catch (err) {
      const state = this.#current(revision);
      if (!state?.pending) {
        const latest = this.#load();
        if (latest.trial && !count(latest) && !latest.previous && !latest.pending) await this.#save(latest);
        return this.#result();
      }
      if (err instanceof Reauthorize) {
        // Never carry an old meeting or restoration across a consent break.
        // The tester must check Zoom directly if the grant died during a PUT.
        this.#kv.put("reauthorize", true);
        state.tabs = [];
        state.revision++;
        delete state.trial;
        delete state.previous;
        delete state.pending;
        await this.#save(state);
        return { error: "reauthorize" };
      }
      const failures = state.pending.failures++;
      const delay = err instanceof Throttle
        ? err.delay ?? (err.perSecond ? Math.min(60_000, 2000 * 2 ** Math.min(5, failures)) : 65_000)
        : Math.min(300_000, 5_000 * 2 ** Math.min(failures, 6));
      if (err instanceof Throttle && observed) state.pending.observation = observed;
      else delete state.pending.observation;
      state.cooldown = state.pending.due = Date.now() + delay;
      await this.#save(state);
      return this.#result();
    }
  }
}
