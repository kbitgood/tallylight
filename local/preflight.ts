const host = "127.0.0.1";

// Only an idle copy of our own LaunchAgent may be replaced.
export async function checkPort(service: string, port = 52937) {
  try {
    const listener = Bun.listen({
      hostname: host, port, exclusive: true,
      socket: { data() {}, open(socket) { socket.end(); } },
    });
    listener.stop(true);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
  }
  const job = Bun.spawnSync(["/bin/launchctl", "print", service]);
  const pid = job.success && job.stdout.toString().match(/^\s*pid = (\d+)$/m)?.[1];
  if (!pid || !Bun.spawnSync([
    "/usr/sbin/lsof", "-nP", "-a", "-p", pid,
    "-iTCP@" + host + ":" + port, "-sTCP:LISTEN", "-Fp",
  ]).success) {
    throw Error("Another process uses port " + port + ". Stop it before installing Tallylight Local.");
  }
  const health = await fetch("http://" + host + ":" + port + "/health", {
    redirect: "error", signal: AbortSignal.timeout(2000),
  });
  if (!health.ok || (await health.json()).active !== 0) {
    throw Error("Wait until the local relay is idle before updating.");
  }
}
