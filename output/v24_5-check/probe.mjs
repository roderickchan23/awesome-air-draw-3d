import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const CHROME='C://Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT=9249; const PROFILE=path.join(os.tmpdir(),'chrome-probe');
fs.rmSync(PROFILE,{recursive:true,force:true});
const chrome=spawn(CHROME,['--headless=new','--no-sandbox','--disable-dev-shm-usage','--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader',`--remote-debugging-port=${PORT}`,`--user-data-dir=${PROFILE}`,'--window-size=680,700','about:blank'],{stdio:'ignore'});
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const jsonGet=async(url)=>{for(let i=0;i<60;i++){try{const r=await fetch(url);if(r.ok)return await r.json();}catch{}await sleep(200);}throw new Error('cdp');};
let ws,nextId=1;const pending=new Map();
const send=(method,params={})=>new Promise((resolve,reject)=>{const id=nextId++;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});
try{
  const targets=await jsonGet(`http://127.0.0.1:${PORT}/json/list`);
  const page=targets.find(t=>t.type==='page');
  ws=new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej;});
  ws.onmessage=(ev)=>{const m=JSON.parse(ev.data);if(m.id&&pending.has(m.id)){pending.get(m.id).resolve(m.result);pending.delete(m.id);}};
  const errors=[];
  await send('Runtime.enable');
  await send('Page.enable');
  // capture console + exceptions
  await send('Runtime.evaluate',{expression:`window.__errs=[];window.onerror=(m,s,l,c,e)=>{window.__errs.push(String(m)+' @'+l+':'+c+(e?' '+(e.stack||''):''));};1`});
  await send('Page.navigate',{url:'http://127.0.0.1:5173/awesome-air-draw-3d/output/v24_5-check/calib.html?video=IMG_4378.mp4'});
  await sleep(8000);
  const r=await send('Runtime.evaluate',{expression:`JSON.stringify({errs:window.__errs, status:document.getElementById('status')?.textContent?.slice(0,300), hasCalib:!!window.__calib, title:document.title})`,returnByValue:true});
  console.log('probe:',r.result.value);
}catch(e){console.log('probe error:',e.message);}finally{try{ws.close();}catch{}chrome.kill('SIGKILL');process.exit(0);}
