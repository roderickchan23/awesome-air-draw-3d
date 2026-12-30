# AirDraw 3D V2.0 — 双手空间绘画与多轮廓建模

基于手势识别的浏览器端空间绘画与三维实体生成工具。V2.0 在 V1 的二维空中绘图与拉伸能力之上，升级为**双手协同**：左手控制三维坐标系方位，右手在空间中绘制具有近似深度的三维轨迹；同时支持**多轮廓、内部镂空、多独立实体、嵌套岛**与**定向草图平面**。所有识别、几何建模与导出均在本地浏览器完成，无后端、无登录、无付费 API，摄像头画面不上传。

---

## 1. 环境要求与启动

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11 |
| 浏览器 | Chrome 或 Edge（WebRTC、WebGL、WASM） |
| 安全上下文 | `http://127.0.0.1:5173` 或 HTTPS；**不能直接双击 `index.html`** |
| Node.js | ≥ 20.19（已在 Node 22.23.4 验证） |

```bash
npm install
npm run dev
# 打开 http://127.0.0.1:5173
npm run build   # tsc --noEmit + vite build
npm test        # node:test + tsx 单元测试
```

本地资源已包含，无 CDN 依赖：`public/models/hand_landmarker.task`（7.5 MB）、`public/wasm/vision_wasm_internal.*`、`public/wasm/vision_wasm_module_internal.*`。摄像头为可选：无摄像头时可用鼠标绘图与演示图形完成全部建模与 STL 导出。

---

## 2. 界面与操作（三个工作模式）

> **V2.1 交互简化（Vision Pro 风格）**
> - **空间模式自动开始双手识别**：切入「空间绘画」即自动开启摄像头与识别，无需再手动点开始。
> - **左手引导徽章**：实时提示「捏合左手旋转坐标系 / 旋转中…松开锁定 / 未检测到左手」，消除"识别了却没反应"的困惑。
> - **按钮精简**：空间模式左侧 10 → 5 个按钮（识别开关 / 撤销 / 重做 / 删除选中 / 清空全部）；右侧高级参数全部折叠进「高级设置」，只保留深度标定、管径与平滑强度。
> - **重叠线条自动修复**：自交或互相重叠的笔画通过布尔并集（偶奇规则）自动合并 / 拆分，不再阻止导出；修复后的多实体同样通过 Watertight 验证。
> - **草图头部收敛**：「多轮廓 / 孔洞」「定向草图」收进「更多 ▾」菜单；顶部状态条精简为 左手 / 右手 / 摄像头 / 导出。
> - 修复：摄像头关闭时占位层拦截鼠标绘制（`pointer-events: none`）；空间模式自动创建识别模型（此前切到空间模式不会加载 HandTracker，导致左手无反应）。

顶部导航：**平面草图（Sketch） | 空间绘画（Spatial） | 三维模型（Model）**，并显示「左手 / 右手」实时状态与「导出 STL」。

### 2.1 平面草图（Sketch）

保留 V1 的两步主线：**① 画平面图形 → ② 拉伸成立体**，并新增多轮廓能力。

- **单轮廓快速拉伸**：点「▶ 开始识别」后用拇指与食指捏合绘制，或直接用鼠标拖动；画完点「画好了 → 拉伸成立体」，在右侧调整 X / Y / Z，再导出 STL。
- **多轮廓 / 孔洞**：点顶部「多轮廓 / 孔洞」打开轮廓管理器。
  1. 画多个闭合图形后点「从画布导入轮廓」，或加载演示（圆环 / 三孔板 / 双独立实体 / 嵌套岛）。
  2. 程序按 **Point-in-Polygon 偶奇规则**建立包含树，自动标注 `外轮廓 Outer`、`内部孔洞 Hole`、`独立实体 Island`；也可手动修改角色或点「自动识别层级」。
  3. 点「生成多孔洞实体」进入三维模型。孔洞为真实贯穿空腔，不是表面贴图。
  4. 轮廓管理器支持选择、隐藏、删除、角色覆盖与错误提示；不同角色以颜色和文字标签双重区分。
- **定向草图（Oriented Sketch Mode）**：点「定向草图（左手定向）」开启双手识别。
  - 左手捏合旋转虚拟草图平面，松开锁定；右手在该平面上绘制外轮廓与内部孔洞。
  - 同一轮廓组的所有点都通过同一平面矩阵投影，严格共面；点「完成当前轮廓」「生成定向实体」后，沿草图平面法线拉伸。

### 2.2 空间绘画（Spatial）

左手法则：**LEFT HAND = SPATIAL CONTROLLER**，右手法则：**RIGHT HAND = DRAWING HAND**。

1. 先摆好双手，点左侧「▶ 开始双手识别」（自动开启摄像头，使用单个 `HandLandmarker`，`numHands = 2`）。
2. **左手**：拇指与食指捏合进入 Orientation Control，手掌旋转带动 XYZ 坐标系旋转（Yaw / Pitch / Roll）；松开即锁定当前方位；左手离开画面时冻结方位，不自动归位。点「坐标系归中」可恢复初始方向。
3. **右手**：捏合开始记录 Landmark 8 的三维轨迹，松开结束一条笔画；再次捏合开始新笔画。左右手状态完全独立，笔迹不会互连。
4. **深度校准（单目近似估算，非真实测距）**：
   - STEP 1：手掌放在参考距离（约 120 mm），点「记录参考」；
   - STEP 3：手靠近摄像头使手掌投影明显变大，点「记录近距」；
   - 系统以 Landmark 5–17 的手掌投影宽度配合 `PalmOrientation.facingFactor` 修正旋转造成的投影收缩，建立 `Z ≈ Z_ref × (W_ref / W_current)^s` 相对深度映射，并进行滤波、最大帧间跳变限制与边界钳制。
   - 可调整工作空间宽 / 高 / 深、近远边界、深度灵敏度、管状直径（默认 2.0 mm）、平滑强度与「重置标定」。
5. 笔画结束后自动生成 **Watertight 空间管状实体**（有真实端盖，不是 `THREE.Line`）。输出类型为 **空间曲线实体 Spatial Curve Model**，区别于二维拉伸的 **Extruded Solid Model**。
6. 鼠标备用：在 3D 视口按住左键拖动可绘制 Z=0 平面空间曲线；橡皮擦、撤销、重做、删除选中笔迹、清空全部均可用。绘制中仅更新轻量预览线，笔画结束后才生成正式管状几何。

### 2.3 三维模型（Model）

- 统一管理四类模型：平面拉伸实体、带孔洞拉伸实体、多独立实体、空间曲线实体、定向草图实体。
- 每个模型保留原始可编辑数据（轮廓 / 空间点 / 草图平面 / 参数），不是仅保存最终 Mesh。
- 支持选择、隐藏、删除、重命名、撤销 / 重做、参数调整（厚度 / 管径 / 平滑强度）。
- **打印检查**：对所有可见模型做有限坐标、退化三角形、Watertight 有向边配对检查，并执行独立 Binary STL 解析（边界边、非流形边、退化法线、包围盒）。
- **导出统一 STL**：仅导出真实模型 Mesh；坐标轴、地面网格、工作空间框、手部骨架、指尖光标与预览线均不进入 STL。STL 不保存单位，切片软件请按 mm 导入。

---

## 3. 坐标变换与算法说明

### 3.1 双手身份与镜像

- `HandLandmarker` 输入**未镜像**的原始摄像头帧；`handedness` 因此表示被摄者真实左右手。
- CSS 镜像显示与 Canvas 绘图坐标由 `CoordinateMapper` 单独处理；骨架叠加同样按显示镜像绘制并标注 `左手 L` / `右手 R`。
- `HandIdentityManager` 结合 handedness、置信度与掌心轨迹连续性分配角色；双手交叉时短时误判会被轨迹连续性抑制，连续多帧确认后才允许交换。
- 每只手拥有独立的 `HandStateManager`（Tracking State、Pinch State、One Euro Filter、Last Detection Timestamp）。

### 3.2 空间坐标链

`MediaPipe NormalizedLandmarks → Camera Coordinates (mm) → Calibrated Workspace Coordinates → User Coordinate Frame (Left Hand Quaternion) → Three.js World Coordinates`

- `PalmOrientation` 使用关键点 0 / 5 / 9 / 17 构造正交手掌基并转为 `THREE.Quaternion`；`SpatialController` 计算 `Relative = CurrentPalm × Inverse(InitialPalm)`，经 `QuaternionFilter`（Slerp + 死区 + 最大角速度 + 大跳变拒绝）驱动 `CoordinateFrame`。
- 右手空间点存入世界坐标，坐标系旋转只影响**后续**新点，历史轨迹不会跳动。
- `WorldLandmarks` 仅用于手部局部结构与手掌姿态，不作为绝对世界坐标使用。

### 3.3 多轮廓层级与绕向

- `ContourHierarchy` 用点在多边形内 + 边界不相交构建包含树；深度 0 = Outer，1 = Hole，2 = Island，3 = Hole，依此类推（偶奇规则）。不按绘制顺序或单纯面积大小判断角色。
- `ContourValidator` 检查闭合、自交、零面积、重复点、零边、孔洞越界、孔洞重叠、轮廓相交与非法嵌套；非法轮廓直接阻止建模。
- `ContourClassifier.normalizeWinding` 依有符号面积统一外轮廓 CCW、孔洞 CW，并用 `THREE.ShapeUtils.isClockWise` 校验；每个填充轮廓（Outer / Island）建立一个 `THREE.Shape`，其直接 Hole 子轮廓加入 `shape.holes`，生成多个 `ExtrudeGeometry` 后合并。

### 3.4 空间管状实体与验证

- `SpatialTubeBuilder` 使用 `THREE.CatmullRomCurve3` + Frenet Frames 构建索引化管网格；开放曲线添加正确绕向的端盖，闭合曲线首尾环连接；生成后立即做 Watertight 校验，失败则禁止进入模型与导出。
- `STLExporterManager.exportGroupBinaryStl` 逐模型校验并序列化，合并为单一 Binary STL，再由 `parseBinaryStl` 独立解析检查边界边与非流形边。

---

## 4. 测试报告（2026-12-30，Windows 11 / Chrome / 集成显卡）

| 测试项目 | 状态 | 证据 |
|---|---|---|
| 原有 34 项测试 | **PASS** | 完整保留，无删除 |
| `npm run build` | **PASS** | `tsc --noEmit` + `vite build`，67 modules |
| `npm test` | **PASS** | **72 / 72**（17 suites），含新增 38 项 |
| 多孔洞生成（圆环 / 三孔板） | **PASS** | 单元测试射线验证真实贯穿空腔；浏览器演示角色识别正确 |
| 多独立实体 | **PASS** | 2 个分离封闭实体，STL 拓扑 Watertight |
| Nested Islands / 多层嵌套 | **PASS** | 4 层嵌套、孔内岛状实体均正确 |
| 无效轮廓（越界孔 / 孔重叠 / 外轮廓相交 / 自交） | **PASS** | 全部正确报错并阻止建模 |
| 空间曲线生成与端盖 | **PASS** | 开放 / 闭合管均 Watertight，直径 2.5 mm 精确 |
| 左手方向控制 / 相对旋转 / 冻结 / 跳变拒绝 | **AUTOMATED TEST: PASS** | 合成关键点单元测试；`MANUAL WEBCAM TEST: NOT TESTED` |
| 双手识别 / 身份匹配 / 顺序变化 / 单手丢失 | **AUTOMATED TEST: PASS** | 合成关键点单元测试；`MANUAL WEBCAM TEST: NOT TESTED` |
| 右手三维绘图 / 深度标定 / 三维滤波 | **AUTOMATED TEST: PASS** | 合成关键点单元测试；`MANUAL WEBCAM TEST: NOT TESTED` |
| 实手双手交叉、实手 Pinch 阈值微调 | **NOT TESTED** | 需要真人在摄像头前实测 |
| STL 导出 / Watertight | **PASS** | Chrome Headless CDP 端到端导出 3 份 STL，独立解析均 0 边界边 / 0 非流形边 / 0 退化法线 |
| 切片软件导入 | **NOT TESTED** | 本机未安装 Bambu Studio / PrusaSlicer / Cura |

CDP 端到端实测（fake camera，0 JS 异常 / 0 console error）：V1 演示→拉伸→导出（2652 三角形，80×60×5 mm）；4 类多轮廓演示；打印检查 PASS；空间鼠标备用绘图；统一模型列表 2 个模型；统一 STL 导出（5372 三角形，Watertight）；定向草图控件与 V1 主线返回。

---

## 5. 已知限制

1. 第一版空间输出为**具有实体直径的三维管状曲线**，不做任意三维线框到填充实体的曲面重建，也不实现布尔并 / 减 / 交。
2. 普通摄像头无深度传感器，Z 为手掌投影尺度的**相对估算**，依赖用户标定，不能作为精确绝对距离；建议以鼠标备用绘图或定向草图获得高精度尺寸。
3. 双手交叉、快速遮挡和极端光照下的身份稳定性需要实手人工验证；默认捏合阈值 0.28 / 0.42 可能需按摄像头与光照微调。
4. 不提供节点级拖拽编辑；提供轮廓 / 笔画级选择、显隐、删除、角色覆盖与参数重建。
5. 未在切片软件中实际导入与切片。

---

## 6. Git 状态（交付时）

- Branch：`main`；Remote：`origin https://github.com/roderickchan23/awesome-air-draw-3d.git`
- 基线提交：`0c6c20f v1`；**未执行 commit 或 push**。
- 工作区包含 V1 的 9 个未提交修改、6 个 V2 扩展修改的现有文件（`src/camera/{HandTracker,SkeletonRenderer}.ts`、`src/export/STLExporterManager.ts`、`src/modeling/{ExtrusionBuilder,Preview3D}.ts`、`tests/assertHelpers.ts`），以及 V2 新增模块：`src/camera/{BimanualTypes,HandIdentityManager,HandStateManager,BimanualGestureManager}.ts`、`src/spatial/*`、`src/geometry/{ContourSet,ContourHierarchy,ContourClassifier,ContourValidator,ContourManager}.ts`、`src/modeling/{SpatialTubeBuilder,OrientedSketchBuilder,ModelDocument,ModelManager}.ts`、`src/export/STLValidation.ts`、`src/ui/{HandStatusPanel,ContourManagerPanel,SpatialSettingsPanel,SpatialWorkspace,ModelManagerPanel}.ts`、`src/v2/V2Controller.ts`，以及 `tests/{MultiContour,BimanualRecognition,SpatialController,SpatialDrawing,ModelAndOrientedSketch}.test.ts`。
