import { test, expect } from "bun:test";
import { checkPort } from "../preflight";

test("another process blocks installation until the port is free", async () => {
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({active: 0}) });
  const port = other.port!;
  const service = "gui/" + process.getuid!() + "/invalid.tallylight.preflight-test";
  try {
    await expect(checkPort(service, port)).rejects.toThrow("Another process");
  } finally {
    other.stop(true);
  }
  await checkPort(service, port);
});
