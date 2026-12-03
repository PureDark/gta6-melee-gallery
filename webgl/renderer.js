(() => {
"use strict";
const W=768,H=448,FPS=30;
const identity=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);

const arrays={f4:Float32Array,i2:Int16Array,u2:Uint16Array,f2:Uint16Array,u4:Uint32Array,u1:Uint8Array};
async function packet(source) {
  const ascii=atob(source[1]),z=new Uint8Array(ascii.length);
  for(let i=0;i<z.length;i++)z[i]=ascii.charCodeAt(i);
  const raw=await new Response(new Blob([z]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  return {meta:source[0],array:([type,offset,length])=>new arrays[type](raw,offset,length)};
}
function multiply(out,o,a,i,b,j) {
  for(let col=0;col<4;col++) {
    const k=j+4*col,x=b[k],y=b[k+1],z=b[k+2],w=b[k+3],d=o+4*col;
    out[d]=a[i]*x+a[i+4]*y+a[i+8]*z+a[i+12]*w;
    out[d+1]=a[i+1]*x+a[i+5]*y+a[i+9]*z+a[i+13]*w;
    out[d+2]=a[i+2]*x+a[i+6]*y+a[i+10]*z+a[i+14]*w;
    out[d+3]=a[i+3]*x+a[i+7]*y+a[i+11]*z+a[i+15]*w;
  }
}
function localMatrix(out,t,q,s,i) {
  const j=i*3,k=i*4;
  let x=q[k],y=q[k+1],z=q[k+2],w=q[k+3];
  const norm=1/Math.sqrt(x*x+y*y+z*z+w*w);x*=norm;y*=norm;z*=norm;w*=norm;
  const xx=x*x,yy=y*y,zz=z*z,xy=x*y,xz=x*z,yz=y*z,wx=w*x,wy=w*y,wz=w*z;
  out[0]=(1-2*(yy+zz))*s[j];out[1]=2*(xy+wz)*s[j];out[2]=2*(xz-wy)*s[j];out[3]=0;
  out[4]=2*(xy-wz)*s[j+1];out[5]=(1-2*(xx+zz))*s[j+1];out[6]=2*(yz+wx)*s[j+1];out[7]=0;
  out[8]=2*(xz+wy)*s[j+2];out[9]=2*(yz-wx)*s[j+2];out[10]=(1-2*(xx+yy))*s[j+2];out[11]=0;
  out[12]=t[j];out[13]=t[j+1];out[14]=t[j+2];out[15]=1;
}

async function initialize(canvas,model) {
  const gl=canvas.getContext("webgl2",{alpha:false,antialias:false,depth:true,powerPreference:"high-performance"});
  if(!gl)throw Error("浏览器没有可用的 WebGL 2 上下文");
  function program(vs,fs) {
    const p=gl.createProgram();
    for(const [type,src] of [[gl.VERTEX_SHADER,vs],[gl.FRAGMENT_SHADER,fs]]) {
      const s=gl.createShader(type);gl.shaderSource(s,src);gl.compileShader(s);
      if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(s));
      gl.attachShader(p,s);gl.deleteShader(s);
    }
    gl.linkProgram(p);
    if(!gl.getProgramParameter(p,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(p));
    const u={};
    for(let i=0;i<gl.getProgramParameter(p,gl.ACTIVE_UNIFORMS);i++){
      const n=gl.getActiveUniform(p,i).name;u[n]=gl.getUniformLocation(p,n);
    }
    return {p,u};
  }
  const sh=model.meta.shaders;
  const mesh=program(sh.vert,sh.frag),bg=program(sh.bgv,sh.bgf),floor=program(sh.floorv,sh.floorf);
  function buffer(target,bytes) {
    const buf=gl.createBuffer();gl.bindBuffer(target,buf);gl.bufferData(target,bytes,gl.STATIC_DRAW);return buf;
  }
  const corners=buffer(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]));
  for(const pass of [bg,floor]) {
    pass.vao=gl.createVertexArray();gl.bindVertexArray(pass.vao);gl.bindBuffer(gl.ARRAY_BUFFER,corners);
    const loc=gl.getAttribLocation(pass.p,"corner");gl.enableVertexAttribArray(loc);gl.vertexAttribPointer(loc,2,gl.FLOAT,false,0,0);
  }
  async function makeTexture(bytes) {
    const im=await createImageBitmap(new Blob([bytes]),{premultiplyAlpha:"none",colorSpaceConversion:"none"});
    const t=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,t);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,gl.RGBA,gl.UNSIGNED_BYTE,im);gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    im.close();return t;
  }

  const attrs=[["pos",3,gl.FLOAT,false],["normal",3,gl.SHORT,true],["uv",2,gl.HALF_FLOAT,false],["bone",4,gl.UNSIGNED_SHORT,false],
    ["weight",4,gl.UNSIGNED_SHORT,true],["bone1",4,gl.UNSIGNED_SHORT,false],["weight1",4,gl.UNSIGNED_SHORT,true],["paint",3,gl.UNSIGNED_BYTE,true]];
  const skins={};
  const weapons=new WeakMap();
  let weaponPass,white;
  function uploadWeapon(data) {
    if(weapons.has(data))return weapons.get(data);
    const ready=(async()=>{
      if(!weaponPass){
        weaponPass=program(`#version 300 es
          precision highp float;
          in vec3 pos,normal,paint; in vec2 uv;
          uniform mat4 vp,placement,grip;
          out vec3 world,smoothNormal,vertexPaint; out vec2 st;
          void main(){
            mat4 m=placement*grip; vec4 p=m*vec4(pos,1.);
            world=p.xyz; smoothNormal=mat3(m)*normal; vertexPaint=paint; st=uv; gl_Position=vp*p;
          }`,sh.frag);
        white=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,white);
        gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([255,255,255,255]));
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
      }
      const images=await Promise.all(data.meta.textures.map(ref=>makeTexture(data.array(ref))));
      const fields=[attrs[0],attrs[1],attrs[2],attrs[7]];
      return data.meta.parts.map(part=>{
        const vao=gl.createVertexArray();gl.bindVertexArray(vao);
        part.a.forEach((ref,i)=>{
          const [name,size,type,normalized]=fields[i],loc=gl.getAttribLocation(weaponPass.p,name);
          buffer(gl.ARRAY_BUFFER,data.array(ref));
          gl.enableVertexAttribArray(loc);gl.vertexAttribPointer(loc,size,type,normalized,0,0);
        });
        buffer(gl.ELEMENT_ARRAY_BUFFER,data.array(part.index));
        return {vao,texture:images[part.tex]||white,count:part.index[2],mask:part.mask,
          type:part.index[0]==="u2"?gl.UNSIGNED_SHORT:gl.UNSIGNED_INT};
      });
    })();
    weapons.set(data,ready);return ready;
  }
  async function uploadActors(model){
    const textures=await Promise.all(model.meta.textures.map(ref=>makeTexture(model.array(ref))));
    for(const [name,rig] of Object.entries(model.meta.skins)) {
      const n=rig.parent.length;
      const parts=rig.parts.map(p=>{
        const vao=gl.createVertexArray();gl.bindVertexArray(vao);
        p.a.forEach((ref,i)=>{
          buffer(gl.ARRAY_BUFFER,model.array(ref));const [key,size,type,normalized]=attrs[i],loc=gl.getAttribLocation(mesh.p,key);
          gl.enableVertexAttribArray(loc);gl.vertexAttribPointer(loc,size,type,normalized,0,0);
        });
        buffer(gl.ELEMENT_ARRAY_BUFFER,model.array(p.index));
        return {...p,texture:textures[p.tex],vao,count:p.index[2],type:p.index[0]==="u2"?gl.UNSIGNED_SHORT:gl.UNSIGNED_INT};
      });
      const base=rig.base.map(model.array),slots=[];
      for(let i=0;i<4;i++) {
        const t=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,t);
        gl.texStorage2D(gl.TEXTURE_2D,1,gl.RGBA32F,4,n);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);slots.push({texture:t});
      }
      skins[name]={n,parts,base,parent:rig.parent,inv:model.array(rig.inv),slots,next:0,
        local:base.map(v=>new Float32Array(v)),world:new Float32Array(n*16),pal:new Float32Array(n*16),mat:new Float32Array(16)};
    }
  }
  await uploadActors(model);
  function pose(rig,clip,frame) {
    const existing=rig.slots.find(slot=>slot.clip===clip && slot.frame===frame);
    if(existing)return existing.texture;
    const slot=rig.slots[rig.next++%rig.slots.length];slot.clip=clip;slot.frame=frame;
    rig.local.forEach((v,i)=>v.set(rig.base[i]));
    for(const {prop,dyn,ids,data} of clip.channels) {
      const dst=rig.local[prop],stride=prop===1?4:3,scale=prop===1?1/32767:1;
      let off=dyn?frame*ids.length*stride:0;
      for(const joint of ids)for(let c=0;c<stride;c++)dst[joint*stride+c]=data[off++]*scale;
    }
    for(let i=0;i<rig.n;i++) {
      localMatrix(rig.mat,rig.local[0],rig.local[1],rig.local[2],i);
      if(rig.parent[i]<0)rig.world.set(rig.mat,i*16);
      else multiply(rig.world,i*16,rig.world,rig.parent[i]*16,rig.mat,0);
      multiply(rig.pal,i*16,rig.world,i*16,rig.inv,i*16);
    }
    gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,slot.texture);
    gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,4,rig.n,gl.RGBA,gl.FLOAT,rig.pal);
    return slot.texture;
  }
  function render(r,actors,tracks,localFrame,xf,w,h,weapon) {
    gl.viewport(0,0,w,h);gl.scissor(0,0,w,h);gl.clearColor(.9,.91,.89,1);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST);gl.useProgram(bg.p);gl.uniform3f(bg.u.shade,.88,.90,.88);
    gl.bindVertexArray(bg.vao);gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
    gl.useProgram(floor.p);gl.uniform3f(floor.u.shade,.88,.90,.88);gl.uniformMatrix4fv(floor.u.vp,false,r.vp);
    gl.uniform3f(floor.u.floorpos,r.center[0],r.floor,r.center[2]);gl.uniform2f(floor.u.center,r.center[0],r.center[2]);gl.uniform1f(floor.u.paired,actors.length===2?1:0);
    for(let i=0;i<actors.length;i++){
      const v=tracks[i].hips,k=localFrame*3,a=v[k],b=v[k+1],c=v[k+2];
      gl.uniform2f(i?floor.u.partnerShadow:floor.u.shadow,xf[0]*a+xf[4]*b+xf[8]*c+xf[12],xf[2]*a+xf[6]*b+xf[10]*c+xf[14]);
    }
    gl.bindVertexArray(floor.vao);gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
    gl.enable(gl.DEPTH_TEST);gl.useProgram(mesh.p);gl.uniformMatrix4fv(mesh.u.vp,false,r.vp);gl.uniformMatrix4fv(mesh.u.placement,false,xf);
    gl.uniform1i(mesh.u.palette,1);gl.uniform1i(mesh.u.albedo,0);
    for(let i=0;i<actors.length;i++) {
      const rig=skins[actors[i]],texture=pose(rig,tracks[i],localFrame);
      gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,texture);gl.uniform1f(mesh.u.partner,i);
      gl.activeTexture(gl.TEXTURE0);
      for(const p of rig.parts) {
        gl.bindTexture(gl.TEXTURE_2D,p.texture);gl.uniform3fv(mesh.u.tint,p.tint);gl.uniform1f(mesh.u.mask,p.mask);
        gl.uniform1f(mesh.u.cloth,p.cloth);gl.bindVertexArray(p.vao);gl.drawElements(gl.TRIANGLES,p.count,p.type,0);
      }
    }
    if(weapon){
      const u=weaponPass.u,grip=tracks[0].grip;
      gl.useProgram(weaponPass.p);gl.uniformMatrix4fv(u.vp,false,r.vp);gl.uniformMatrix4fv(u.placement,false,xf);
      gl.uniformMatrix4fv(u.grip,false,grip,localFrame*16,16);
      gl.uniform1i(u.albedo,0);gl.uniform3f(u.tint,1,1,1);gl.uniform1f(u.cloth,0);gl.uniform1f(u.partner,0);
      gl.activeTexture(gl.TEXTURE0);
      for(const p of weapon){
        gl.bindTexture(gl.TEXTURE_2D,p.texture);gl.uniform1f(u.mask,p.mask);
        gl.bindVertexArray(p.vao);gl.drawElements(gl.TRIANGLES,p.count,p.type,0);
      }
    }
  }
  gl.enable(gl.SCISSOR_TEST);gl.disable(gl.CULL_FACE);
  return {render,uploadActors,uploadWeapon,renderer:gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info")?.UNMASKED_RENDERER_WEBGL || gl.RENDERER)};
}
window.GTAWebGLGPU={initialize,packet};
})();
