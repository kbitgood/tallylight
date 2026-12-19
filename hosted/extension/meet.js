(() => {
  const id = crypto.randomUUID();
  let joined = false, timer, beat, seq = 0;
  const selector = 'button[aria-label*="leave call" i],button[aria-label*="leave meeting" i],button[aria-label*="hang up" i],[role="button"][aria-label*="leave call" i]';
  const labels = new Map([
    ["In_A_Zoom_Meeting", "In a meeting"], ["Available", "Available"], ["Away", "Away"]
  ]);
  let banner;
  function showUpdate(status) {
    const label = labels.get(status);
    if (!label || joined !== (status === "In_A_Zoom_Meeting")) return;
    showBanner("Zoom status updated to " + label);
  }
  function showBanner(message) {
    if (!document.body) return;
    banner?.remove();
    const node = document.createElement("div");
    node.setAttribute("role", "status");
    node.textContent = message;
    node.style.cssText = "position:fixed;top:16px;right:16px;z-index:2147483647;" +
      "background:#202124;color:white;padding:12px 16px;border-radius:10px;" +
      "box-shadow:0 2px 8px #0003;font:500 14px/20px system-ui;pointer-events:none";
    document.body.append(node);
    banner = node;
    setTimeout(() => node.remove(), 3500);
  }
  async function send(active) {
    try {
      const result = await chrome.runtime.sendMessage({op:"event", tabId:id, seq:++seq, active});
      if (result?.confirmed) showUpdate(result.confirmed);
    } catch { /* Tab closed or extension unloaded. Stale calls expire automatically. */ }
  }
  function change(active) {
    if (active === joined) return;
    joined = active;
    clearInterval(beat);
    send(active);
    if (active) beat = setInterval(() => send(true), 25000);
  }
  function inspect() {
    timer = undefined;
    const active = Array.from(document.querySelectorAll(selector)).some(el =>
      el.getClientRects().length && el.getAttribute("aria-hidden") !== "true" &&
      getComputedStyle(el).visibility !== "hidden");
    change(active);
  }
  const observer = new MutationObserver(() => {
    if (!timer) timer = setTimeout(inspect, 350);
  });
  function start() {
    observer.observe(document.documentElement, {childList:true, subtree:true, attributes:true,
      attributeFilter:["aria-label", "aria-hidden", "hidden"]});
    inspect();
  }
  addEventListener("pagehide", () => {
    observer.disconnect();
    clearTimeout(timer);
    change(false);
  });
  addEventListener("pageshow", e => { if (e.persisted) start(); });
  addEventListener("visibilitychange", inspect);
  start();
})();
