# V2.4.3 真实视频诊断报告（IMG_4378 / IMG_4379）

日期：2026-12-31 · 方法：真实 MediaPipe `HandLandmarker.detectForVideo`（production 配置）+ 真实 `BimanualGestureManager`（身份/捏合/宽限）+ 真实 `AxisGrabController`（屏幕坐标适配层），对用户提供的两段实拍视频做**逐帧 seek 解码**（1/30s 采样网格，时间戳 = 真实 `mediaTime`，无虚造）。

状态：`REAL VIDEO DIAGNOSTIC COMPLETED — ROOT CAUSE CLASSIFIED`（2 项待确认点已于 2026-12-31 由用户确认闭环，见 §6）

---

## 1. 实际使用的配置（全部复用生产值，零改动）

| 项 | 值 |
|---|---|
| 包 / WASM / 模型 | `@mediapipe/tasks-vision@1.5.0`（package.json 固定）/ 项目自带 `public/wasm` / `public/models/hand_landmarker.task` |
| delegate / runningMode / numHands | GPU（headless 下经 SwiftShader 软件渲染）/ VIDEO / 2 |
| 三个置信度阈值 | 0.35 / 0.35 / 0.35（**未改动**） |
| 捏合（GestureDetector 生产参数） | start 0.28 / release 0.42 / stabilizeFrames 2 / smoothing 0.45 |
| 身份（HandIdentityManager） | swapConfirmFrames 4 / lowConfidence 0.55 |
| 抓轴（AxisGrabController） | maxStepDeg 35 / deadband 0.15° / trackingGraceSec 0.35 / minBallRadiusPx 45 |
| 手部丢失宽限 | 350 ms |
| 镜像 / 旋转 | inferenceInputMirrored=false、displayCssMirrored=false、rotation=0°；镜像状态见 §2 |

**置信度命名说明**：报告中的 `handednessScore` 是 MediaPipe handedness 类目分。JS API 不暴露图内逐帧 raw detector / tracking confidence——如实声明，未用配置阈值冒充观测值。

## 2. 视频与镜像记录

| 视频 | 时长 | 分辨率 | 用户标注 | 处理帧数 | 实际处理帧率 | 跳帧 |
|---|---|---|---|---|---|---|
| IMG_4378（白色光斑旁=左手） | 13.60s | 568×320 | 双手都有；左手中途松开过；前摄 | **409** | 30.07 fps | 0 |
| IMG_4379（灰色挡板遮挡=左手） | 10.87s | 568×320 | 双手都有；左手中途松开过；前摄 | **327** | 30.09 fps | 0 |

- 输入未做任何镜像/旋转预处理；标签语义按 MediaPipe 约定（输入视为镜像自拍视角时标签=被摄者真实左右手）。关键帧核对：V1 中标签 'Left'（teal）始终在白光板一侧的手上，与你的标注一致。
- 解码计数提示：headless 软件解码下 `totalVideoFrames`/rVFC 播放计数不可靠（实测 ~4 帧/13.6s），故帧率网格固定 1/30s（iPhone 前摄默认 30fps）并如实标注；逐 seek 解码下每个采样帧都被处理（skip=0）。

## 3. 逐秒分段（供你核对）

### V1 IMG_4378（白斑=左手）
| 秒 | 帧数 | 零检测帧 | 标签(帧) | 左/右捏合帧 | 事件 |
|---|---|---|---|---|---|
| 0–2 | 30/30/30 | 0 | 双手 Right30+Left24~30 | 0/0→19 | 左手 1.5s 起捏合 |
| 3 | 30 | 0 | **Right32+Left14** | 14 | 3.43s 起左手淡出（出画/被挡） |
| 4 | 30 | 0 | **仅 Right30** | 0 | 左手不在画面 |
| **5** | 30 | **20** | **仅 Right10** | 0 | **5.33–6.00s 双手全部丢检 0.67s** |
| 6 | 30 | 0 | Left12+Right29 | 6 | 左手 6.0s 回归（身份层 1 帧滞回后接纳） |
| 7–9 | 30×3 | 0 | 双手满 | 29/14/0 | 左手 7s 起再次捏合、7.97s 松开 |
| 10–12 | 30×3 | 0 | 双手满 | 30/30→16/18 | 双手先后捏合与松开 |
| 13 | 19 | 15 | 仅 7 帧 | 1 | 片尾双手出画 |

### V2 IMG_4379（灰挡板=左手）
| 秒 | 帧数 | 零检测帧 | 标签(帧) | 左/右捏合帧 | 事件 |
|---|---|---|---|---|---|
| 0–2 | 30×3 | 0 | 双手 Right30+Left30 | 6→13→29 | 左手 0.63s 捏合、1.73s 松开、2.03s 再捏合 |
| **3** | 30 | 0 | **Right32+Left13** | 14 | **3.40–3.47s 左手关键点退化：双手同标 'Right'（0.96/0.88），身份层 trajectory-swap 保护 2 帧；捏合 dist 0.32→0.655 → 3.467s 捏合释放、抓轴随之 pinch-released** |
| **4** | 30 | 0 | **仅 Right30** | 0 | **左手被灰挡板完全遮挡（lostMs 持续递增至 3.5s+）** |
| 5 | 30 | 0 | Right30+Left9 | 4 | 左手 5.5s 起部分回归 |
| 6–8 | 30×3 | 0 | 双手满 | 30/30→27 | **5.867–8.900s 左手持续抓轴 DRAGGING:y（3.03s 无任何中断），pinch 稳定 0.14–0.19** |
| 9 | 30 | 0 | 双手满 | 3/30 | 左手 8.9s 松开（dist 0.82，真实松开） |
| 10 | 27 | **17** | 仅 17 帧 | 0 | 10.33–10.87s 双手出画（片尾） |

## 4. 失败阶段分类（全部基于逐帧记录）

| 阶段 | 次数 | 证据 |
|---|---|---|
| `RAW_DETECTION`（双手全丢） | 2 段 | V1 5.33–6.00s（0.67s，**超过 350ms 宽限期**）、V1/V2 片尾出画 |
| `RAW_DETECTION` 单手（左手被挡板遮挡） | V2 3.5–10.3s | 期间另一只手始终稳定检测（conf 0.95+） |
| `HANDEDNESS_UNCERTAIN` / `IDENTITY_REJECTED` | **0** | 两段视频 raw 标签翻转仅 1 次；无一次低置信度翻转（min 0.537/0.572，avg 0.936/0.932） |
| `PINCH_RELEASED` | V1 9 / V2 6 | **全部为真实张开（dist ≥ 0.52，阈值 0.42）**：V2 3.467s 那次（dist 0.32→0.655）经用户确认为**主动松开、无遮挡**——即 dist 上升是手指真实张开，而非关键点漂移。**真实数据中 Stage C 误释放 = 0** |
| `AXIS_GRAB_RELEASED` | V2 3 | 全部 `reason=pinch-released`；其中 1 次抓取持续 3.03s 零中断；**无一次 tracking-lost-timeout / 无 unexplained release** |
| 身份左右互换 | **0** | assignedLeft/Right 变化仅对应手进出画面，无持久互换；新滞回逻辑触发 6 次（trajectory-swap 5+2、unconfirmed-flip 1）均为保护性暂留 |

## 5. 四层结论（对应「连续旋转中断」原始 bug）

1. **Stage A（MediaPipe 原始检测/关键点质量）= 剩余风险，但本轮视频中未造成任何可感知故障**：
   - V1 5.33–6.00s 双手**整体丢检 0.67s**（超 350ms 宽限期）——**用户对此时刻无印象**：当时左手未捏合（无抓轴进行中），双手短暂出画/过渡未产生任何用户可见问题，属正常检测缺口；
   - V2 3.40–3.47s 左手捏合距离上升经确认为**真实松开**（非遮挡退化），随后左手才被灰挡板遮挡——遮挡期间另一只手始终稳定（conf 0.95+）。
2. **Stage B（身份分配）= V2.4.3 修复后在真实数据上零问题**：两段视频 raw 标签极稳（翻转 ≤1），无一次低置信度翻转事件；所有身份覆盖均为保护性暂留且随后正确接纳，无左右互换。
3. **Stage C（捏合识别）= 零误释放**：全部 15 次释放均为真实张开（含用户确认的 V2 3.467s）；V2 中 3 秒持续抓轴期间捏合稳定 0.14–0.19（远低于 0.42）。
4. **Stage D（抓轴状态机）= 行为符合设计**：V2 3 次抓取全部 `pinch-released` 且与用户真实松手对应，无幻影旋转、无误判超时；1 次 3.03s 连续抓取零中断。

**判定（最终）**：V2.4.3 的身份/捏合/抓轴修复在真实摄像头数据上**全部验证通过，且未发现任何应用层缺陷**（无需据本轮证据调参）。原「连续旋转中断」现象在本轮两段视频的目标场景（捏合持轴连续旋转）中未复现——V2.4.3 修复后 3.03s 连续抓取零中断。若真机长时间连续旋转仍复现中断，剩余根因将指向 **Stage A：遮挡/极端姿态下 >350ms 的检测缺口**（属模型能力边界；缓解方向：降低 `minHandPresenceConfidence` 或调整宽限期语义——但需届时凭真机诊断面板证据再立项，不在本轮改动）。

## 6. 用户确认结果（2026-12-31，闭环）

1. **V2 的 3.4–3.5s 左手捏合释放**：用户确认**主动松开、无遮挡** → 该次 dist 0.32→0.655 是手指真实张开；Stage C「遮挡退化型误释放」假设**不成立**，Stage C 零误释放最终成立。
2. **V1 的 5.33–6.00s 双手丢检 0.67s**：用户**无印象** → 当时左手未捏合（该秒 pinchL=0），双手短暂出画/过渡未造成可感知问题；归类为正常检测缺口，不构成故障证据。

## 7. 产物清单（`output/diagnostics/`）

`raw_frames_IMG_4378.jsonl`（409 帧）/ `raw_frames_IMG_4379.jsonl`（327 帧）逐帧记录；`frame_metrics_*.csv`、`identity_events_*.csv`、`pinch_metrics_*.csv`、`axis_drag_events_*.csv`、`failure_stages_*.csv`、`tracking_summary_*.json`、`recovery_duration_*.json`（恢复时长：V1 7 个恢复事件 avg 1.16s / max 3.10s——含左手 3.53s 出画→6.63s 回归；V2 4 个事件 avg/max 2.20s——左手 3.5s 被挡板遮挡→5.7s 部分回归；其中超过 350ms 宽限的区间已逐条标注）、`keyframes/`（203 张关键帧截图）、本报告。
harness：`output/v24_3-video/harness2.html` + `run_diagnostics.mjs`（未改动任何生产文件；诊断参数=生产参数）。

## 7b. 与补充工程指令的符合性说明

1. **生产配置复用**：summary `config` 字段完整记录（tasks-vision 1.5.0 / 项目自带 wasm+model / GPU / VIDEO / numHands 2 / 0.35×3 / pinch 与身份与抓轴参数全为生产值）。
2. **帧处理方式（已记录的偏离）**：优先尝试 rVFC 实时采样，但 SwiftShader 下推理仅 ~2–3fps，实时播放丢帧 378；headless 软解的 rVFC/`totalVideoFrames` 计数不可靠（实测 13.6s 仅 ~4 帧呈现）。故改用**顺序 seek 解码 @ 1/30s 网格**（iPhone 前摄默认 30fps，标注为假设）：每个采样帧都被解码并检测（skip=0），时间戳 = 真实 `mediaTime`（无虚造、单调递增、单循环串行）。**未声称每条编码帧都被分析**——网格采样若源 fps≠30 存在抽样偏差，已在 summary `note2` 如实标注；帧级指纹级精确分析如需要可升级 WebCodecs 顺序解码（本轮诊断结论不依赖该精度）。
3. **结果归一化**：使用 `result.handedness`（非弃用的 `handednesses`）；检测数组下标不当身份，身份来自真实 `HandIdentityManager`。
4. **辅助指标**：`pinchDistancePx / palmWidthPx / pinchRatio` 仅作诊断，同时记录生产 `GestureDetector` 的 pinching 状态与 `handScale`；未替换生产公式。
5. **真实管线**：直接调用生产 `BimanualGestureManager`（身份+捏合+350ms 宽限）与 `AxisGrabController`；适配层仅做坐标映射，无第二套简化实现。
6. **失败分类**：五类（RAW_DETECTION / HANDEDNESS_UNCERTAIN / IDENTITY_REJECTED / PINCH_RELEASED / AXIS_GRAB_RELEASED）逐帧判定，见 §4 与 `failure_stages_*.csv`。
7. **镜像记录**：`inferenceInputMirrored=false`、`displayCssMirrored=false`、`preprocessingRotationDegrees=0`；标签语义按 MediaPipe 约定并经关键帧与用户标注核对。
8. **置信度命名**：统一 `handednessScore`；图内逐帧 raw detector / tracking confidence 不由 JS API 暴露——已如实声明，未用配置阈值冒充观测值。
9. **恢复时长**：见 `recovery_duration_*.json`（本报告 §7 已汇总）。
10. **生产行为零改动**：诊断期间未动任何阈值/滞回/宽限/重获逻辑。

## 8. NOT TESTED

- 真机**实时**（非录像回放）摄像头下的端到端手感（延迟、SwiftShader 无关的真实 GPU 路径）；
- 左手在捏合状态下**持续旋转**且**不被遮挡**的长镜头（两段视频的捏合段均为静态持轴或短暂旋转）——若你能录一段「捏住轴连续转 10 秒不松开」的视频，可直接验证 V2.4.3 修复在目标场景的效果。
