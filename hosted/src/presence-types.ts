// The Worker authenticates the session and derives both the DO name and device ID.
// A tab sends only an opaque random ID, an increasing sequence and its activity.
export interface ZoomTokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

export interface PresenceEvent {
  tabId: string;
  seq: number;
  active: boolean;
}

export type Restorable = "Available" | "Away";
export type Writable = Restorable | "In_A_Zoom_Meeting";

export type PresenceResult =
  | { error: "unauthorized" | "invalid_event" | "test_in_progress" | "too_many_tabs" | "reauthorize" | "unavailable" }
  | { active: number; shadow: boolean; confirmed?: Writable; pending?: boolean };
