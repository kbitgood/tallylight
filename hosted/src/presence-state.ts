import type { PresenceEvent, Restorable, Writable } from "./presence-types";

export const LEASE_MS = 110_000;
export const READ_WRITE_GAP_MS = 1_100;
export const MAX_TABS = 128;

interface Lease extends PresenceEvent {
  device: string;
  until: number;
}

export interface State {
  tabs: Lease[];
  revision: number;
  previous?: Restorable;
  trial?: { device: string; tabId: string; until: number };
  usedUntil?: number;
  cooldown?: number;
  pending?: {
    due: number;
    failures: number;
    observation?: { status: string; at: number };
  };
}

export const empty = (): State => ({ tabs: [], revision: 0 });
export const count = (s: State) => s.tabs.filter(t => t.active).length;

export function valid(e: PresenceEvent): boolean {
  return !!e && typeof e.tabId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(e.tabId)
    && Number.isSafeInteger(e.seq) && e.seq > 0 && typeof e.active === "boolean";
}

// Keep sequence tombstones for departed tabs. A delayed join must not undo a leave.
export function update(s: State, device: string, event: PresenceEvent, now: number) {
  const tab = s.tabs.find(t => t.device === device && t.tabId === event.tabId);
  if (tab && tab.seq >= event.seq) return "duplicate";
  const row = { device, tabId: event.tabId, active: event.active, seq: event.seq, until: now + LEASE_MS };
  if (tab) Object.assign(tab, row);
  else if (s.tabs.length >= MAX_TABS) return "full";
  else s.tabs.push(row);
  return "accepted";
}

export function expire(s: State, now: number) {
  s.tabs = s.tabs.filter(t => {
    if (t.until > now) return true;
    if (!t.active || t.until + LEASE_MS <= now) return false;
    t.active = false;
    t.until += LEASE_MS;
    return true;
  });
}

// Only cross the Zoom boundary on a zero/non-zero transition. A revision makes
// an in-flight read obsolete even when a tab leaves and rejoins during the gap.
export function transition(s: State, wasActive: boolean, now: number, shadow: boolean) {
  const active = count(s) > 0;
  if (active === wasActive) return false;
  s.revision++;
  delete s.pending;
  if (!shadow && active !== !!s.previous) {
    s.pending = { due: Math.max(now, s.cooldown ?? 0), failures: 0 };
  }
  return true;
}

export function target(s: State, status: string): Writable | undefined {
  if (count(s)) {
    if (!s.previous && (status === "Available" || status === "Away")) return "In_A_Zoom_Meeting";
  } else if (["In_A_Zoom_Meeting", "In_A_Meeting", "Offline"].includes(status)) {
    // Zoom can read back our successful meeting write as Offline on macOS.
    return s.previous;
  }
}

export function retryAfter(headers: Headers, now: number): number | undefined {
  const delays: number[] = [];
  for (const key of ["retry-after", "retry-in", "retry-at"]) {
    const value = headers.get(key)?.trim();
    if (!value) continue;
    const ms = /^\d+(\.\d+)?$/.test(value)
      ? Number(value) * 1000 - (key === "retry-at" ? now : 0)
      : Date.parse(value) - now;
    if (Number.isFinite(ms)) delays.push(Math.ceil(ms));
  }
  return delays.length ? Math.max(1_000, ...delays) : undefined;
}
