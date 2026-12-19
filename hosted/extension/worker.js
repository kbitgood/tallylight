const origin = "https://relay.example.com";
const local = chrome.storage.local;
const trusted = local.setAccessLevel({accessLevel:"TRUSTED_CONTEXTS"});
const temp = chrome.storage.session;
const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");

async function request(path, payload, token) {
  const response = await fetch(origin + "/api/" + path, {
    method: payload ? "POST" : "GET",
    headers: { "Content-Type":"application/json", ...(token ? {Authorization:"Bearer " + token} : {}) },
    body: payload ? JSON.stringify(payload) : undefined,
    credentials: "omit", redirect: "error", referrerPolicy:"no-referrer", cache:"no-store",
    signal: AbortSignal.timeout(30000)
  });
  const result = await response.json();
  if (!response.ok) return {error:result.error || "unavailable"};
  return result;
}
async function dispatch(msg, sender) {
  await trusted;
  if (sender.id !== chrome.runtime.id) return {error:"unauthorized"};
  const {token} = await local.get("token");
  if (msg.op === "event") {
    if (sender.origin !== "https://meet.google.com" || sender.frameId !== 0 ||
        !/^https:\/\/meet\.google\.com\//.test(sender.url) || !token) return {};
    const {tabId,seq,active} = msg;
    if (!/^[a-f0-9-]{36}$/.test(tabId) || !Number.isSafeInteger(seq) || seq<1 || typeof active!=="boolean") return {};
    const {confirmed,shadow} = await request("event",{tabId,seq,active},token);
    return shadow === false && confirmed ? {confirmed} : {};
  }
  if (sender.url !== chrome.runtime.getURL("popup.html")) return {error:"unauthorized"};
  if (msg.op === "begin" && !token) {
    const verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = encode(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(verifier))));
    await temp.set({verifier});
    await chrome.tabs.create({url:origin + "/connect?challenge=" + challenge});
    return {waiting:true};
  }
  const {verifier} = await temp.get("verifier");
  if (msg.op === "pair" && verifier && !token) {
    const grant = await request("pair",{code:msg.code,verifier});
    if (!grant.token) return {error:grant.error || "invalid_pairing"};
    await local.set({token:grant.token});
    await temp.remove("verifier");
    return {connected:true,shadow:grant.shadow};
  }
  if (!token) return {waiting:!!verifier};
  if (!["status","revoke","disconnect"].includes(msg.op)) return {error:"invalid_request"};
  const result = await request(msg.op,msg.op==="status"?undefined:{},token);
  if (result.error === "unauthorized" || result.error === "reauthorize" || (!result.error && msg.op!=="status")) {
    await local.remove("token");
    return {connected:false, error:result.error};
  }
  return {...result,connected:true};
}
chrome.runtime.onMessage.addListener((msg,sender,respond)=>{
  dispatch(msg,sender).then(respond,()=>respond({error:"unavailable"}));
  return true;
});
