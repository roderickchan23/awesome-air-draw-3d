import * as THREE from 'three';
import { SpatialDrawingManager } from '../../src/spatial/SpatialDrawingManager';
import { CoordinateFrame } from '../../src/spatial/CoordinateFrame';
import { DEFAULT_SPATIAL_WORKSPACE } from '../../src/spatial/SpatialCoordinateMapper';
import { NO_HAND_STATE } from '../../src/camera/GestureDetector';
import type { HandRuntimeState } from '../../src/camera/HandStateManager';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';

const VW=800, VH=600, VWVID=640, VHVID=480, CAM_DIST=500;
const camera = new THREE.PerspectiveCamera(50, VW/VH, 1, 4000);
camera.position.set(0,0,CAM_DIST); camera.lookAt(0,0,0); camera.updateMatrixWorld(true); camera.updateProjectionMatrix();
const camPos = camera.getWorldPosition(new THREE.Vector3());
function unproject(screen, z) { const ndc=new THREE.Vector2((screen.x/VW)*2-1,1-(screen.y/VH)*2); const rc=new THREE.Raycaster(); rc.setFromCamera(ndc,camera); const t=(z-rc.ray.origin.z)/rc.ray.direction.z; return rc.ray.origin.clone().addScaledVector(rc.ray.direction,t); }
function hand(): HandRuntimeState {
  const half = 100/(2*VWVID);
  const lm=(x,y,z=0):NormalizedLandmark=>({x,y,z,visibility:0.99});
  const l=Array.from({length:21},(_,i)=>lm(0.5+(i%5)*0.002,0.5+Math.floor(i/5)*0.002));
  l[0]=lm(0.5,0.58); l[4]=lm(0.498,0.48); l[5]=lm(0.5-half,0.5); l[8]=lm(0.502,0.48); l[9]=lm(0.5,0.45); l[17]=lm(0.5+half,0.5);
  return {role:'Right',tracking:'detected',detected:true,trackingLost:false,heldMs:0,pinch:{...NO_HAND_STATE,pinching:true,handDetected:true},tip:{x:0.5,y:0.5},worldLandmarks:null,landmarks:l,handednessConfidence:0.95,timestamp:0};
}
const mgr=new SpatialDrawingManager(); mgr.configure({...DEFAULT_SPATIAL_WORKSPACE});
const tip={x:620,y:210};
const I=new THREE.Matrix4();
let t=1000;
const step=(screenTip,M,justStarted=false)=>{
  t+=16.67;
  let handPt=new THREE.Vector3();
  const st=mgr.update(hand(),new CoordinateFrame(),t,{screenTip,unprojectAtDepth:(p,z)=>{const r=unproject(p,z); handPt=r.clone(); return r;},axisMatrix:M,videoWidth:VWVID,videoHeight:VHVID,maxJumpMm:120});
  return {st,handPt,drawn:st.tipWorld!};
};
const M0=step(tip,I,true);
console.log('frame0 depth=',M0.st.depthMm,'hand=',M0.handPt.toArray().map(v=>v.toFixed(3)),'drawn=',M0.drawn.toArray().map(v=>v.toFixed(3)));
for(let i=1;i<=3;i++){
  const q=new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1,0,0),THREE.MathUtils.degToRad(i*9));
  const M=new THREE.Matrix4().compose(new THREE.Vector3(),q,new THREE.Vector3(1,1,1));
  const r=step(tip,M);
  const expected=r.handPt.clone().applyMatrix4(M);
  console.log('frame',i,'depth=',r.st.depthMm,'hand=',r.handPt.toArray().map(v=>v.toFixed(3)),'drawn=',r.drawn.toArray().map(v=>v.toFixed(3)),'expected=',expected.toArray().map(v=>v.toFixed(3)),'err=',r.drawn.distanceTo(expected).toFixed(6),'Mstart=',mgr.activeStrokeStartMatrix?.elements.slice(12,15));
}
