# Changelog

本项目采用「V主版本.次版本」编号，每个版本对应一份根目录交付报告（`V*.md`）。

## V2.10 — 双手距离缩放（Two-Hand Open-Palm Distance Zoom，连续视口控制；移除捏合缩放触发）

**依据**：用户规格书——双手张开手掌、以双手掌心距离**连续**控制缩放（向外拉开=放大 / 向内压=缩小）；不再使用左手捏合作为缩放触发；缩放只改相机视角、绝不动已画笔迹。

- **核心模型**（`src/spatial/HandZoomController.ts` 全量重写）：掌心 = landmark `[0,5,9,13,17]` 均值；双手都张开（5 组指尖/指节到掌心距离比 ≥1.12 中至少 4 组伸直 + GestureDetector 未捏合）持续 ≥0.08s → 进入缩放模式并记录 `initialSeparation`（掌心距，掌宽单位）与 `entryZoomPercent`（当前缩放百分比）；期间 `target = entry × (distance/initial)^sensitivity`（默认灵敏度 1.0）连续控制；任一手捏合/握拳/离开/跟踪丢失持续 ≥0.18s → 退出；重新张开时重新校准基线（无跳变）。抓轴拖动中立即复位（轴优先）。
- **稳定性机制**（规格要求全落地）：激活确认（0.08s ≈ 连续 3 帧）、退出容差（0.18s ≈ 丢失 2–3 帧）、距离低通平滑（时间归一化 α=0.30@60fps，规格建议 0.15–0.25 区间附近）、死区（距离变化 <2% 不响应）、夹紧（缩放百分比限制在相机距离安全域 [45.5%, 285.7%]，与 overlay 夹紧一致）、基线重校准。
- **zoomFactor 语义**：本帧相机**距离乘子** = 当前实际百分比 ÷ 目标百分比（与 overlay.zoomByFactor 一致）；overlay 夹紧距离时该比值自纠正。
- **双手缩放激活期间抑制右手绘画**（规格要求）：`V2Controller.tick` 在缩放 ACTIVE（含退出容差窗口）时以「右手未捏合」进入自由/平面绘画管线 → 进行中笔画自然收笔、不新起笔；退出后绘画恢复。
- **移除捏合缩放**：V2.6–V2.9 的捏合-张开手势、慢速阈值、驻留确认、步长、冷却全部退役；`AxisGrabController` 的抓取锁存（捏合起始于轴上才抓轴）保留，服务于抓轴本身。设置面板改为：灵敏度 / 平滑系数 / 死区；`?debugHands=1` 的 ZOOM DIAGNOSTICS 同步更新。
- **会话记录 / 回放兼容**：schema 仍为 v2；`separationPalmWidths`/`bothHandsOpen`/`currentPose('ACTIVE')`/`currentPhase('ZOOMING')` 记录连续缩放；离散事件字段恒 0/null；摘要新增 `zoomActivations` / `zoomActiveFrames`；校准读数恒 NOT_EVALUATED（无速度阈值可标定）。回放传入回放侧缩放百分比，逐帧重现相机轨迹（camera-state 比对覆盖全连续过程）。
- **真实会话审计（Session 001 复算）**：新模型在该 48s 会话上激活 10 次，全部落在自然的双手张开时段（6–7s / 9.8–15.3s / 17.6–19.5s / 24.4–25.7s / 41.5–43.1s）；捏合、绘画、拖轴时段零缩放。注意：连续模型下任何「双手张开时的移动」都会缩放（与手机双指缩放同理）——该会话的张开期移动为无意动作，会带来相机漂移（100%→63.6% 宽幅往返），实机上有意使用时即为正常操作。
- **V2.10.1 实机调参（用户实机反馈「双手缩放太灵敏」+ 屏幕录制逐帧复算）**：旧默认（灵敏度 1.0、无单次限幅）在同一段录制上，「双手收拢到重叠」的日常动作把相机一路砸到 45.5% 下限（−54.5%）。三层修正：①灵敏度 1.0 → **0.6**；②新增**单次手势最大幅度 ±30%**（`perGestureMaxDelta`，到顶暂停响应，手停 ≥0.35s 自动重整基线可续档——路径依赖的一档语义）；③**缩放模式中双手近于 0.5 掌宽视为无效帧**（`minActiveSeparationPw`，收拢/重叠不是合法缩放姿态，走退出容差）。设置面板新增「单次手势最大缩放 (%)」。同段录制复算对比：收拢事故 −54.5% → **−14%**；有意拉开 +32% → +26%（封顶内）；微动 +3% 死区照常拦截。集成测试 27 验证限幅与续档语义。
- **测试**：**258/258**（57 suites；HandZoom 27 项 = 规格 8 场景 + 激活/退出/基线/死区/平滑/夹紧/灵敏度/限幅与续档/近距退出/帧率无关/交叉 + 真实 V2Controller 集成 8 项（缩放期间抑制绘画 / 轴优先 / 笔迹世界坐标逐点不变 / 边界盒不变量 / 限幅语义）；ZoomSession 17 项适配连续模型）；tsc 0 错；build PASS；记录器浏览器 E2E 17/17 PASS（录制→导出→页面内回放 MATCH）；v232 E2E 全绿（STL 导出不变）。**双手缩放手感复测：NOT TESTED**（调参后待用户再验证）。未 commit/push。

## V2.9 — 捏合缩放判定模型按真实桌面会话数据重做（全行程测速 + 准备捏合后张开即放大 + 抓取锁存）

**依据**：真实桌面摄像头会话 Session 001（`V2.8-Real-Desktop-Session-001-Analysis.md`）——V2.7 判定在该会话识别 0 次（用户标 4 次漏识别）；阈值本身合适（捏合簇中位 0.172 / 张开簇中位 1.587，间隔 0.79），问题在时间判定与轴优先。经确认后按 §7 候选规则实施。

- **收拢（缩小）改为全行程测速**：`T_close` = d 离开张开区（<0.80）→ 到达捏合（≤0.28）的时长；≥ `slowCloseSec`（默认 **0.45s**）且捏合位驻留 ≥0.2s → 一次 `ZOOM_OUT`（÷0.8 可还原）；< 0.45s → **快速准备捏合**（不缩小）。真实会话实测自然快捏 70–290ms、慢捏把 d 缓降到 0.77 仍未进带；旧版「带内 0.40↔0.80 穿越 ≥400ms」在真实手部动作中不可达（真实穿越永远 20–290ms）。
- **放大改为「准备捏合后的张开」**：不再要求「张开也慢」；到达张开位（≥0.80）并驻留 ≥0.2s → 一次 `ZOOM_IN`（×0.8）。慢速捏合（已缩小）之后的张开只复位、不放大（保留连续慢速捏合连续缩小）。驻留确认（200ms）继续拦截「扫过极端姿势不停留」的自然动作。
- **轴优先细化（抓取锁存）**：`AxisGrabController` 只在**捏合起始就在轴上**（捏合开始的那一帧命中某轴）时抓取；已在外侧捏合的手滑到轴上不再抢占（会话中 43.0s 轴外捏合 → 45.6s 滑到轴上被抓起，随后 49.0s 张开放大被吞）。`V2Controller` 传给缩放控制器的 `axisHover` 仅在抓取锁存成立时为 true；轴上捏合/收拢终点压在轴上 → 复位不缩放（保持）。
- **参数与设置**：`HandZoomConfig.pinchedExit/spreadExit/slowPhaseSec` 移除，新增 `slowCloseSec`（默认 0.45）；设置面板字段 `handZoomSlowCloseMs`（默认 450ms，标签「慢速捏合阈值 (ms，全行程)」）；`?debugHands=1` 的 ZOOM DIAGNOSTICS 同步为 `slowClose>=450ms`。
- **回放报告修复**：`ZoomSessionReplay.report()` 此前把汇总类差异（event-count / command-count）拼在逐帧明细（上限 8 条）之后又被 `slice(0,8)` 截掉 → 逐帧差异达到上限时事件/命令不匹配会被隐藏；现汇总差异始终保留（仅逐帧明细限 8 条）。新增回归测试 16。
- **真实会话复算（生产回放管线）**：1942 帧回放产生 **3 次 ZOOM_IN**（8.76s / 22.51s / 24.57s，对应 3 次「快速捏合→保持→张开」；相机 100%→195.3%，3×0.8）；静止/非捏合时段 0 事件；第 4 次（轴外捏合→滑到轴上→张开）在离线候选仿真（含抓取锁存）中于 49.18s 触发，集成测试 24b 验证同场景在新代码下放大一次。旧录制（V2.7 录制的 `axisDragActive` 标志）回放报 MISMATCH 属预期（算法版本变更）。
- **测试**：264 → **270/270**（HandZoom 34 → 39 项：全行程阈值边界 1000ms/800ms、真实会话模式、驻留未满足、慢速捏合终点不停留、抓取锁存、轴外捏合滑轴集成；ZoomSession 回放报告汇总差异保留）；tsc 0 错；build PASS；v232 E2E 全绿；记录器浏览器 E2E 17/17 PASS；版本徽标 `v2.9.0`。详见 `V2.9-Gesture-Zoom-Real-Data-Fix-Report.md`。未 commit/push。

## V2.8 — 桌面摄像头可靠性工具链：缩放会话记录 / 本地导出 / 生产管线回放 + CI 动作升级

**目标**：把手势缩放的「验证」从手机视频 / 合成数据升级为**可采集、可导出、可回放、可审计**的真实桌面摄像头证据链。V2.8 **不改动任何生产手势阈值**（V2.7 判定逻辑保持不变）。

- **实时诊断记录器**（`src/diagnostics/ZoomSessionRecorder.ts` + `src/diagnostics/ZoomSession.ts`）：`?debugHands=1&recordZoom=1` 时在空间画布创建面板（`src/ui/ZoomSessionPanel.ts`）；显式 **START** 才采集（默认关闭时零写入、零 UI）。逐**推理帧**记录：生产帧处理时间戳 + 推理帧时间戳 + 实际 dt、`videoAspect`、帧级 `stale/heldMs/error`、宽限期合并后的 `inferenceHands`（21 归一化 landmark / 置信度 / 手性）、解析后左右手状态（landmarks/confidence/detected/tracking/pinching/pinchNormalizedDistance/boundingBox/palmScale，丢失一律 null）、`rawPinchDistance`（`filteredPinchDistance` 如实为 null，V2.7 无 EMA）、pose/phase/phaseDurationMs/endpointDwellMs/lastCompletedPhaseMs、validFrame/rejectedReason、axisHover/axisDragActive、事件/命令计数、animationActive、cameraZoomFactor、cameraZoomPercent。上限 20000 帧 / 300 秒（80% 提示、到顶自动停止）。支持「标记：误触发 / 漏识别」。
- **本地导出**：`EXPORT JSON`（`zoom-session-YYYYMMDD-HHMMSS.json`，`schemaVersion: 1` + 元数据 + 事件 + 命令 + 标记 + 摘要 + 全部帧；配置快照随文件保存以复现生产管线）与 `EXPORT CSV`（一帧一行、32 列）。全程 Blob 本地下载，无任何网络请求；不保存图像/音频/设备 ID。`<video>` 元数据晚就绪时（`videoWidth=0`）在记录过程中只补空缺实测值。
- **生产管线回放**（`src/diagnostics/ZoomSessionReplay.ts`）：录制 JSON → 重建 `BimanualFrame` → 生产 `BimanualGestureManager`（身份 + GestureDetector 捏合，按录制配置快照重建）→ 生产 `HandZoomController`（原始时间戳 / 原始 dt / 原始画幅 / 录制轴标志）→ 命令日志（与 overlay 相同的夹紧）→ 逐帧比对录制的手部状态 / 原始间距 / pose / 相机百分比与事件、命令序列；差异归类并输出 MATCH / MISMATCH。支持 0.5x/1x/2x、暂停/恢复、单帧步进、当前帧号；**速度只改喂帧节奏，不改送入生产逻辑的时间**（结果一致有测试覆盖）。
- **分析摘要**：帧数 / 时长 / 实测推理 FPS / 有效左手帧 / 丢失帧 / 丢手边界次数 / 手势候选 / 已接受放大·缩小 / 拒绝原因分组 / 标记计数 / 掌宽与间距的 mean·median·stdDev·p10·p90·min·max；**校准只读读数**（稳态姿势簇、separation、verdict，每簇需 ≥30 样本，`applied: false`）——因无桌面摄像头数据，**V2.8 不应用任何校准、不改默认阈值**。
- **HandZoomController 仅加只读诊断**：`HandZoomUpdateResult.phase`（`IDLE/OPENING/CLOSING/DWELL`）、`debugSnapshot().phase`、`getConfig()`；判定行为未变。
- **几何不变量回归**（`tests/GeometryInvariants.test.ts`）：用**真实 THREE 对象**（Scene / PerspectiveCamera / Box3Helper / Quaternion）与真实 `CameraOverlayWorkspace` 方法验证：缩放只改 `camera.position.z`，边界盒尺寸 / gizmo 缩放 / 朝向 / 世界边长不变；轴旋转时 gizmo 与边界盒刚性同转；已存在笔画 Mesh 的世界矩阵不受缩放影响。
- **CI 维护**：`.github/workflows/pages.yml` 升级到 node24 运行时的 action 主版本——`actions/checkout@v7`(v7.0.1)、`actions/setup-node@v7`(v7.1.0)、`actions/configure-pages@v6`(v6.0.0)、`actions/upload-pages-artifact@v5`(v5.0.1, composite)、`actions/deploy-pages@v5`(v5.0.1)；项目构建 Node 从 `20` 改为 `'22'`（与 README 已验证的 22.23.4 一致；Actions 内部 node24 与项目 Node 版本无关）。
- **版本标签统一**：新增单一权威来源 `src/version.ts`（`APP_VERSION = '2.8.0'`），`main.ts` 启动时写入 `.brand-sub`；`index.html` 静态文本同步为 `v2.8.0`（修正此前 `v2.4.5` 的过期标签）。`package.json` 的 `version` 仅为 npm 包元数据，不参与 UI 发布版本。
- **测试**：245 → **263/263**（新增 `tests/ZoomSession.test.ts` 15 项 + `tests/GeometryInvariants.test.ts` 3 项：记录器状态/上限/元数据补全/JSON·CSV/解析校验、统计与校准只读读数、真实 `V2Controller.tick()` 记录→导出→回放 MATCH、左手丢失帧保留、回放速度/暂停/单帧一致、篡改检出、正常应用不被干扰）；tsc 0 错；build PASS；既有浏览器 E2E（v232）全绿；**V2.8 浏览器 E2E**（`output/v28-check/zoom_recorder_e2e.mjs`）17 项全 PASS（默认 URL 无面板、`recordZoom=1` 面板、START/STOP/标记、JSON/CSV 真实下载落盘、页面内加载回放 MATCH、0 console error）。
- **真实桌面会话审计（Session 001，`V2.8-Real-Desktop-Session-001-Analysis.md`）**：用户交付首份真实桌面摄像头会话（48.0s / 1942 帧 / 640×480 / 实测 40.4fps）。生产管线回放审计：`rawPinchDistance`/pose/事件/相机状态逐帧一致（0 差异），仅开头 27 帧（0.67s）平滑捏合距离因回放冷启动与实机历史状态不同而差异（已在报告说明）。识别结果 0 次（用户标 4 次漏识别）：根因是 V2.7「窄带内慢速 ≥400ms」在真实手部动作中不可达（实测带内穿越 20–290ms；慢动作停在 0.77 未进带），且轴交互抢占 24.5% 帧 / 拖轴 11.1s（左捏合中点与 +X 轴投影区重叠）。阈值校准读数：捏合簇 median 0.172/p90 0.214、张开簇 median 1.587/p10 1.005、separation 0.791 → **阈值合适、无需改**。报告给出候选规则离线模拟（全行程测速 + 准备捏合后张开即放大 + 轴仅捏合起始于轴上时抓取 → 本会话 4 次放大/0 静止误触）待用户确认，**未改生产判定**。
- **V2.8.1 标注修复**：`recordZoomFrame` 的 `rejectedReason` 在轴交互导致缩放让位时误标为 `hand-lost`（本会话 449 帧拖轴被误标）→ 现区分 `axis-drag` / `axis-hover-pinch`；新增真实 `tick` 抓轴回归测试（全套 263 → **264/264**）。
- **未完成的真实设备验证**：`REAL DESKTOP WEBCAM VALIDATION: NOT TESTED`（仅 1 个会话 / 单一条件，未达验收数据集要求，且当前判定在真实桌面识别率 0%；详见会话分析报告）；GitHub Pages 未重新部署（未 commit/push）。详见 `V2.8-Desktop-Webcam-Reliability-Report.md`、`V2.8-Real-Desktop-Session-001-Analysis.md` 与 `docs/ZOOM-SESSION-RECORDING-GUIDE.md`。

## V2.7 — 捏合缩放防误触（原始间距计时 + 慢速阈值 400ms + 终点驻留确认 200ms）

**实机反馈**：「太过灵敏，所有动作都识别到了」。

**根因（实拍视频逐帧复算实证）**：
- 旧版先对归一化捏合间距做 EMA 低通（α=0.25@60fps）再在**滤波值**上测「带内穿越时长」。把两段实拍视频的逐帧真实间距喂回控制器复算：自然动作的真实带内穿越 14 次中 13 次为 **33–134ms**，但 EMA 滞后把它们量成 **201–906ms**，全部越过 200ms 慢速线 → 几乎所有手指动作都被触发。
- 200ms 阈值本身也过低：带内 0.40↔0.80 约占完整动作的 37–45%，200ms 带内 ≈ 0.5s 全行程，普通手势都能达标。

**修复**：
1. **相位计时改用原始归一化间距**（把 EMA 移出决策路径；噪声由滞后带 + 驻留确认抵抗）——消除滤波滞后对穿越时长的放大。
2. **慢速阈值 200ms → 400ms**（默认；高级设置上限 800→2000ms）。400ms 带内 ≈ 1.1s 全行程，匹配用户「很慢」的意图。
3. **终点驻留确认 `arrivalDwellSec = 200ms`**：慢速相位到达对侧姿态后必须在该姿态稳住 ≥200ms 才触发（±0.04 容差抗关键点抖动；离开终点区则驻留计时清零、退回源端整段作废）。自然动作扫过极端姿势不停留 → 不触发；有意缩放会在终点停住。
4. 设置面板「捏合缩放（高级）」新增「终点驻留确认 (ms)」；`?debugHands=1` 的 ZOOM DIAGNOSTICS 改为显示 `motion / dwell(已驻留/配置) / d=原始值` 与 lastPhase 快慢判定。
5. 其余保持不变：快速相位 = 准备动作（不触发）、轴优先、sequenceId 防重、动画激活期丢弃、质量门控、互逆步长数学。

**实拍视频回归**：4 条真实手部序列（2 段视频 × 左右手）在新默认参数下 0 次误触发；在 (慢速 200–500ms × 驻留 0–250ms) 的参数网格内亦全部为 0 事件。

**测试**：240 → **245/245**（新增 V2.7 防误触 5 项：自然快速连续开合 0 事件、慢速但终点不停留 0 事件、驻留确认时序（事件不早于到达+200ms）、驻留被打断后计时重置、快速穿越+长驻留 0 事件）；tsc 0 错；build PASS；E2E 全绿（STL 2416+3876 Watertight）。详见 `V2.7-Zoom-Strictness-Report.md`。未 commit/push。

## V2.6 — 双指捏合缩放（pinch-spread，速度判别方向）

**交互变更（替代 V2.5 五指张开度手势）**：缩放手势改为拇指+食指的**捏合-张开**（与抓轴捏合同一口径的归一化间距 d = dist(4,8)÷掌宽(5,17)）：
- **慢慢张开（捏合→张开）= 放大一次**（×0.8）；**慢慢捏合（张开→捏合）= 缩小一次**（÷0.8，互逆精确还原）。
- **快速相位 = 准备动作，不触发**：快速先捏合（准备）→ 再慢慢张开 → 只识别为「放大」；慢慢捏合（缩小）后快速张开不放大 → 可连续慢速捏合连续缩小。保持任何状态不动 → 相机绝不移动。
- **速度判别**：相位带内穿越时长 ≥ slowPhaseSec(0.20s) 为有意缩放（带内穿越 ≈ 完整手势总时长的 45-50%：快速捏合 ~0.1s vs 慢速手势 ≥0.22s，0.20s 居中分隔）、< 为准备动作。阈值/步长/冷却/动画时长在「空间设置·高级」可调。
- **轴优先**：捏合点压在坐标轴上（轴区 hover 且捏合）或抓轴拖动中 → 手势状态机复位不缩放；收拢在轴区完成被抑制（抓轴永远优先）；抓轴释放后的张开仅基线不放大。阈值与抓轴捏合起始阈值（0.28）同口径 + 平滑滞后天然保证抓轴先手。
- 沿用 V2.5.1 防重：sequenceId 水位闸门 + 动画激活期丢弃策略 + 质量门控（NaN/极小掌宽/掌心跳变/陈旧帧复位）+ 帧率无关计时 + 250ms smoothStep 乘子空间动画。`?debugHands=1` 的 ZOOM DIAGNOSTICS 更新为捏合语义（pose/motion/pinchDistance/上次相位时长与快慢/序列号/相机/边界盒）。
- 测试 251 → **240/240**（HandZoom 重写 29 项，含用户场景「快速捏合+慢速张开=放大」、慢速捏合=缩小、折返取消、轴区抑制、连续放大/缩小、夹紧、全真实管线）；tsc 0 错；build PASS；E2E 全绿（STL 2416+3876 Watertight）。详见 `V2.6-Pinch-Gesture-Zoom-Report.md`。未 commit/push。

## V2.5.1 — 缩放手势防重加固 + 坐标系边界盒变形修复

- **Bug 2（确证并修复）**：工作区边界盒 X 尺寸每帧由 `visibleWidthAtZ0()`（= 当前 `camera.position.z` 的函数）推导 → 缩放动画每一帧重建 Box3Helper 且 X 单独伸缩、Y/Z 不变（非均匀变形）。修复：`CameraOverlayWorkspace.referenceVisibleWidthAtZ0()`（基准相机距离，缩放无关），V2Controller 两处边界盒构建改用之 → 缩放全程边界盒零重建、尺寸逐字节恒定；坐标系朝向仍由 quaternion 刚性跟随旋转。
- **Bug 1（防重加固）**：当前代码经 10 项假设排查 + 全真实管线（BimanualGestureManager 身份/状态机 + 真实 tick）仿真未复现「静态姿势连续触发」；按任务书加三层保障：`GestureTransition{sequenceId}` 唯一序号、`acceptTransition` 水位闸门（重复派发/旧事件重放 0 额外命令）、动画激活期不启动新动画（命令丢弃不排队不重放，需新完整转换——替代原重基策略）；`?debugHands=1` 新增 `ZOOM DIAGNOSTICS`（gestureEvents/zoomCommands/sequenceId/相机距离/坐标系 gizmo scale/边界盒尺寸）。
- 回归测试 +4（24→26 重写、37/38 边界盒不变量、39 序号去重、40 全真实管线 10 秒保持/右手绘制循环零串扰）；全套 **251/251**、tsc 0 错、build PASS、E2E 全绿（STL 2416+3876 Watertight 不变）。详见 `V2.5-Zoom-Bugfix-Verification-Report.md`。未 commit/push。

## V2.5 — 手势式增量缩放 + 缩放跨设备鲁棒化

**实机问题**：①左手无法缩放；②实机使用电脑摄像头（手掌投影远小于手机标定视频）；③交互模型要求「手不动则相机不动」。

- **交互重设计（连续 → 手势式增量）**：删除连续映射（手保持 = 相机持续移动），改为**完整姿态转换触发一次固定比例缩放**：闭合→张开 = 放大一次（距离 ×0.8）；张开→闭合 = 缩小一次（距离 ÷0.8，与放大严格互逆可还原）。滞后双阈值（OPEN ≥0.85 / CLOSED ≤0.78，带内 TRANSITION）+ 姿态时间确认（0.18s，按 dtSec 帧率无关）+ 事件冷却（0.35s）。阈值经两段真实视频验证修正（任务书建议 CLOSED=0.30 会让真实捏合姿势 0.60-0.74 不可达）。每事件一次 250ms smoothStep 有限动画（乘子空间插值，组合乘积精确等于目标，集成进现有 tick 循环不新建 rAF；动画中新事件安全重基）。手保持不动 → zoomFactor 恒 1，相机绝不移动。
- **根因修复（画幅不一致）**：张开度是归一化坐标比值度量，对手在画面中的占比天然尺度不变；真正缺陷是标定视频（16:9）与运行时度量都硬编码 ar=4/3，而生产摄像头默认 4:3 → 同一姿势 openness 系统性偏移。修复：全链路改用真实视频宽高比（`update({ videoAspect })`）→ 任何摄像头分辨率/画幅下标定阈值通用。
- **真实视频重标定（画幅修正后）**：全开 0.92-1.0（n=607）、捏合姿势 0.60-0.74（n=94）、深收拢 ≈0.28 → 上述阈值即由此推导。
- **质量门控**：非有限坐标拒绝、投影掌宽 < 1.5% 画面宽拒绝（太远/误检）、掌心单帧跳变 > 0.35 拒绝（换手特征）——立即取消待确认手势并复位（不产生事件，重获需重新确立稳定姿态）。
- **抓轴兼容**：拖轴期间不解释手势（复位）；捏合不再让缩放让位（缩小手势以捏合姿势结束；真实抓轴由 AxisGrabController 独立完成，`grabSuppressed` 移除——抓轴随时可用）。
- **设置**：`handZoomStep`(0.20) 主面板可调；开/闭阈值、确认时长、冷却、动画时长在高级设置暴露。
- **诊断**：`?debugHands=1` 新增 LEFT HAND ZOOM DEBUG（stable/pending 确认进度、raw/filtered openness、rejected 原因、lastEvent、animating）。
- **笔尖钉手（V2.4.5 第二反馈，保留）**：空间笔画坐标系局部空间记录 `P_local = M⁻¹·P_hand` → 左手旋转、右手不动时笔迹末端恒等于右手位置，提交后为旋转产生的真实 3D 弧线。
- 测试 230 → **247/247**（手势基本/防误触/相机数学/交互优先级/噪声/集成 36 项重写 + 尺度画幅不变性）；tsc 0 错；build PASS；E2E 全绿（终态导出 Watertight）。**真实电脑摄像头实测：未进行（见 V2.5-Gesture-Based-Zoom-Report.md）**。未 commit/push。

## V2.4.5 — 左手五指张合缩放

- 新交互：左手五指连续张合控制三维工作区缩放（张开→放大 / 收拢→缩小 / 半开死区悬停），仅视口操作（相机 dolly），不改笔画 / 文档 / STL 坐标。抓轴优先：拖轴期间缩放让位、缩放期间抑制新抓取、左手捏合立即抢占。手丢失立即停止 + 滤波重置，重获需重新确认（无跳变）。
- 新模块 `HandZoomController`（纯逻辑）：五指张开度（四指 tip/pip 比 + 拇指跨度/掌宽）、时间归一化低通、激活滞回（0.78/4 帧）、死区 0.12、按时间缩放 `exp(-speed·strength·dt)`、相机距离夹紧 [0.35×, 2.2×] 基准。规范 §2.2 与 §3.3 的退出语义冲突以 `exitOnRelease` 配置显式解析（默认 §2.2 表语义）。
- 设置：`handZoomEnabled`（默认开）+ `handZoomSpeed`（0.45，0.05–2）；左上角「左手五指缩放 · N%」指示徽标。
- 测试 211 → **230/230**（新增 `tests/HandZoom.test.ts` 19 项，含真实 `V2Controller.tick()` 集成）；详见 `V2.4.5-左手五指缩放.md`。

## V2.4.4 — iPad 相机无反应修复 + 蒙版默认降低
## V2.4.4 — iPad 相机无反应修复 + 蒙版默认降低

- **iPad/iOS 相机「授权后无反应」**：进入空间画布页时 `view-camera-draw` 被隐藏，MediaPipe 推理输入 `#cameraVideo` 位于其中；iOS Safari 对不可见视频不解码（videoWidth=0）→ 检测永远空帧。修复：推理/测量/映射/绘制统一改用 overlay 可见视频（`videoElement`，回退 host 视频）；`setVideoSource` 增加源变化守卫 + iOS `play()` 踢；`CameraManager.start` 容错 iOS AbortError。`?debugHands=1` 面板新增推理视频解码状态行。
- **蒙版默认 55% → 30%**（「背景淡化」滑块 0–80% 保留）。
- E2E harness：下载等待改为轮询（headless Blob 落盘偶发迟到 >1.5s 造成假失败）。
- 测试 209 → **211/211**；详见 `V2.4.4-iPad相机与蒙版修复.md`。

## V2.4.3 — 连续手部追踪修复 + 清空全部笔画 + 背景淡化遮罩
## V2.4.3 — 连续手部追踪修复 + 清空全部笔画 + 背景淡化遮罩

**实机问题**：双手同动 PASS、左手短时旋转 PASS，但**左手连续旋转 FAIL**——手姿态改变后识别中断，用户需反复重新抓取。

- **根因定位（分层排查，诊断插桩 `?debugHands=1`）**：
  - **Stage B 身份分配（主因）**：`HandIdentityManager` 完全忽略 `handednessConfidence`；手掌转到侧立 / 手背朝镜头时 MediaPipe 标签瞬时翻转（如 LEFT→RIGHT），单手场景中 `lastPositions.get(reported)` 无历史 → 既有的轨迹保护不触发 → 该手立即被改派为 RIGHT → 左手控制中断。
  - **Stage C 捏合识别（次因）**：捏合距离按当前投影掌宽归一化；手掌转侧立时掌宽骤减 → 捏合比例被瞬间抬高 → 连续 `stabilizeFrames` 帧超释放阈值 → 活动捏合被误判松开 → 抓轴释放。
  - **Stage A 原始检测 / Stage D 抓轴状态机**：代码排查未发现缺陷（抓取后本就不再重跑命中测试）；未调低任何 MediaPipe 置信度阈值。
- **修复**：
  - `HandIdentityManager`：单手场景「角色连续性 + 置信度滞回」——低置信度（<0.55）翻转沿用上一帧角色；高置信度冲突需连续 4 帧确认；位置跳到另一角色轨迹或新手出现在远处时立即接受；**不永久锁定角色**；`ResolvedHands.identityDebug` 暴露决策原因。
  - `GestureDetector`：捏合归一化尺度改为「变大立即跟随、变小缓慢收缩」（0.94/帧），旋转中捏合判定稳定；`PinchState` 增加调试字段 `handScale` / `rawNormalizedDistance`。
  - `AxisGrabController`：显式 `IDLE / DRAGGING / FROZEN` 状态与 `releaseReason`（pinch-released / tracking-lost-timeout / no-landmarks / reset），采集与持续拖拽语义分离（行为兼容）。
  - 新增 `HandTrackingDebug` 快照与格式化器；`?debugHands=1` 时视口左上角诊断面板（默认关闭、无图像数据、状态签名变化才输出 console）。
- **清空全部笔画**：工具栏「历史」区红色按钮；一次可撤销操作（`SpatialStrokeDocument.removeAllRaw/restoreAll` 快照命令），清除 3D 笔画、2D 轮廓、活动笔画、预览与选中态；**保留已生成模型**（断开笔画→模型映射）；空文档禁用；相机 / 追踪 / 坐标系不受影响。
- **背景淡化遮罩**：`overlay-white-mask`（z1）位于视频（z0）之上、WebGL 笔画（z2）与 2D 骨架（z3）之下；默认 55%、设置面板「背景淡化」滑块 0–80%；`pointer-events:none`；MediaPipe 仍直接消费原始 `<video>` 帧。
- **测试**：新增 `tests/V243TrackingAndUi.test.ts`（15 项）+ `assertHelpers.toContain`；`npm test` 194 → **209 / 209 PASS**（49 suites）；`tsc` 0 错；build PASS；v232 主流程 E2E 复跑 PASS（3876 三角形 Watertight）；v243 专项 E2E PASS（遮罩层序/滑块/诊断面板/清空撤销重做/模型保留）。
- **状态**：`IMPLEMENTATION COMPLETED — WAITING FOR INDEPENDENT AUDIT`；真机手动测试未执行；未 commit / 未 push。

## V2.4.2 — 深度标定复核、跟踪丢失掌宽清理与归中同步

**目标**：针对性修复三项确认问题，保留 V2.4.1 刚体变换架构，不做无关重构。

- **深度标定指数复核（Issue 1 & 2）**：
  - 核查结果：当前代码 `SpatialDepthEstimator.fittedSensitivity()` 已直接返回 `p = ln(d_near/d_ref)/ln(w_ref/w_near)`（V2.3.4 已移除 `1/p` 取反）；本轮用 `p≠1` 的真实 `estimate()` 管线测试复核，并放宽 `estimate()` 第二道夹紧 `[0.05,20]` → `[0.01,100]`，避免截断 `p × depthSensitivity` 合法组合 `[0.025,30]`。
  - 越界深度不再悄悄夹紧成「成功标定」：`calibrateReference` 拒绝 `<20` 或 `>500` mm，`calibrateNear` 拒绝 `<10` 或 `≥ref-10` mm。
  - 新增回归用例：Case A p=2（150px → 53.3333 mm）、Case B p=0.5（97.9796 mm）、Case C p=1（80.0000 mm）、非法标定/错误单位/极端指数。
- **跟踪丢失不复用陈旧掌宽（Issue 3）**：
  - `V2Controller.tick()` 只接受来自当前有效右手帧的新掌宽；右手丢失或测量无效时 `onRightTrackingLost()` 清空 `lastPalmWidth` 并同步 UI，已完成标定（持久状态）保留。
  - `SpatialDrawingManager` 在手丢失帧清空 `depthFilter` 与 `depthEstimator.resetFilter()`，返回后按全新观测处理；左右手独立。
- **归中与抓轴拖动同步（Issue 4）**：
  - `AxisGrabController.rebaseDragReference()` 按当前捏合点重建虚拟球参考方向与滤波；`V2Controller.syncAxisGrabAfterRecenter()` 在归中时清空 `frameDragDelta` / `dragCreatedRotations` 并重新锚定拖动基准，避免松手二次旋转与下一帧跳变。
- **测试**：新增 `tests/V242Regression.test.ts`（10 项，含真实 `V2Controller.tick()` 集成）；`npm test` 184 → **194 / 194 PASS**（42 suites）；`tsc --noEmit` 0 错；`npm run build` PASS；fake camera 浏览器 E2E PASS（0 异常 / 3876 三角形 Watertight）。
- 报告：`V2.4.2-深度标定与跟踪归中修复.md`。**NOT YET INDEPENDENTLY AUDITED**；真实摄像头未测试。

## V2.4.1 — 活动笔画刚体坐标变换 + 深度测量修复

- **活动笔画刚体坐标变换（替代 V2.4 的运动平面模型）**：
  - `M_start` 在笔画开始时捕获一次；每帧 `D_axis = M_current · inverse(M_start)`，`P_draw = D_axis · P_hand`。
  - X / Y / Z 任一轴旋转都会产生完整 3D 位移（不再限制在单条相机射线上）；不重复变换已采样点；坐标系归中超过 40°/帧时触发笔画分段转场。
  - `SpatialDrawingManager` 新增 `axisMatrix` / `videoWidth` / `videoHeight` / `maxAxisStepDeg` 选项；保留 V2.4 的 `unprojectOnFramePlane` 以向后兼容。
- **双光标显示**：物理指尖标记（2D 白点 `setBrushTip`）与虚拟绘制光标（3D 球体 `setCursor(P_draw)` + 2D 投影环）分离；两者分离时以绿色虚线连接。
- **深度测量修复**：
  - 新增 `measurePalmWidthPixels`（归一化图像 landmark[5]/[17] + **原始视频像素尺寸**），标定与运行时统一使用；不再使用距离无关的 `worldLandmarks`。
  - 禁用不可靠的 `facingFactor` 朝向修正（此前仅运行时修正，导致手掌倾斜时同一距离的深度漂移到 `(1/f)^p` 倍）；保留 `estimate` 签名兼容。
  - 补全零宽 / 缺失 landmark / 无效视频尺寸 / 非有限标定深度的校验。
- **真实控制器集成测试**：`V2Controller` 构造函数新增可选 `overlayFactory` 依赖注入（生产环境为 undefined）；`tests/V241ControllerIntegration.test.ts` 执行真实 `V2Controller.tick()` 验证 Mode A / B / C、X·Y·Z 旋转、左手释放与撤销重做。
- **测试**：新增 `tests/V241DualHandAndDepth.test.ts`（15 项）与 `tests/V241ControllerIntegration.test.ts`（5 项）；`npm test` 164 → **184 / 184 PASS**（39 suites）。
- 报告：`V2.4.1-双手刚体变换与深度修复.md`；独立验证见 `V2.4.1-独立技术审计报告.md`。

## V2.4 — 双手耦合空间绘制（Dual-Hand Coupled Spatial Drawing）

- **3D 绘制的深度平面改为附着在坐标系上**（`src/spatial/FrameDepthPlane.ts` 新增）：
  - 旧：屏幕笔尖 → 相机射线 → 全局 `z = 常数` 平面 → 世界点（坐标系旋转不影响笔尖，Mode B 不成立）。
  - 新：`planeOrigin = T + R·(0,0,depthLocal)`、`planeNormal = R·(0,0,1)`，射线与该运动平面求交 → 世界点同时依赖右手屏幕位置、估计深度与坐标系姿态。
  - 单位坐标系时与旧实现逐位一致（向后兼容）；光标重投影误差 < 1e-3 px。
- **采样由世界空间位移触发**（1.2mm 阈值）：右手动 / 坐标系动 / 两者同时动都产生采样；两者都静止不产生采样。
- **稳定性**：`FramePlaneFollower` 限制绘图平面每帧最大跟随角（18°），避免抓轴瞬间/快速转动造成笔尖跳变或断笔；射线近平行或交点超出 4000mm 视为「本帧无效」——不采样、不断笔、无极端坐标；`SpatialDrawingManager` 新增 `intersectionInvalid` 状态与 `unprojectOnFramePlane` 选项。
- **变换一致性**：活动笔画为世界坐标且**不再被坐标系旋转**；拖动期间完成的笔画记录完成时刻的累计旋转，提交时只接受 `R_total · R_atCreation⁻¹`；`SpatialStrokeDocument.rotateAll(rotation, label, perIdRotation?)` 支持逐笔画旋转（撤销按各自逆旋转还原）。
- **测试**：新增 `tests/DualHandCoupledDrawing.test.ts`（17 项）；`npm test` 147 → **164 / 164 PASS**（36 suites）。旧模型对照脚本 `output/v24-check/old_model_probe.ts` 证明旧实现 Mode B 采样点数 1 → 1。
- 报告：`V2.4-双手耦合空间绘制.md`；独立验证见 `V2.4-独立验证报告.md`。

## V2.3.4 — 深度标定指数修正 + 抓轴跟踪中断处理

- **深度标定幂指数取反修复**（`src/spatial/SpatialDepthEstimator.ts`）
  - `fittedSensitivity()` 原先返回 `1/p`，导致「近点」标定值无法复现（例：120/60mm 标定在近点被算成 87.3mm，偏差 +45%）。
  - 改为直接返回解析解 `p = ln(d_near/d_ref) / ln(w_ref/w_near)`；指数夹紧区间放宽到 `[0.1, 10]`（`estimate()` 中放宽到 `[0.05, 20]`），避免夹断破坏标定点复现。
  - 补齐退化输入：非有限值、比值 ≤0 或 ≥1、宽度几乎相同 → 退化为中性幂 1，绝不产生负指数 / NaN / Infinity。
  - 新增只读属性 `fittedExponent`；标定设置与公开接口保持不变。
- **抓轴跟踪中断修复**（`src/spatial/AxisGrabController.ts`、`src/camera/HandStateManager.ts`、`src/v2/V2Controller.ts`）
  - 旧行为：左手关键点丢失一帧即释放已抓住的轴（与手部状态机 350ms 宽限期矛盾）。
  - 新行为：宽限期内保留抓取与旋转状态、冻结旋转（`delta = null`）；重新捕获时重置拖动参考方向（无跳变）并继续跟手；宽限期到期或恢复时已松手才释放；中断期间忽略不可信的 pinch 状态。
  - 新增 `AxisGrabInput.trackingAvailable` / `trackingLostForMs`、`AxisGrabConfig.trackingGraceSec`（默认 0.35s）、`AxisGrabController.trackingInterrupted`、`HandRuntimeState.trackingLost`。
- **测试**：新增 `tests/DepthCalibration.test.ts`（13 项）与 `tests/AxisGrabTrackingInterruption.test.ts`（9 项）；`npm test` 由 125 → **147 / 147 PASS**（30 suites）。
- 报告：`V2.3.4-深度标定与抓轴跟踪修复.md`。

## V2.3.3 — 2D 叠加层回归修复 + 预览线加粗

- **手部识别线条消失修复**：2D 叠加层每帧被无条件重设 `canvas.width/height`（即使数值不变也会清空画布），`tick` 在 `animate` 之后执行时会把刚画好的骨架清掉。改为仅在像素尺寸变化时赋值（`syncOverlaySize()`）。
- **骨架与笔尖光标重做**：左手青 / 右手橙，深色描边打底 + 彩色骨架，关节点外圈，腕部 `左手 L` / `右手 R` 标签；笔尖光标加深色描边环、十字准星与白点（捏合放大变绿）。
- **预览线加粗**：`THREE.Line`（WebGL 恒 1px）→ `Line2` 屏幕空间粗线 5px（`#2fd37a`，不遮挡）。规避 three r188 下 `LineGeometry` 复用时不更新 GPU 实例缓冲的坑（每次换新 geometry）。
- 新增仅开发模式的 `window.__airDrawDebug` 调试句柄；`README.md` 全面更新。

## V2.3.2 — 立体抓轴 + 锐角保持

- **左手抓轴改为虚拟球模型**：以原点屏幕投影为球心、半径 `R = max(捏合点到原点距离, 45px)`，捏合点映射到球面 `normalize(2R·dx, −2R·dy, R² − r²)`；Y/Z 轴可真正扳离屏幕平面（单帧限速 35°、死区 0.15°、抓取帧不跳变）。
- **各向同性 One-Euro 滤波**（`IsotropicOneEuroFilter2D`）：x/y 共用 cutoff 与 alpha，旋转不变，圆弧不再被拉弯（R50 径向误差 2.77 → 0.58mm）。
- **双带直线拟合拐角检测** `detectLineCorners` + **保角自适应平滑** `adaptiveSmoothDense` + **切段重建**：60°/90°/140° 拐角平滑后保持 55~68° / 85~96° / 134~145°，顶点偏离 < 1.2mm。
- 报告：`V2.3.2-立体抓轴与锐角保持.md`。

## V2.3.1 — 实机反馈三项修复

- 右手画笔白点跟手、落在双指交汇点（拇指 4 与食指 8 中点）、离手即消失。
- 屏幕对齐笔迹路径：屏幕 One-Euro 平滑 + 深度平滑 + 相机射线 ∩ z=深度平面反投影。
- 左手抓轴重做（阈值放宽、抓取帧不跳变、逐帧限速收敛）。

## V2.3 — 左手抓轴旋转 + 两步流程

- 左手「抓轴」交互（捏住 X/Y/Z 拖动旋转坐标系，原点锁定、三轴刚体）；坐标系只能旋转不能平移；笔画随坐标系一起旋转。
- 两步流程：空间画布（2D 平面 / 3D 立体）→ 三维模型（预览 + 勾选导出 STL）。

## V2.2 — Camera Overlay 统一空间画布

- 摄像头画面 + 透明 WebGL + 2D 手部叠加三层架构；笔画 / Mesh / 模型三方同步；平面约束建模与自动重建实体；命令式撤销重做。

## V2.1 — 交互简化与缺陷修复

- 空间模式自动开始双手识别；工具栏精简；重叠线条布尔并集自动修复；草图控件收敛。

## V2.0 — 双手空间绘画与多轮廓建模

- 双手身份识别与镜像处理；多轮廓 / 孔洞 / 独立实体 / 嵌套岛；定向草图平面；Watertight 校验与统一 STL 导出。
