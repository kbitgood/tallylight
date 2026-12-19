chrome.runtime.onMessage.addListener(({path}, sender, respond) => {
  if (sender.origin !== "https://meet.google.com" || sender.frameId !== 0 ||
      !/^\/v1\/[a-f0-9-]{36}\/\d+\/(join|leave)$/.test(path)) return;
  fetch("http://127.0.0.1:52937" + path, {
    method:"POST", headers:{"X-Meet-Key":"__INSTALL_KEY__"}, redirect:"error", credentials:"omit"
  }).then(async r => respond({
    ok: r.ok, confirmed: r.status === 200 ? (await r.json()).confirmed : undefined
  })).catch(() => respond({ok:false}));
  return true;
});
