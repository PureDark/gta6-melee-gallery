(() => {
"use strict";
const base=new URL(".",document.currentScript.src),site=new URL("../",base).href;
const W=768,H=448,identity=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);
const routes=new Map(),indexes=new Map(),chunks=new Map(),scripts=new Map(),groups=new Map(),states=new WeakMap(),visible=new Set();
const surface=document.createElement("canvas");surface.width=W;surface.height=H;
let gpu=null,gpuLoading=null,model=null,modelLoading=null,tickHandle=null,cleanup=null;
function key(value) {
  let k=String(value??"").replaceAll("\\","/").split(/[?#]/)[0];
  if(k.startsWith(site))k=decodeURIComponent(k.slice(site.length));
  return k.replace(/^(\.\/)+/,"");
}
function script(file) {
  const name=key(file);
  if(!scripts.has(name)) {
    const promise=new Promise((ok,fail)=>{
      const tag=document.createElement("script");const url=new URL(name,base);if(name.startsWith("npc/"))url.search="?v=ring1";if(name==="renderer.js"||name.startsWith("weapons/"))url.search="?v=wh1";tag.src=url.href;tag.async=true;
      tag.onload=()=>{tag.remove();ok()};tag.onerror=()=>{tag.remove();fail(Error("无法读取 "+name))};
      document.head.append(tag);
    });
    scripts.set(name,promise);promise.catch(()=>scripts.delete(name));
  }
  return scripts.get(name);
}
function defineIndex(entries) {
  for(const [source,file] of Object.entries(entries))indexes.set(key(source),file);
}
function defineRoutes(entries) {
  for(const [source,data] of Object.entries(entries))routes.set(key(source),data);
}
function registerChunk(file,meta,base64) {
  chunks.set(key(file),{meta,base64,data:null,clips:new Map()});
}
const weaponPackets=new Map();
function registerWeapon(id,meta,base64) {
  weaponPackets.set(id,{source:[meta,base64]});
}
async function weaponPacket(id) {
  if(!weaponPackets.has(id))await script("weapons/models/"+id+".js");
  const entry=weaponPackets.get(id);
  if(!entry)throw Error("找不到武器模型 "+id);
  if(!entry.data)entry.data=GTAWebGLGPU.packet(entry.source).then(data=>{entry.source=null;return data;});
  return entry.data;
}
const actorPackets=new Map(),uploads=new WeakMap();
async function ensureActor(renderer,id){
  if(!uploads.has(renderer))uploads.set(renderer,new Map());
  const ready=uploads.get(renderer);
  if(!ready.has(id)){
    const task=(async()=>{
      await script('npc/'+id+'.js');
      if(!actorPackets.has(id)){
        actorPackets.set(id,GTAWebGLGPU.packet(window['NPC_'+id]));
        delete window['NPC_'+id];
      }
      await renderer.uploadActors(await actorPackets.get(id));
    })();
    ready.set(id,task);task.catch(()=>ready.delete(id));
  }
  return ready.get(id);
}
async function getGPU() {
  if(gpu)return gpu;
  if(!gpuLoading)gpuLoading=(async()=>{
    await Promise.all([window.GTAWebGLGPU?null:script("renderer.js"),model||window.GTA_WEBGL_MODELS?null:script("models.js")]);
    if(!model)model=await (modelLoading||=GTAWebGLGPU.packet(window.GTA_WEBGL_MODELS));
    window.GTA_WEBGL_MODELS=null;
    gpu=await GTAWebGLGPU.initialize(surface,model);return gpu;
  })().catch(error=>{gpuLoading=null;throw error});
  return gpuLoading;
}
async function route(source) {
  if(!routes.has(source) && indexes.has(source))await script(indexes.get(source));
  const r=routes.get(source);
  if(!r)throw Error("找不到动作 "+source);
  if(!r.frames || !r.parts?.length || !r.actors?.length || !r.vp || !r.center)throw Error("不完整的动作 "+source);
  return r;
}
async function tracks(part) {
  const file=key(part.chunk);
  if(!chunks.has(file))await script(file);
  const bank=chunks.get(file);
  if(!bank)throw Error("动作包未注册 "+file);
  if(!bank.clips.has(part.clip)) {
    const loading=(async()=>{
      const [data]=await Promise.all([bank.data||=(async()=>{
        if(!window.GTAWebGLGPU)await script("renderer.js");
        const decoded=await GTAWebGLGPU.packet([bank.meta,bank.base64]);bank.base64=null;return decoded;
      })()]);
      const clip=data.meta.clips[part.clip];
      if(!clip)throw Error("动作包中缺少片段 "+part.clip);
      return clip.map(t=>({hips:data.array(t.hips),grip:t.grip?data.array(t.grip):null,
        channels:t.channels.map(([prop,dyn,ids,ref])=>({prop,dyn,ids,data:data.array(ref)}))}));
    })();
    bank.clips.set(part.clip,loading);
  }
  return bank.clips.get(part.clip);
}
function wake() {
  if(tickHandle===null && !document.hidden && visible.size)tickHandle=requestAnimationFrame(tick);
}
function fire(s,name,detail) {
  s.node.dispatchEvent(detail===undefined?new Event(name):new CustomEvent(name,{detail}));
}
function rawTime(s,now) {return s.seconds+(s.paused?0:Math.max(0,now-s.since)/1000);}
function time(s,now=performance.now()) {
  const raw=rawTime(s,now),duration=s.route?s.route.frames/(s.route.fps||30):0;
  return !duration?raw:s.loop?raw%duration:Math.min(raw,duration);
}
function fail(s,err) {
  if(s.error||s.dead)return;
  s.error=err instanceof Error?err:new Error(String(err));
  const ctx=s.node.getContext("2d");ctx.fillStyle="#e8eee5";ctx.fillRect(0,0,s.node.width,s.node.height);
  ctx.fillStyle="#304938";ctx.font="18px Microsoft YaHei, sans-serif";ctx.fillText("无法播放该动作",18,36);
  s.node.title=s.error.message;fire(s,"error",{message:s.error.message,error:s.error});console.warn(s.error.message);
}
function clipRange(data,range) {
  if(!range)return data;
  const [start,end]=range;
  if(!Number.isInteger(start)||!Number.isInteger(end)||start<0||end>data.frames||start>=end)throw Error("动作预览区间无效");
  const parts=[];
  for(const [i,p] of data.parts.entries()){
    const from=Math.max(p.at,start),to=Math.min(data.parts[i+1]?.at??data.frames,end);
    if(from>=to)continue;
    const cut={...p,at:from-start};
    if(p.frameMap)cut.frameMap=p.frameMap.slice(from-p.at,to-p.at);
    else cut.offset=(p.offset||0)+from-p.at;
    parts.push(cut);
  }
  return {...data,frames:end-start,parts};
}
function loadRoute(s) {
  if(s.route||s.loading||s.error||!s.source)return;
  const token=s.token;
  s.loading=Promise.all([route(s.source),getGPU()]).then(([data])=>{
    if(s.dead||token!==s.token)return;
    s.route=clipRange(data,s.range);s.loading=null;
    if(!s.everStarted){s.since=s.group?groupStart(s.group):performance.now();s.everStarted=true;}
    fire(s,"loadedmetadata");fire(s,"durationchange");wake();
  }).catch(e=>{if(token===s.token)fail(s,e)});
}
function partFor(r,frame) {
  let i=0;
  while(i+1<r.parts.length && r.parts[i+1].at<=frame)i++;
  return i;
}
function loadPart(s,i) {
  if(s.tracks.has(i))return s.tracks.get(i);
  if(s.pending.has(i))return null;
  s.pending.add(i);const token=s.token;
  tracks(s.route.parts[i]).then(value=>{
    if(token===s.token&&!s.dead){s.tracks.set(i,value);s.pending.delete(i);wake();}
  }).catch(e=>{if(token===s.token)fail(s,e)});
  return null;
}
function render(s,now) {
  if(!s.route){loadRoute(s);return;}
  if(!gpu||s.error)return;
  if(s.route.models && (s.actorGPU!==gpu||s.actorRoute!==s.route)){
    const renderer=gpu,route=s.route,token=s.token;
    if(s.pendingActors!==route||s.pendingRenderer!==renderer){
      s.pendingActors=route;s.pendingRenderer=renderer;
      Promise.all(route.models.map(id=>ensureActor(renderer,id))).then(()=>{
        if(!s.dead&&token===s.token&&renderer===gpu){s.actorGPU=renderer;s.actorRoute=route;wake();}
      }).catch(err=>{if(token===s.token&&renderer===gpu)fail(s,err);});
    }
    return;
  }
  if(s.route.weapon && s.weaponGPU!==gpu){
    const renderer=gpu,token=s.token;
    if(s.waitingGPU!==renderer){
      s.waitingGPU=renderer;
      weaponPacket(s.route.weapon).then(data=>renderer.uploadWeapon(data)).then(parts=>{
        if(!s.dead&&token===s.token&&renderer===gpu){s.weapon=parts;s.weaponGPU=renderer;wake();}
      }).catch(err=>{if(token===s.token&&renderer===gpu)fail(s,err);});
    }
    return;
  }
  const r=s.route,fps=r.fps||30,raw=rawTime(s,now);
  if(!s.paused&&!s.loop&&raw>=r.frames/fps){
    s.seconds=r.frames/fps;s.paused=true;s.ended=true;fire(s,"pause");fire(s,"ended");
  }
  const frame=Math.min(r.frames-1,Math.floor(time(s,now)*fps+1e-5));
  const i=partFor(r,frame),p=r.parts[i],loaded=loadPart(s,i);
  if(!loaded)return;
  if(s.last===frame&&!s.resized)return;
  // Prepare the upcoming cut before reaching it, even when the next clip starts only a few frames later.
  if(!s.paused && i+1<r.parts.length && r.parts[i+1].at-frame<fps*1.5)loadPart(s,i+1);
  if(r.models&&i+1<r.parts.length&&r.parts[i+1].at-frame<60)loadPart(s,i+1);
  const prev=s.last;s.last=frame;s.resized=false;
  const w=s.width||W,h=Math.max(1,Math.round(w*H/W));
  const node=s.node;if(node.width!==w)node.width=w;if(node.height!==h)node.height=h;
  let local=frame-p.at+(p.offset||0);
  if(p.frameMap)local=p.frameMap[frame-p.at];
  const actors=p.actors||r.actors;
  try{
    let camera=p.camera||r;
    if(r.follow){
      const k=Math.floor(frame/15),a=r.follow[k],b=r.follow[k+1]||a,t=frame/15-k;
      const y=r.floors[k],next=r.floors[k+1]??y;
      camera={...r,floor:y+(next-y)*t,vp:a.map((v,j)=>v+(b[j]-v)*t)};
    }
    gpu.render(camera,actors,loaded,local,p.placement||identity,w,h,s.weapon);
    const ctx=node.getContext("2d",{alpha:false});
    ctx.drawImage(surface,0,H-h,w,h,0,0,w,h);
  }catch(e){fail(s,e);return;}
  s.presented++;
  if(!s.ready){s.ready=true;fire(s,"loadeddata");fire(s,"canplay");if(!s.paused)fire(s,"playing");}
  const mediaTime=frame/fps;
  const info={mediaTime,presentedFrames:s.presented,width:w,height:h,expectedDisplayTime:now,presentationTime:now,processingDuration:0};
  const callbacks=[...s.callbacks.values()];s.callbacks.clear();
  for(const fn of callbacks)fn(now,info);
  fire(s,"frame",{frame,mediaTime,part:i});
  if(prev<0||frame<prev||now-s.lastEvent>200){s.lastEvent=now;fire(s,"timeupdate");}
}
function tick(now) {
  tickHandle=null;let continuing=false;
  for(const s of visible){
    if(s.dead||s.error||!s.node.isConnected)continue;
    render(s,now);
    if(s.route&&gpu&&s.tracks.size&&!s.paused)continuing=true;
  }
  if(continuing)wake();
}
function groupStart(name) {
  if(!groups.has(name))groups.set(name,performance.now());
  return groups.get(name);
}
const observer=new IntersectionObserver(entries=>{
  for(const e of entries) {
    const s=states.get(e.target);if(!s)continue;
    if(e.isIntersecting && e.intersectionRect.width>0 && e.intersectionRect.height>0){
      visible.add(s);s.width=Math.max(1,Math.min(W,Math.round(e.boundingClientRect.width*devicePixelRatio)));
      s.resized=true;loadRoute(s);
    }else visible.delete(s);
  }
  wake();
});
const resizer=new ResizeObserver(entries=>{
  for(const e of entries){const s=states.get(e.target);if(!s)continue;
    const w=Math.max(1,Math.min(W,Math.round(e.contentRect.width*devicePixelRatio)));
    if(w!==s.width){s.width=w;s.resized=true;}
  }
  wake();
});
function setSource(node,source,range) {
  const s=states.get(node);if(!s)return;
  if(range===undefined)range=s.range;
  const path=key(source);
  if(path===s.source&&!s.error&&range?.[0]===s.range?.[0]&&range?.[1]===s.range?.[1])return;
  s.range=range;
  s.source=path;s.token++;s.route=null;s.loading=null;s.tracks.clear();s.pending.clear();
  s.weapon=null;s.waitingGPU=null;s.weaponGPU=null;
  s.last=-1;s.ready=false;s.resized=true;s.error=null;s.ended=false;s.presented=0;s.seconds=0;s.since=performance.now();s.everStarted=false;
  node.dataset.source=path;node.removeAttribute("title");fire(s,"emptied");
  if(visible.has(s)){loadRoute(s);wake();}
}
function seek(s,seconds) {
  if(!Number.isFinite(Number(seconds)))return;
  s.seconds=Math.max(0,Number(seconds));s.since=performance.now();s.ended=false;s.last=-1;s.everStarted=true;
  fire(s,"seeking");s.resized=true;wake();fire(s,"seeked");fire(s,"timeupdate");
}
function play(s,now=performance.now()) {
  if(s.dead||s.error)return Promise.reject(s.error||Error("播放器已关闭"));
  if(s.ended){s.ended=false;s.seconds=0;}
  if(s.paused){s.paused=false;s.since=now;fire(s,"play");if(s.ready)fire(s,"playing");}
  if(visible.has(s))loadRoute(s);wake();return Promise.resolve();
}
function pause(s,now=performance.now()) {
  if(s.paused)return;
  s.seconds=time(s,now);s.paused=true;s.everStarted=true;fire(s,"pause");wake();
}
function destroy(node) {
  const s=states.get(node);if(!s)return;
  s.dead=true;s.token++;visible.delete(s);observer.unobserve(node);resizer.unobserve(node);
  s.callbacks.clear();s.pending.clear();s.tracks.clear();states.delete(node);
}
function observeRemovals() {
  if(cleanup||!document.body)return;
  cleanup=new MutationObserver(records=>{
    for(const record of records)for(const el of record.removedNodes) {
      if(el.nodeType!==1||el.isConnected)continue;
      if(states.has(el))destroy(el);
      for(const p of el.querySelectorAll("canvas.gta-webgl-player"))if(!p.isConnected)destroy(p);
    }
  });
  cleanup.observe(document.body,{subtree:true,childList:true});
}
function create(source,options={}) {
  const node=document.createElement("canvas");node.className="gta-webgl-player";node.width=W;node.height=H;
  node.style.aspectRatio=W+"/"+H;node.setAttribute("role","img");node.setAttribute("aria-label",options.label||"双人动作预览");
  const now=performance.now(),s={node,source:null,group:options.group||null,range:options.range,seconds:0,since:now,token:0,
    paused:options.autoplay===false,loop:options.loop!==false,dead:false,ready:false,ended:false,error:null,
    tracks:new Map(),pending:new Set(),callbacks:new Map(),serial:0,lastEvent:0,presented:0};
  states.set(node,s);
  Object.defineProperties(node,{
    src:{get:()=>s.source,set:value=>setSource(node,value)},currentSrc:{get:()=>s.source},
    currentTime:{get:()=>time(s),set:v=>seek(s,v)},duration:{get:()=>s.route?s.route.frames/(s.route.fps||30):NaN},
    paused:{get:()=>s.paused},ended:{get:()=>s.ended},error:{get:()=>s.error},loop:{get:()=>s.loop,set:v=>s.loop=Boolean(v)},
    readyState:{get:()=>s.ready?4:s.route?1:0},videoWidth:{get:()=>s.ready?W:0},videoHeight:{get:()=>s.ready?H:0},
    currentFrame:{get:()=>Math.max(0,s.last)},play:{value:()=>play(s)},pause:{value:()=>pause(s)},
    requestVideoFrameCallback:{value:fn=>{s.callbacks.set(++s.serial,fn);return s.serial}},
    cancelVideoFrameCallback:{value:id=>s.callbacks.delete(id)}
  });
  observeRemovals();setSource(node,source);observer.observe(node);resizer.observe(node);
  return node;
}
function each(nodes,fn){for(const n of nodes){const s=states.get(n);if(s)fn(s);}}
function restart(nodes) {
  const t=performance.now();each(nodes,s=>{if(s.group)groups.set(s.group,t);s.seconds=0;s.since=t;s.everStarted=true;s.ended=false;
    s.last=-1;fire(s,"seeking");fire(s,"seeked");fire(s,"timeupdate");});
  wake();
}
function setPlaying(nodes,playing) {const t=performance.now();each(nodes,s=>playing?play(s,t).catch(()=>{}):pause(s,t));}
surface.addEventListener("webglcontextlost",event=>{event.preventDefault();gpu=null;gpuLoading=null;});
surface.addEventListener("webglcontextrestored",()=>getGPU().then(()=>{for(const s of visible)s.resized=true;wake();}));
document.addEventListener("visibilitychange",wake);
window.GTAWebGL={create,setSource,destroy,restart,setPlaying,defineRoutes,defineIndex,registerRouteFiles:defineIndex,
  registerChunk,registerWeapon,
  npcSequences:()=>script("npc/sequences.js").then(()=>window.npcSequences),
  npcLibrary:()=>script("npc/index.js").then(()=>window.npcMoves),
  weaponLibrary:()=>Promise.all([script("weapons/catalog.js"),script("weapons/actions.js")]),
  get renderer(){return gpu?.renderer||"";}};
})();
