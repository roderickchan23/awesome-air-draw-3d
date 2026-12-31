import * as THREE from 'three';
import { V2Controller, type V2Host } from '../../src/v2/V2Controller';
import { DEFAULT_SETTINGS } from '../../src/utils/Constants';
import type { BimanualFrame, DetectedHand } from '../../src/camera/BimanualTypes';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { NO_HAND_STATE } from '../../src/camera/GestureDetector';

const VW=800,VH=600,VIDEO_W=640,VIDEO_H=480,CAM_DIST=500;
const camera=new THREE.PerspectiveCamera(50,VW/VH,1,4000);
camera.position.set(0,0,CAM_DIST);camera.lookAt(0,0,0);camera.updateMatrixWorld(true);camera.updateProjectionMatrix();
const camPos=camera.getWorldPosition(new THREE.Vector3());
function unproject(screen,z){const v=new THREE.Vector3((screen.x/VW)*2-1,1-(screen.y/VH)*2,0.5).unproject(camera);const d=v.sub(camPos).normalize();return camPos.clone().addScaledVector(d,(z-camPos.z)/d.z);}
class El { id='';className='';textContent='';innerHTML='';dataset={};style={};classList={add(){},remove(){},toggle(){return false},contains(){return false}};addEventListener(){}removeEventListener(){}querySelector(){return new El()}querySelectorAll(){return[]}appendChild(e){return e}remove(){}setAttribute(){}getAttribute(){return null}getBoundingClientRect(){return{x:0,y:0,width:VW,height:VH,left:0,top:0,right:VW,bottom:VH}}click(){}contains(){return false}}
const els=new Map<string,El>();
(globalThis as any).document={getElementById:(id:string)=>{let e=els.get(id);if(!e){e=new El();e.id=id;els.set(id,e)}return e},querySelector:()=>new El(),querySelectorAll:()=>[],createElement:()=>new El(),addEventListener(){},body:new El(),documentElement:new El()};
(globalThis as any).window={devicePixelRatio:1,addEventListener(){},removeEventListener(){}};
const lm=(x,y,z=0):NormalizedLandmark=>({x,y,z,visibility:0.99});
function hand(role,pinch,pinching,palmWidthPx=100):DetectedHand{
  const cx=pinch.x/VW,cy=pinch.y/VH,half=palmWidthPx/(2*VIDEO_W);
  const l=Array.from({length:21},(_,i)=>lm(cx+(i%5)*0.002,cy+Math.floor(i/5)*0.002));
  l[0]=lm(cx,cy+0.12);l[5]=lm(cx-half,cy+0.06);l[9]=lm(cx,cy+0.04);l[17]=lm(cx+half,cy+0.06);
  const d=pinching?0.004:0.09;l[4]=lm(cx-d/2,cy);l[8]=lm(cx+d/2,cy);
  return {landmarks:l,worldLandmarks:null,handedness:role,handednessConfidence:0.99,timestamp:performance.now()};
}
class FakeOverlay{
  scene=new THREE.Scene();camera=camera;brushTip=null as any;cursorPoint=null as any;
  viewportW(){return VW}viewportH(){return VH}visibleWidthAtZ0(){return 2*CAM_DIST*Math.tan(THREE.MathUtils.degToRad(25))*(VW/VH)}
  worldToScreen(p){const v=p.clone().project(camera);return{x:((v.x+1)/2)*VW,y:((1-v.y)/2)*VH}}
  landmarkToScreen(nx,ny){return{x:nx*VW,y:ny*VH}}
  screenToNdc(px,py){return{x:(px/VW)*2-1,y:1-(py/VH)*2}}
  rayFromScreen(px,py){const rc=new THREE.Raycaster();rc.setFromCamera(new THREE.Vector2((px/VW)*2-1,1-(py/VH)*2),camera);return rc}
  unprojectScreenAtZ(px,py,z){const r=this.rayFromScreen(px,py).ray;const t=(z-r.origin.z)/r.direction.z;return t>1e-3?r.origin.clone().addScaledVector(r.direction,t):null}
  updateMapping(){}setMirrored(){}setVideoSource(){}setCoordinateFrame(){}setHandStates(){}setWorkspaceBounds(){}setPlaneHelper(){}setAxisHighlight(){}
  setCursor(p){this.cursorPoint=p}setBrushTip(p){this.brushTip=p}setCursorState(){}setPreviewLine(){}dispose(){}
}
class Tracker{frame:any={hands:[],stale:false,heldMs:0,error:false,timestamp:0};detectBimanual(_v,t){return{...this.frame,timestamp:t}}}
const tracker=new Tracker(),overlay=new FakeOverlay();
const host={getVideo:()=>({videoWidth:VIDEO_W,videoHeight:VIDEO_H,srcObject:null}),getCameraManager:()=>({isRunning:true,aspectRatio:VIDEO_W/VIDEO_H,start:async()=>{}}),getTracker:()=>tracker,ensureTracker:async()=>tracker,getSettings:()=>({...DEFAULT_SETTINGS}),getPreview3D:()=>null,ensurePreview3D:()=>null,getSkeletonOverlay:()=>null,notify(){},stopV1Capture(){},setExportEnabled(){}};
const ctrl=new V2Controller(host as any,{overlayFactory:()=>overlay as any});
(async()=>{for(let i=0;i<6;i++)await Promise.resolve();
console.log('captureActive',ctrl.isCaptureActive);
const left=hand('Left',{x:100,y:500},false);
for(let i=0;i<4;i++){
  const tip={x:420+i*4,y:250+i*1.5};
  tracker.frame={hands:[left,hand('Right',tip,true)],stale:false,heldMs:0,error:false,timestamp:1000+i*16.67};
  ctrl.tick(1000+i*16.67);
  const pts=ctrl.spatialDrawing.strokes.current?.points??[];
  const expected=unproject(overlay.brushTip,20);
  console.log('i',i,'depth',(ctrl.spatialDrawing as any).depthMm,'brushTip',overlay.brushTip,'cursor',overlay.cursorPoint?.toArray().map(v=>v.toFixed(3)),'lastPt',pts[pts.length-1]?.toArray().map(v=>v.toFixed(3)),'expected',expected.toArray().map(v=>v.toFixed(3)),'err',pts.length?pts[pts.length-1].distanceTo(expected).toFixed(6):'none');
}
})();
