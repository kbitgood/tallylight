const el=id=>document.getElementById(id);
function view(page,heading,description) {
  document.body.dataset.view=page;
  for (const name of ["start","pair","account","confirm"]) el(name).hidden = name!==page;
  el("heading").textContent=heading;
  el("description").textContent=description;
  el("error").hidden=true;
}
function render(r) {
  if (r.connected) {
    view("account",r.shadow?"Test mode":"Connected",r.shadow?
      "Meet calls are counted. Zoom updates are paused for your account.":
      "Your count includes calls in every linked browser.");
    el("counter").textContent=Number.isInteger(r.active) ? r.active+" active Meet "+(r.active===1?"tab":"tabs")+(r.pending?" · Updating…":"") : "Browser linked";
  } else if (r.waiting) {
    view("pair","Finish connecting","Paste the code from Tallylight within five minutes. Use the browser where you started.");
    el("code").focus();
  } else {
    view("start","Link your Zoom account","Update your Zoom status when you join a Google Meet call and restore it after your last call.");
  }
}
async function send(op,data={}) {
  document.querySelectorAll("button").forEach(b=>b.disabled=true);
  try {
    const r=await chrome.runtime.sendMessage({op,...data});
    if (r.error==="unauthorized"||r.error==="reauthorize") render({});
    if (r.error) throw Error(r.error);
    render(r);
    if(op==="pair") el("code").value="";
  } catch (e) {
    if (op==="status" && el("start").hidden) {
      view("account","Connection unavailable","Check your network and try again.");
      el("counter").textContent="Status unknown";
    }
    el("error").hidden=false;
    el("error").textContent=({invalid_pairing:"Check your code or start over to get a new one.",unauthorized:"The connection expired. Connect again.",reauthorize:"Zoom needs you to connect again."})[e.message] || "Unable to complete the request. Please try again.";
  } finally {
    document.querySelectorAll("button").forEach(b=>b.disabled=false);
  }
}
el("connect").onclick=el("restart").onclick=()=>send("begin");
el("pair").onsubmit=e=>{e.preventDefault();send("pair",{code:el("code").value.trim()})};
el("refresh").onclick=el("cancel").onclick=()=>send("status");
for(const op of ["disconnect","revoke"]) {
  el(op).onclick=()=>{
    view("confirm",el(op).textContent+"?",op==="disconnect"?
      "Removes every browser and the hosted Zoom connection. You can reconnect later.":
      "Removes this browser. Removing the last browser also disconnects the hosted Zoom account.");
    el("yes").onclick=()=>send(op);
    el("cancel").focus();
  }
}
send("status");
