import type { Presence } from "./presence";
import type { Pairing } from "./pairing";

export interface Env {
  PRESENCE: DurableObjectNamespace<Presence>;
  PAIRING: DurableObjectNamespace<Pairing>;
  TOKEN_KEY: string;
  ZOOM_CLIENT_ID: string;
  PILOT_EMAILS?: string;
  ALLOWED_EMAILS?: string;
  DEPLOYMENT?: string;
  SHADOW_EMAILS?: string;
  REVIEW_INVITES?: string;
  SHADOW_MODE: string;
  ORIGIN: string;
  AUTH_LIMIT: RateLimit;
  ASSETS?: Fetcher;
  ZOOM_WEBHOOK_SECRET?: string;
  ZOOM_WEBHOOK_CLIENT_ID?: string;
  LIVE_DEVICE_HASH?: string;
  LIVE_UNTIL_MS?: string;
}
