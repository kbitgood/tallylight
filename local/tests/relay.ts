import {strict as assert} from "node:assert";
const base="http://127.0.0.1:52937";
const health=async()=>await (await fetch(base+"/health")).json();
assert.deepEqual(await health(),{active:0,live:false},"Run on an idle dry-run relay only");
const key=(await Bun.file(process.env.HOME+"/Library/Application Support/TallylightLocal/key").text()).trim();
const a=crypto.randomUUID(),b=crypto.randomUUID();
async function post(path:string,token=key,origin="https://meet.google.com"){
 const r=await fetch(base+"/v1/"+path,{method:"POST",headers:{"X-Meet-Key":token,Origin:origin}});
 return r.status;
}
assert.equal(await post(a+"/1/join","invalid"),403);
assert.equal(await post(a+"/1/join",key,"https://example.org"),403);
assert.equal(await post(a+"/1/join"),204);
assert.equal(await post(b+"/1/join"),204);
assert.equal((await health()).active,2);
await post(b+"/2/leave");await post(b+"/1/join");
assert.equal((await health()).active,1);
await post(a+"/2/leave");
assert.equal((await health()).active,0);
console.log("Dry run passed. Two calls, stale join, final leave, invalid key and origin.");
