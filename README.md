# awesome-air-draw-3d

# AirDraw 3D

基于手势识别的浏览器端空中绘图与三维实体生成工具。用户通过摄像头用食指在空中绘制二维轮廓，经过滤波、平滑、闭合与几何验证后，独立设置 X/Y 尺寸与 Z 厚度，最终导出可用于 FDM 3D 打印机的 Binary STL 文件。

全部识别、几何建模与导出计算均在本地浏览器完成；无后端、无登录、无付费 API，摄像头画面不上传。

---

## 1. 环境要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11 |
| 浏览器 | Chrome 或 Edge（支持 WebRTC、WebGL、WASM） |
| 安全上下文 | 必须通过 `http://127.0.0.1:5173`（localhost）或 HTTPS 访问；**不能直接双击 `index.html`** |
| Node.js | ≥ 20.19（已在 Node 22.23.4 验证） |
| npm | ≥ 10 |

摄像头为可选：无摄像头时可使用鼠标绘图或 Demo Mode 完成建模与 STL 导出。

---

## 2. 安装与运行

在仓库根目录执行：

```bash
npm install
npm run dev
```

打开浏览器访问终端输出的地址（默认 `http://127.0.0.1:5173`）。

其他命令：

```bash
npm run build      # TypeScript 类型检查 + Vite 生产构建
npm run preview    # 预览 dist/ 生产构建
npm test           # 运行几何 / 手势 / 笔画 / 建模 / STL 单元测试
```

停止开发服务器：在运行 dev 的终端按 `Ctrl + C`。

### 2.1 模型与 WASM 资源（已本地化）

以下资源已包含在仓库中，运行时不依赖远程 CDN：

- `public/models/hand_landmarker.task`（7.5 MB，MediaPipe HandLandmarker float16）
  来源：`https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task`
- `public/wasm/vision_wasm_internal.js`、`vision_wasm_internal.wasm`
- `public/wasm/vision_wasm_module_internal.js`、`vision_wasm_module_internal.wasm`
  （来自 `@mediapipe/tasks-vision@1.5.0` 的 `wasm/` 目录）

若需重新获取，执行：

```bash
curl -L -o public/models/hand_landmarker.task "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task"
cp node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_internal.* public/wasm/
cp node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_module_internal.* public/wasm/
```

### 2.2 允许摄像头权限

1. 进入 `http://127.0.0.1:5173`，点击右侧 **开启摄像头**。
2. 浏览器弹出权限请求时选择 **允许**。
3. 若误点拒绝：点击地址栏左侧相机图标，将本站点改为“允许”，再点 **开启摄像头**。
4. 若摄像头被其他程序占用，请先关闭 Zoom / OBS / 其他标签页。

---

## 3. 使用流程（两步主线）

界面只保留两个主步骤：**① 画平面图形 → ② 拉伸成立体**。所有识别、平滑、闭合等参数收纳在右侧「高级设置」折叠区，不影响主线操作。

### 步骤 1 / 2 — 画平面图形
- 点击 **开启摄像头**（权限设置见 2.2），画面显示 21 个手部关键点骨架；拇指尖（#4）为橙色，食指尖（#8）为蓝色。
- **捏合开关**：拇指尖（Landmark 4）与食指尖（Landmark 8）靠近时开始画线，分开时结束。距离按掌宽（Landmark 5 与 17 间距）归一化，不受摄像头远近影响；双阈值滞回（开始 `0.28`、释放 `0.42`）。
- 短时漏检会保持笔画（默认 350 ms 宽限），避免识别抖动导致断笔；重新捕获后若位置跳变过大才会结束当前笔画，绝不跨断点连线。
- 指尖坐标经 One Euro Filter 平滑，再经重复点与跳变点过滤。
- **鼠标备用绘图**：直接在画布上按住左键拖动；支持暂停、结束笔画、撤销、重做、清空。
- **演示图形（无需摄像头）**：圆形有机轮廓、叶形轮廓、不规则多边形、重置演示。
- 画完直接点 **画好了 → 拉伸成立体**。程序自动完成：结束笔画 → 异常点过滤 → RDP 简化 → Catmull-Rom + Taubin 平滑 → 轮廓闭合 → 几何验证 → X/Y 缩放 → 挤出 3D。
  - 若首尾缺口过大，不会擅自连接，而是提示并等待你点击 **连接首尾并拉伸**。
  - 若轮廓自交或几何无效，会阻止建模并给出具体原因。

### 步骤 2 / 2 — 拉伸成立体
- 三个直观尺寸（单位 mm）：**平面宽度 X**、**平面高度 Y**、**立体厚度 Z**（默认 80 × 60 × 5，Z 范围 0.5–100）。X/Y 可非等比独立缩放，也可勾选锁定长宽比。
- 3D 预览：OrbitControls 左键旋转 / 滚轮缩放 / 右键平移；可点 **← 返回修改平面图形**，已有数据保留。
- 点击 **导出 STL** 下载 `AirDraw3D_YYYYMMDD_HHMMSS.stl`。导出前执行 Mesh 验证（有限坐标、退化三角形、边配对 Watertight、目标尺寸一致性）和 Binary STL 回读验证；仅导出模型本身，不含坐标轴、网格、辅助标记或 UI。
  - **STL 不保存单位；在 Bambu Studio / PrusaSlicer / Cura 中请按 mm 导入。**

### 高级设置（按需展开）
- 步骤 1 折叠区：识别稳定性（检测置信度 / 漏检保持 / 捏合稳定帧数 / 距离平滑）、捏合阈值、One Euro 滤波、分辨率、GPU/CPU 后端、镜像、骨架、分屏显示。
- 步骤 2 折叠区：轮廓修复、平滑模式与强度、RDP 容差、投影方式、线框 / 网格 / 坐标轴、详细验证报告，以及 **编辑二维轮廓细节**（进入完整的二维轮廓编辑视图，可切换笔画、手动闭合、查看原始轮廓叠加与缩放系数）。

---

## 4. 技术架构

```
src/
├── main.ts                     # 应用编排与状态同步
├── camera/                     # CameraManager, HandTracker, GestureDetector,
│                               # CoordinateMapper, SkeletonRenderer
├── drawing/                    # DrawingManager, StrokeManager, CanvasRenderer, DrawingState
├── geometry/                   # OneEuroFilter, PointFilter, PointSimplifier,
│                               # CurveSmoother, ContourProcessor, PolygonValidator, GeometryScaler
├── modeling/                   # ShapeBuilder, ExtrusionBuilder, Preview3D, ModelValidator
├── export/                     # STLExporterManager
├── ui/                         # Toolbar, PropertiesPanel, StatusBar, Workspace,
│                               # GeometryView, Notifications
├── styles/main.css
└── utils/                      # Constants, MathUtils
tests/                          # 34 项 Node 原生单元测试
```

主要依赖（版本已锁定于 `package-lock.json`）：
`three@0.188.0`、`@mediapipe/tasks-vision@1.5.0`、`vite@7.3.8`、`typescript@5.9.3`、`tsx@4.23.18`。

---

## 5. 测试结果（2026-12-30，Windows 11 / Chrome / FHD Camera）

| 功能 | 测试结果 | 说明 |
|---|---|---|
| Camera Input | **PASS** | 真实摄像头开启，约 27–32 FPS，Stop 释放 Tracks |
| Hand Tracking | **PARTIAL / NOT TESTED** | 模型与 WASM 本地加载成功、视频帧推理循环稳定运行；自动化测试时镜头前无手，未实测 21 点手骨架跟随 |
| Pinch Detection | **PASS（单元测试） / NOT TESTED（实手）** | 掌宽归一化 + 双阈值滞回 + 丢手复位经合成关键点测试通过；未做实手捏合测试 |
| Air Drawing | **PASS（鼠标备用） / NOT TESTED（空中捏合）** | 鼠标拖动、Undo/Redo、笔画分离实测通过 |
| Curve Smoothing | **PASS** | Catmull-Rom + Taubin 降噪、强度差异、端点保持测试通过 |
| Contour Closure | **PASS** | 大间距不自动闭合，需用户确认；闭合后多边形验证通过 |
| X/Y Scaling | **PASS** | 非等比缩放精确命中目标尺寸，无累积误差 |
| 3D Extrusion | **PASS** | Watertight、无退化三角形、Z 从 0 开始，实时更新 |
| STL Export | **PASS** | 通过两步主线实际导出 `AirDraw3D_20261230_132633.stl`，独立解析验证：2652 三角形，100.000 × 40.000 × 8.000 mm，0 退化法线，0 未匹配边 |
| Slicer Import | **NOT TESTED** | 本机未安装 Bambu Studio / 切片软件，未做切片验证 |

构建与测试：`npm run build` 成功（tsc --noEmit + vite build）；`npm test` 34/34 通过。两步主线、未闭合轮廓确认拉伸、X/Y/Z 实时更新与 STL 导出已通过 Chrome CDP 端到端验证。

---

## 6. 已知限制与未完成功能

1. 第一版仅支持**单个闭合外轮廓**，不支持内孔（holes）或多轮廓布尔运算。
2. 自交轮廓会检测并阻止导出，但**未实现自动修复**（暂不引入 polygon-clipping 类库）。
3. 不提供节点级拖拽编辑（仅笔画级 Undo/Redo、简化、平滑、闭合与整体缩放）。
4. 未在切片软件中实际导入与切片；STL 几何尺寸、封闭性与法线已通过独立二进制解析验证。
5. 实手 Pinch 与 21 点跟随需要有手出现在摄像头前进行人工实测；默认阈值 0.28 / 0.42 可能需要按实际摄像头与光照微调。
