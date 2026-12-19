// ==UserScript==
// @name Tallylight Local
// @namespace ca.kbit.tallylight
// @version 1.1.1
// @match https://meet.google.com/*
// @inject-into content
// @run-at document-idle
// @noframes
// ==/UserScript==
(() => {
  const key = "__INSTALL_KEY__";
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
    showBanner(label);
  }
  // Inline SVG keeps the banner independent of Meet's styles and resource policy.
  function mark() {
    function shape(name, attributes) {
      const element = document.createElementNS("http://www.w3.org/2000/svg", name);
      for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
      return element;
    }
    const svg = shape("svg", {
      viewBox: "0 0 128 128", width: "36", height: "36", "aria-hidden": "true", focusable: "false",
    });
    svg.style.flex = "none";
    svg.append(
      shape("path", { fill: "#5528b4", d: "M44 43H84V93L44 119Z" }),
      shape("path", { fill: "#b82083", d: "M44 74 84 46V93L44 119Z" }),
      shape("path", { fill: "#ff5296", d: "M44 74 84 102 44 119Z" }),
      shape("path", { fill: "#8745fa", d: "M4 47 31 9H97L124 47Z" }),
      shape("path", { fill: "#e083ff", d: "M4 47 31 9H74L47 47Z" }),
      shape("circle", { cx: "84", cy: "28", r: "12", fill: "#ff5296", stroke: "#ffffff", "stroke-width": "3" }),
    );
    return svg;
  }
  function showBanner(label) {
    if (!document.body) return;
    banner?.remove();
    const host = document.createElement("div");
    host.style.cssText = "all:initial!important;position:fixed!important;top:16px!important;right:16px!important;" +
      "z-index:2147483647!important;pointer-events:none!important;max-width:calc(100vw - 32px)!important";
    const root = host.attachShadow({mode:"closed"});
    const panel = document.createElement("div");
    panel.setAttribute("role", "status");
    panel.setAttribute("aria-atomic", "true");
    panel.setAttribute("dir", "ltr");
    panel.setAttribute("lang", "en");
    panel.style.cssText = "display:flex;align-items:center;gap:12px;background:#211b32;color:#fff;" +
      "padding:12px 16px;border-radius:14px;box-shadow:0 4px 18px #16112440;font:500 14px/20px system-ui";
    const copy = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = "Tallylight";
    name.style.cssText = "display:block;color:#edd4ff;font:700 13px/18px system-ui;margin-bottom:2px";
    const status = document.createElement("div");
    status.textContent = "Zoom status updated to ";
    const value = document.createElement("span");
    value.style.whiteSpace = "nowrap";
    value.textContent = label;
    status.append(value);
    copy.append(name, status);
    root.append(panel);
    document.body.append(host);
    panel.append(mark(), copy);
    banner = host;
    setTimeout(() => host.remove(), 3500);
  }
  async function send(active) {
    const path = '/v1/' + id + '/' + (++seq) + '/' + (active ? 'join' : 'leave');
    try {
      if (typeof chrome !== "undefined" && chrome.runtime?.getManifest?.().name === "Tallylight Local") {
        const result = await chrome.runtime.sendMessage({path});
        if (!result?.ok) throw Error();
        showUpdate(result.confirmed);
        return;
      }
      const response = await fetch("http://127.0.0.1:52937" + path, {
        method: "POST", headers: {"X-Meet-Key": key}, keepalive: true, credentials: "omit",
        redirect: "error", referrerPolicy: "no-referrer"
      });
      if (!response.ok) throw Error();
      if (response.status === 200) showUpdate((await response.json()).confirmed);
    } catch {
      console.warn("Tallylight Local could not reach the local relay.");
    }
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
