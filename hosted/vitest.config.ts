import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TOKEN_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
          PILOT_EMAILS: "pilot@example.com",
          ZOOM_CLIENT_ID: "test-only",
        },
      },
    }),
  ],
  test: { include: ["tests/**/*.test.ts", "src/**/*.test.ts"] },
});
