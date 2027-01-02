# AirDraw 3D — 缩放会话诊断记录与回放指南（V2.8）

本指南说明如何在**真实桌面摄像头**上采集左手缩放判定证据、导出会话、离线回放并审计差异。
整个流程**完全本地**：只保存 21 个归一化手部关键点的数值元数据，不保存图像 / 视频 / 音频，也不发起任何网络请求。

---

## 1. 启动诊断模式

```text
http://127.0.0.1:5173/?debugHands=1&recordZoom=1
```

- `debugHands=1`：显示左上角手部追踪诊断面板（原始检测 / 身份覆盖 / 捏合距离 / 抓轴状态）。
- `recordZoom=1`：在空间画布右下角创建 **ZOOM SESSION RECORDER / REPLAY** 面板。
- 两个参数都关闭时（默认 URL）不创建任何面板、不记录任何数据，正常应用行为完全不变。
- 记录器必须由用户显式点击 **START** 才开始写入；**STOP** 后保留已采集数据供导出。

面板内容：

```text
ZOOM SESSION RECORDER
Status: IDLE / RECORDING / IDLE (STOPPED) / IDLE (LIMIT REACHED)
Elapsed: mm:ss
Captured frames: NNNN
Source:   DESKTOP_WEBCAM / SMARTPHONE_VIDEO / SYNTHETIC
Scenario: 未标注 / A-Near / B-Normal / C-Far / D-Orientation / E-NormalActivity / F-StaticHold
[START] [STOP] [EXPORT JSON] [EXPORT CSV]
[标记：误触发] [标记：漏识别]   Marks / Events / Commands 计数
接近上限提示（≥80% 或到上限自动停止）

REPLAY
[选择 JSON 文件] [▶ 播放 / ⏸ 暂停] [⏭ 单帧] [↺ 重置]  Speed: 0.5x / 1x / 2x
Frame i/n  t=..s  pose=.. phase=.. d=.. event=.. zoom=..%
Replay: MATCH / MISMATCH  events rec=../rep=..  commands rec=../rep=..  distance=..%
```

- 右上角 `－/＋` 可折叠面板（折叠后只剩标题，避免遮挡画面）。
- 记录上限（默认）：**20000 帧 / 300 秒**；达到 80% 时提示，到上限自动停止并标记 `LIMIT REACHED`。
- 「标记：误触发 / 漏识别」会在当前帧打上时间戳标记，进入导出会话的 `marks` 与统计摘要（`falseTriggersMarked` / `missedGesturesMarked`）。

---

## 2. 记录的真实内容（逐推理帧）

每个经由主循环处理并送入生产管线的推理帧写入一条 `ZoomFrameRecord`：

| 字段 | 含义 |
|---|---|
| `timestampMs` | 生产帧处理时间戳（`requestAnimationFrame` 的 `now`，单调时钟 ms；= 传给 `HandZoomController` 的 `timeSec×1000`） |
| `inferenceTimestampMs` | 推理帧时间戳（`HandTracker` 生成、供给 `BimanualGestureManager` 的时间戳） |
| `deltaTimeMs` | 生产控制器实际使用的帧间隔（`dtSec×1000`，首帧 1/60） |
| `videoAspect` | 推理视频宽高比；`<video>` 未就绪时为 `0`（不伪造） |
| `frameStale / frameHeldMs / frameError` | `HandTracker` 350ms 宽限合并后的帧级标志 |
| `inferenceHands[]` | 该推理帧返回的手（含宽限期保留手）：`handedness`(LEFT/RIGHT/UNKNOWN)、`confidence`、21 个归一化 `landmarks`（x/y/z，未镜像）→ **回放输入** |
| `hands[LEFT/RIGHT]` | 生产解析后的左右手状态：`landmarks`（丢失为 null）、`confidence`（丢失为 null）、`detected`、`tracking`、`heldMs`、`pinching`、`pinchNormalizedDistance`、`boundingBox`（归一化宽高）、`palmScale`（画幅修正掌宽） |
| `rawPinchDistance` | 生产控制器本帧使用的原始归一化拇指-食指间距 d；无效帧为 `null` |
| `filteredPinchDistance` | V2.7 起决策路径已无 EMA 滤波 → 恒为 `null`（保留字段以区分 raw/filtered） |
| `currentPose / currentPhase` | `UNKNOWN|PINCHED|SPREAD` 与 `IDLE|OPENING|CLOSING|DWELL` |
| `phaseDurationMs / endpointDwellMs / lastCompletedPhaseMs` | 当前相位已运动 / 驻留确认已累计 / 最近完成相位的带内穿越时长 |
| `validFrame / rejectedReason` | 本帧是否产生可信几何；拒绝原因（`hand-lost`、`hand-stale-held`、`non-finite`、`invalid-geometry(...)`、`palm-jump`、`axis-zone`、`zoom-disabled` 等） |
| `axisHover / axisDragActive` | 轴交互标志（轴优先让位依据） |
| `gestureEventCount / acceptedZoomCommandCount` | 生产控制器累计计数 |
| `animationActive / cameraZoomFactor / cameraZoomPercent` | 缩放动画状态、本帧相机距离乘子、记录时 overlay 相机缩放百分比（基准 100%） |
| `gestureEvent / eventSequenceId` | 本帧实际触发并启动动画的事件（`ZOOM_IN/ZOOM_OUT/null`）与唯一序号 |

**不记录**：视频帧、截图、音频、原始设备 ID、任何可识别个人身份信息。
缺失值一律为 `null`（如无手时 `confidence/palmScale/landmarks` 为 `null`），**不写 0 冒充测量值**。

---

## 3. 导出文件

点击 **EXPORT JSON / EXPORT CSV** 触发浏览器本地下载（`Blob` + `URL.createObjectURL`，无服务器）：

```text
zoom-session-YYYYMMDD-HHMMSS.json
zoom-session-YYYYMMDD-HHMMSS.csv
```

时间戳为会话开始时刻（本地时间）。

### 3.1 JSON 结构（`schemaVersion: 1`）

```jsonc
{
  "schemaVersion": 1,
  "sessionId": "zoom-YYYYMMDD-HHMMSS-xxxx",
  "startedAt": "ISO-8601",
  "meta": {
    "schemaVersion": 1, "sessionId": "…", "startedAt": "…",
    "source": "DESKTOP_WEBCAM | SMARTPHONE_VIDEO | SYNTHETIC",
    "scenarioTag": "A-Near | B-Normal | C-Far | …",
    "videoWidth": 640, "videoHeight": 480, "videoAspect": 1.3333,
    "inferenceWidth": 640, "inferenceHeight": 480,   // 同一 <video> 直接推理，无降采样
    "nominalFrameRate": 30 | null,                  // track.getSettings().frameRate，读不到为 null
    "measuredInferenceFps": 59.8 | null,            // 由记录帧时间戳实测
    "config": { /* 生产捏合/过滤/HandZoom 配置快照，回放复现同一配置 */ }
  },
  "summary": { /* 见 §4 分析摘要 */ },
  "events": [ { "frameIndex", "sequenceId", "direction": "IN|OUT", "timestampMs", "phaseDurationMs" } ],
  "commands": [ { "frameIndex", "sequenceId", "direction": "IN|OUT", "timestampMs", "cameraZoomFactor" } ],
  "marks": [ { "frameIndex", "timestampMs", "kind": "false-trigger|missed-gesture|note" } ],
  "frames": [ /* 每个已处理推理帧一条 ZoomFrameRecord（§2） */ ]
}
```

> `schemaVersion` 写入文件；当前仅支持 `1`，其它版本在加载时会抛出明确错误（不会静默误读）。

### 3.2 CSV

**一行 = 一个已处理推理帧**，表头固定为：

```text
frameIndex,timestampMs,deltaTimeMs,videoAspect,leftDetected,leftTracking,leftPinching,leftConfidence,leftPalmScale,leftBoxW,leftBoxH,rightDetected,rightTracking,rightPinching,rawPinchDistance,filteredPinchDistance,currentPose,currentPhase,phaseDurationMs,endpointDwellMs,lastCompletedPhaseMs,validFrame,rejectedReason,axisHover,axisDragActive,gestureEventCount,acceptedZoomCommandCount,animationActive,gestureEvent,eventSequenceId,cameraZoomFactor,cameraZoomPercent
```

缺失值导出为空单元格；布尔导出为 `1/0`。完整 21 点关键点坐标在 JSON 中（CSV 不重复展开以保持可读）。

---

## 4. 会话分析摘要（`summary`）

全部由记录数据计算，无人工录入值：

- `totalFrames / durationMs / measuredInferenceFps`
- `validLeftHandFrames / leftTrackingLossFrames / rightDetectedFrames`
- `validGestureFrames`（`validFrame=true` 的帧数）、`gestureCandidates`（生产控制器接受的手势转换数）
- `acceptedZoomIn / acceptedZoomOut`
- `rejectedGestures[]`：`{ reason, count }` 按帧统计的拒绝原因（降序）
- `trackingDropouts`：左手「上一帧检测到 → 本帧未检测到」的边界次数
- `falseTriggersMarked / missedGesturesMarked`：用户标记数
- `palmScale / rawPinchDistance`：`count, mean, median, stdDev, p10, p90, min, max`（空集或全为 null 时整个统计对象为 `null`，不输出误导性平均值）
- `calibration`：**只读**读数（`applied: false`）：稳态 PINCHED 与 SPREAD 簇的分位数、`separation = spread.p10 − pinched.p90`、`verdict`（`INSUFFICIENT_SAMPLES` / `SEPARABLE_CANDIDATE` / `OVERLAP_REJECTED`）。每簇需 ≥ 30 个稳态样本才评估；**V2.8 永不自动改写生产阈值**。

---

## 5. 生产管线回放

加载 JSON（面板选择文件，或 `controller.loadZoomReplay(text, name)`）后：

```text
录制帧 inferenceHands + 原始时间戳
        │  重建 BimanualFrame（宽限期保留手、stale/heldMs/error 标志原样）
        ▼
生产 BimanualGestureManager（录制时 config 快照：身份解析 + GestureDetector 捏合）
        ▼
生产 HandZoomController（录制时 config 快照；captureActive 条件下的 pinching 同口径）
        │  输入：原始时间戳 timeSec / 原始 dtSec / 录制 videoAspect / 录制 axisHover / axisDragActive
        ▼
相机命令日志（逐帧乘子 + 与 overlay.zoomByFactor 相同的 [0.35×, 2.2×] 夹紧）
        ▼
与录制逐帧比对：手部状态 / rawPinchDistance / pose / cameraZoomPercent / 事件与命令序列
        ▼
Replay 报告：MATCH 或 MISMATCH + 具体差异列表
```

**回放严格性**：不插值、不删除难帧、不二次平滑、不改写测量值；0.5x / 1x / 2x 只改变喂帧节奏，**传入生产逻辑的时间戳与 dt 永远来自录制值**（因此不同速度结果完全一致，有自动化测试覆盖）。支持暂停 / 恢复、单帧步进、重置、当前帧号显示。

比对差异类型：`event-count`、`event-sequence`、`event-detail`、`command-count`、`command-sequence`、`hand-state`、`measurement`、`pose`、`camera-state`。任何差异都会让 `match=false` 并在面板中列出明细——逐帧差异最多保留 8 条，**汇总类差异（event-count / command-count / event-sequence 等）始终保留**（V2.9 修复：此前会被逐帧明细挤出报告）。

> 注意：用**旧算法版本**（如 V2.7–V2.9 捏合模型）录制的会话在新算法（V2.10 双手距离缩放，连续模型）下回放会出现 `pose` / `camera-state` 等不匹配——这是预期行为（手势判定模型已变更，见 `V2.10-Two-Hand-Distance-Zoom-Report.md`）；V2.10 录制的会话（无离散事件，缩放证据 = `zoomActivations` / 相机轨迹）应回放 `MATCH`。

---

## 6. 真实桌面摄像头测试计划（Part 6）

在桌面电脑上打开 `?debugHands=1&recordZoom=1`，按场景分别记录并导出（**每个场景单独 START/STOP/EXPORT**，`Scenario` 下拉选择对应标签）：

| 场景 | 标签 | 操作 |
|---|---|---|
| A 近距 | `A-Near` | 手靠近摄像头（投影大），在画面内做缩放与非缩放动作 |
| B 正常距离 | `B-Normal` | 日常操作距离 |
| C 远距 | `C-Far` | 手远离摄像头（手小、关键点小） |
| D 手掌朝向/遮挡 | `D-Orientation` | 掌心正对 / 倾斜 / 旋转 / 部分手指遮挡，各做几次开合 |
| E 非缩放自然交互 | `E-NormalActivity` | ≥60 秒：自然手指动作、抓轴旋转、右手绘制、双手绘制、手进出画面 |
| F 静态保持 | `F-StaticHold` | 捏合保持 10 秒；张开保持 10 秒（期望：0 次额外缩放命令） |

每个场景做完后：

1. 点击 **STOP** → **EXPORT JSON**（保留完整证据）→ 可选 **EXPORT CSV**（表格分析）。
2. 立刻在同一面板加载该 JSON 回放，确认比对 `MATCH`（记录与回放一致 = 管线可复现）。
3. 若观察到不期望的缩放：记录前后帧号，可点「标记：误触发」再导出；漏识别则点「标记：漏识别」。
4. 把 JSON 文件名改为含场景标签与条件的名字归档，例如 `zoom-session-B-Normal-1280x720.json`。

### 所需验收数据集（目标）

- 每种手部尺寸条件（近 / 正常 / 远）各 ≥ 5 次有意的放大手势与 ≥ 5 次有意的缩小手势；
- ≥ 60 秒自然非缩放交互（含抓轴、右手绘制、双手绘制、进出画面）；
- 捏合与张开各 ≥ 10 秒静态保持。

| 指标 | 目标 |
|---|---:|
| 有意有效手势被识别率 | ≥ 90% |
| 静态保持产生额外缩放命令 | 0 |
| 抓轴拖动期间误触发的缩放命令 | 0 |
| 重复 sequence 执行 | 0 |
| 重新捕获（丢失→回来）误触发 | 0 |

> 只有用户提供了**真实桌面摄像头**录制并通过回放/统计核对，才能在报告中把这些指标标为 PASS。
> 在拿到这些数据之前，一律标注：**`REAL DESKTOP WEBCAM VALIDATION: NOT TESTED`**。

---

## 7. 隐私与资源约束

- 会话文件只存在于浏览器内存与用户主动下载的本地文件；不写服务器、不上传、不存摄像头设备 ID、不存图像/音频。
- 面板中 `Source` 仅作元数据标注（默认 `DESKTOP_WEBCAM`），请按实际采集设备如实选择，便于后续区分手机 / 桌面 / 合成数据。
- 记录上限 20000 帧 / 300 秒（可由 `new ZoomSessionRecorder({ maxFrames, maxDurationMs })` 调整）。
- 默认关闭：不加 `recordZoom=1` 时没有任何记录器 UI 与写入行为。

---

## 8. 故障排查

| 现象 | 说明 |
|---|---|
| `Status: IDLE (LIMIT REACHED)` | 达到 20000 帧或 300 秒上限自动停止；导出仍可用 |
| `加载失败：不支持的会话 schemaVersion=…` | JSON 来自其他 schema 版本；当前只支持 `1` |
| `加载失败：… meta.config 不完整` | JSON 被截断或非本工具导出；回放必须使用生产配置快照 |
| 元数据 `videoWidth=0` | START 时 `<video>` 元数据尚未就绪；V2.8 在后续帧实测到尺寸后会自动补全（只补空缺） |
| 回放 `MISMATCH` | 面板列出差异类型与帧号；若为 `measurement/hand-state` 多因 JSON 被改动或依赖了不同配置 |
| 回放 `events rec=0/rep=0` 且 MATCH | 该会话内确实没有产生缩放事件（如静态保持场景），属预期 |
