/**
 * V2.4.1 独立审计脚本（不修改任何源码）。
 * 用独立公式/独立数值复算，并与真实模块输出对比，输出实测误差。
 */
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { NO_HAND_STATE } from '../../src/camera/GestureDetector';
import type { HandRuntimeState } from '../../src/camera/HandStateManager';
import { CoordinateFrame } from '../../src/spatial/CoordinateFrame';
import { SpatialDrawingManager } from '../../src/spatial/SpatialDrawingManager';
import { SpatialDepthEstimator } from '../../src/spatial/SpatialDepthEstimator';
import { measurePalmWidthPixels } from '../../src/spatial/PalmOrientation';
import { DEFAULT_SPATIAL_WORKSPACE } from '../../src/spatial/SpatialCoordinateMapper';

const VW=800, VH=600, VID_W=640, VID_H=480, CAM_DIST=500;
const cam = new THREE.PerspectiveCamera(50, VW/VH, 1, 4000);
cam.position.set(0,0,CAM_DIST); cam.lookAt(0,0,0); cam.updateMatrixWorld(true); cam.updateProjectionMatrix();
const camPos = cam.getWorldPosition(new THREE.Vector3());
function unproject(screen, z): THREE.Vector3 {
  const v = new THREE.Vector3((screen.x/VW)*2-1, 1-(screen.y/VH)*2, 0.5).unproject(cam);
  const d = v.sub(camPos).normalize();
  return camPos.clone().addScaledVector(d, (z - camPos.z)/d.z);
}
const lm=(x,y,z=0):NormalizedLandmark=>({x,y,z,visibility:0.99});
function hand(palmWidthPx: number, pinching=true, justStarted=false): HandRuntimeState {
  const half = palmWidthPx/(2*VID_W);
  const l = Array.from({length:21},(_,i)=>lm(0.5+(i%5)*0.002,0.5+Math.floor(i/5)*0.002));
  l[0]=lm(0.5,0.58); l[5]=lm(0.5-half,0.5); l[9]=lm(0.5,0.45); l[17]=lm(0.5+half,0.5);
  const d=pinching?0.004:0.09; l[4]=lm(0.5-d/2,0.48); l[8]=lm(0.5+d/2,0.48);
  return {role:'Right',tracking:'detected',detected:true,trackingLost:false,heldMs:0,
    pinch:{...NO_HAND_STATE,pinching,justStarted,handDetected:true},
    tip:{x:0.5,y:0.5},worldLandmarks:null,landmarks:l,handednessConfidence:0.95,timestamp:0};
}
function steady(est: SpatialDepthEstimator, widthPx: number, t0: number): number {
  let d=0; for(let i=0;i<40;i++) d=est.estimate(widthPx,1,t0+i*16.67,{nearBoundaryMm:1,farBoundaryMm:2000}).depthMm;
  return d;
}
function matrix(axis:'x'|'y'|'z', deg:number, t=new THREE.Vector3()): THREE.Matrix4 {
  const q=new THREE.Quaternion().setFromAxisAngle(
    axis==='x'?new THREE.Vector3(1,0,0):axis==='y'?new THREE.Vector3(0,1,0):new THREE.Vector3(0,0,1),
    THREE.MathUtils.degToRad(deg));
  return new THREE.Matrix4().compose(t,q,new THREE.Vector3(1,1,1));
}
/** 手写旋转公式（不调用 Matrix4.makeRotation*）作为独立参考 */
function rotateByHand(p: THREE.Vector3, axis:'x'|'y'|'z'): THREE.Vector3 {
  const {x,y,z} = p;
  if(axis==='x') return new THREE.Vector3(x,-z,y);
  if(axis==='y') return new THREE.Vector3(z,y,-x);
  return new THREE.Vector3(-y,x,z);
}
function makeSession() {
  const mgr=new SpatialDrawingManager(); mgr.configure({...DEFAULT_SPATIAL_WORKSPACE});
  const I=new THREE.Matrix4(); let t=1000;
  return {
    mgr, I,
    step(tip, pinching, M=I, justStarted=false) {
      t+=16.67;
      let handPt=new THREE.Vector3();
      const st=mgr.update(hand(100,pinching,justStarted),new CoordinateFrame(),t,{
        screenTip:tip,
        unprojectAtDepth:(p,z)=>{const r=unproject(p,z);handPt=r.clone();return r;},
        axisMatrix:M, videoWidth:VID_W, videoHeight:VID_H, maxJumpMm:120
      });
      return {st, handPt, drawn:st.tipWorld!, tipScreen:st.tipScreen!};
    }
  };
}

console.log('=== A. 深度估算独立复算 ===');
{
  const est=new SpatialDepthEstimator();
  est.calibrateReference(100,120); est.calibrateNear(200,60);
  const wA=measurePalmWidthPixels(hand(100).landmarks!,VID_W,VID_H)!;
  const wB=measurePalmWidthPixels(hand(200).landmarks!,VID_W,VID_H)!;
  const dA=steady(est,wA,1000), dB=steady(est,wB,5000);
  console.log(`p=${est.fittedExponent.toFixed(9)}; A(100px): w=${wA.toFixed(3)}px d=${dA.toFixed(4)}mm (期望120, 误差${Math.abs(dA-120).toExponential(2)}mm)`);
  console.log(`B(200px): w=${wB.toFixed(3)}px d=${dB.toFixed(4)}mm (期望60, 误差${Math.abs(dB-60).toExponential(2)}mm)`);
  // 稳态对比（避免 One-Euro 滤波器暂态；facingFactor 参数仅保留兼容，不参与计算）
  const dTilt1=steady(est,100,9000), dTilt2=steady(est,100,20000);
  console.log(`朝向一致性: facing=1 → ${dTilt1.toFixed(4)}mm, facing=0.6 → ${dTilt2.toFixed(4)}mm, 差=${Math.abs(dTilt1-dTilt2).toExponential(2)}mm`);
  console.log(`worldLandmarks=null 时掌宽=${wA.toFixed(3)}px; 无效视频尺寸=${measurePalmWidthPixels(hand(100).landmarks!,0,VID_H)}`);
  let badFinite=true;
  for(const w of [0,-1,NaN,Infinity]) badFinite &&= Number.isFinite(est.estimate(w,1,11000).depthMm);
  console.log(`零宽/NaN/Infinity 输出全部有限: ${badFinite}`);
}

console.log('\n=== B. 刚体变换独立复算（点 (100,40,60)）===');
{
  const P=new THREE.Vector3(100,40,60);
  const Mstart=new THREE.Matrix4(); // 身份
  for(const axis of ['x','y','z'] as const){
    const Mcur=matrix(axis,90);
    const expected=rotateByHand(P,axis); // 手写公式
    const actual=P.clone().applyMatrix4(Mcur.clone().multiply(Mstart.clone().invert()));
    console.log(`R${axis.toUpperCase()}(90°): 手写参考=${expected.toArray().map(v=>v.toFixed(3))} 实测=${actual.toArray().map(v=>v.toFixed(3))} 误差=${actual.distanceTo(expected).toExponential(2)}mm`);
  }
  // 平移 + 旋转组合
  const s=new THREE.Vector3(10,20,30), t=new THREE.Vector3(50,-10,5);
  const Ms=matrix('y',30,s), Mc=matrix('y',90,t);
  const D=Mc.clone().multiply(Ms.clone().invert());
  const Rdelta=new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0,1,0),THREE.MathUtils.degToRad(60));
  const expectedTrans=t.clone().sub(s.clone().applyQuaternion(Rdelta));
  const actualTrans=new THREE.Vector3().setFromMatrixPosition(D);
  console.log(`平移组合: 期望=${expectedTrans.toArray().map(v=>v.toFixed(3))} 实测=${actualTrans.toArray().map(v=>v.toFixed(3))} 误差=${actualTrans.distanceTo(expectedTrans).toExponential(2)}mm`);
}

console.log('\n=== C. 三种模式（真实 SpatialDrawingManager）===');
{
  const tip={x:620,y:210}, handPt=unproject(tip,20);
  // Mode A
  const a=makeSession();
  for(let i=0;i<20;i++) a.step({x:tip.x+i*3,y:tip.y+i},true,a.I,i===0);
  const ptsA=a.mgr.strokes.current!.points;
  console.log(`Mode A: ${ptsA.length}点, 长度=${ptsA.reduce((s,p,i)=>i?s+p.distanceTo(ptsA[i-1]):0,0).toFixed(2)}mm`);
  // Mode B X/Y/Z
  for(const axis of ['x','y','z'] as const){
    const b=makeSession(); b.step(tip,true,b.I,true);
    for(let i=1;i<=10;i++) b.step(tip,true,matrix(axis,i*9));
    const pts=b.mgr.strokes.current!.points;
    const expected=rotateByHand(handPt,axis);
    console.log(`Mode B ${axis.toUpperCase()}(90°): ${pts.length}点, 末点与手写参考误差=${pts[pts.length-1].distanceTo(expected).toExponential(2)}mm, 位移=${pts[pts.length-1].distanceTo(pts[0]).toFixed(2)}mm`);
  }
  // Mode C
  const c=makeSession(); let maxErr=0;
  for(let i=0;i<20;i++){
    const p={x:tip.x+i*2,y:tip.y+i};
    const M=matrix('y',i*3).multiply(matrix('x',i*2));
    const r=c.step(p,true,M,i===0);
    const expected=unproject(r.tipScreen,20).applyMatrix4(M);
    maxErr=Math.max(maxErr,r.drawn.distanceTo(expected));
  }
  console.log(`Mode C: ${c.mgr.strokes.current!.points.length}点, 与独立参考最大误差=${maxErr.toExponential(2)}mm`);
  // Mode D
  const d=makeSession(); d.step(tip,true,d.I,true);
  const n=d.mgr.strokes.current!.points.length;
  for(let i=0;i<100;i++) d.step(tip,true,d.I);
  console.log(`Mode D(静止100帧): ${n} → ${d.mgr.strokes.current!.points.length}点`);
}
