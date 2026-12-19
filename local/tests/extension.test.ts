import {bannerFixture} from "../../banner.fixture";
import {test, expect} from "bun:test";
import {runInNewContext} from "node:vm";
const script = await Bun.file("extension/meet.user.js").text();
test("lobby, two calls, background tab, leave and close", () => {
 const events:string[]=[];
 function tab(id:string) {
   let visible=false, inspect:Function, tick:Function;
   const handlers:Record<string,Function>={};
   runInNewContext(script,{
     crypto:{randomUUID:()=>id},
     document:{documentElement:{},querySelectorAll:(query:string)=>{
       expect(query).toContain("leave call");
       return [{getClientRects:()=>visible?[{}]:[],getAttribute:()=>null}];
     }},
     getComputedStyle:()=>({visibility:"visible"}),
     addEventListener:(k:string,f:Function)=>handlers[k]=f,
     MutationObserver:class {constructor(f:Function){inspect=f}observe(){}disconnect(){}},
     setTimeout:(run:Function)=>{run()},clearTimeout(){},
     setInterval:(run:Function)=>{tick=run},clearInterval(){},
     fetch:async (url:string)=>{events.push(new URL(url).pathname);return {ok:true}},
   });
   return {change(on:boolean){visible=on;inspect()},handlers,heartbeat(){tick()}};
 }
 const a=tab("a"), b=tab("b");
 expect(events).toEqual([]);
 a.change(true); a.change(true);b.change(true);a.handlers.visibilitychange();a.heartbeat();
 b.change(false);a.handlers.pagehide();
 expect(events).toEqual(["/v1/a/1/join","/v1/b/1/join","/v1/a/2/join","/v1/b/2/leave","/v1/a/3/leave"]);
});

for (const permission of ["granted", "default", "denied"]) {
  test("only confirmed Zoom writes show in-page banners with permission " + permission, async () => {
    const notices:string[]=[];
    const banner=bannerFixture();
    const resolve:((value:unknown)=>void)[]=[];
    let inCall=true;
    const handlers:Record<string,Function>={};
    runInNewContext(script,{
      crypto:{randomUUID:()=>"tab"},
      Notification:class {
        static permission=permission;
        constructor(message:string){notices.push(message)}
      },
      document:{
        ...banner.document,
        querySelectorAll:()=>inCall?[{getClientRects:()=>[{}],getAttribute:()=>null}]:[],
      },
      getComputedStyle:()=>({visibility:"visible"}),
      addEventListener:(k:string,f:Function)=>handlers[k]=f,
      MutationObserver:class{observe(){}disconnect(){}},
      setTimeout:banner.setTimeout,clearTimeout(){},setInterval(){},clearInterval(){},
      fetch:()=>new Promise(r=>resolve.push(r)), console:{warn(){}}
    });
    async function reply(status:number,confirmed?:string) {
      resolve.shift()!({status,ok:status<400,json:async()=>({confirmed})});
      await Bun.sleep(0);
    }
    expect(banner.messages()).toEqual([]);
    await reply(200,"In_A_Zoom_Meeting");
    expect(banner.messages()).toEqual(["Zoom status updated to In a meeting"]);
    const change=()=>{inCall=!inCall;handlers.visibilitychange()};
    change();await reply(200,"Available");
    change();await reply(204);
    change();await reply(429);
    change();change();await reply(200,"In_A_Zoom_Meeting");await reply(200,"Away");
    expect(banner.messages()).toEqual(["Zoom status updated to In a meeting","Zoom status updated to Available","Zoom status updated to Away"]);
    banner.checkDismissal();
    expect(notices).toEqual([]);
  });
}
