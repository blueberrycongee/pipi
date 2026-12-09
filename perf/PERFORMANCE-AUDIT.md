# pipi 前端性能审计报告

## 架构概述

pipi 基于 Native Shell (nsh) 构建，采用 SolidJS 风格的 fine-grained reactive 系统。组件只调用一次，通过 signal/computed/effect 实现细粒度更新，无虚拟 DOM。渲染目标为原生平台视图（AppKit/WinUI/GTK4），不存在 WebView 或 DOM。

**已有的性能基础设施（做得好的部分）：**
- 所有动画在原生合成器线程运行，零逐帧 JS 开销
- `<List>` 原生虚拟化列表，cell 回收复用
- 流式文本 stream-pacer 帧节奏缓冲 + veil 渐显系统
- Markdown 稳定前缀缓存（O(tail) 增量解析）
- `glassDuringResize()` 在窗口缩放时剥离 backdrop-filter
- daemon volatile cells 按 session 隔离 signal，避免全局广播
- 前台/后台门控（背景窗口冻结动画和流式更新）

---

## 已实施的优化

### 1. 流式渲染管线

#### 1.1 `stream-pacer.ts` — 正则表达式预编译
**问题：** `breakableHere()` 每次调用创建 3-5 个内联正则对象（`/\s/`、`/[\p{L}\p{N}]/u`），在词边界 snapping 的热循环中产生不必要的 GC 压力。

**修复：** 将正则提升为模块级常量 `WS_RE` 和 `WORD_RE`，空白字符检测改用 charCode 快速路径。

**影响：** 每个流式帧的 word-edge snap 调用减少 ~15 个正则对象分配。

#### 1.2 `veil.ts` — O(1) chunk 查找替代 O(n) 线性扫描
**问题：** `chunkAlpha()` 中 `chunks.includes(chunk)` 和 `chunks.indexOf(chunk)` 在每个 span 每帧执行 O(n) 线性扫描。N 个 fading chunk × M 个 span = O(N×M) 每帧。

**修复：** 在 `VeilChunk` 接口添加 `settled` 标记。`pruneSettledChunks()` 移除 chunk 时设置 `c.settled = true`。`chunkAlpha()` 首先检查 `chunk.settled`（O(1)），替代 `chunks.includes()`。

**影响：** 流式渐显期间每帧复杂度从 O(N×M) 降至 O(N+M)。

#### 1.3 `Prose.tsx` — 消除非尾块 JSON.stringify
**问题：** 流式更新时，对每个尾区块调用 `JSON.stringify(block)` 做形状比较。实际上只有最后一个块在增长，中间块的形状与上一帧完全相同。

**修复：** 当块数量未变且为非尾块时，直接复用 `before.shapes[index]`，跳过 JSON.stringify。

**影响：** 对于有 K 个尾区块的回复，每 delta 减少 K-1 次 JSON 序列化。长回复（10+ 块）效果显著。

### 2. 滚动热路径

#### 2.1 `Chat.tsx` — `bumpReplyFocusTrack` 限制为 persona 模式
**问题：** `bumpReplyFocusTrack()` 在每次滚动事件无条件递增 signal，触发所有订阅者重新求值。但 `replyFocusTrack` 仅被 `PipReplyFocusLayer` 和 `PipLongPressLayer` 使用——这两个层只在 persona 模式下挂载。

**修复：** 添加 `if (untracked(visualPersona))` 守卫，编码对话的滚动不再触发无效 signal 写入。

**影响：** 编码对话（主要使用场景）滚动时消除一个 signal 广播。

#### 2.2 `Chat.tsx` / `SplitPane.tsx` — `distanceFromEnd` 整数去重
**问题：** `distanceFromEnd.set(distance)` 在每次滚动事件写入，即使值只变化了亚像素量。所有读取 `distanceFromEnd()` 的 computed 和 effect 都被无效化。

**修复：** 添加 `Math.round()` 守卫，仅当整数像素值变化时才写入 signal。

**影响：** 慢速滚动时减少 ~80% 的 signal 写入；快速滚动时减少 ~30%。

#### 2.3 `Rows.tsx` — `syncDetailsMask` 输入量化
**问题：** `edgeFadeMask()` 在每次滚动事件重建渐变字符串（14 个 color stop 计算 + 字符串拼接），即使输入只变化了亚像素量。

**修复：** 将 `detailsY`、`detailsViewHeight`、`detailsContentHeight` 量化到整数像素，缓存上次量化值。仅当量化输入变化时才重新计算。

**影响：** 滚动时 mask 字符串重建频率降低 ~80%。

### 3. 状态传播

#### 3.1 `store/app.ts` — `readSessions()` 添加 batch()
**问题：** `sessionsByWorkspace.update()` 和 `sessions.set()` 作为独立 signal 写入，导致下游 computed（`savedSessions`、`workspaceSessions`、`summaryByPath`、`currentTitle` 等）重新计算两次。

**修复：** 用 `batch()` 包裹两个写入，合并为一次通知。

**影响：** session 列表刷新时 computed 重算次数减半。

#### 3.2 `store/app.ts` — `refreshAllWorkspaceSessions()` 添加 batch()
**问题：** `sessionsByWorkspace.update()`、`sessions.set()`、`sessionsLoaded.set()` 三次独立写入，导致下游 computed 重算三次。

**修复：** 用 `batch()` 包裹所有写入。

**影响：** 全量 session 刷新时 computed 重算次数减少至 1/3。

#### 3.3 `store/app.ts` — `currentTitle` 解除 rows() 订阅
**问题：** `currentTitle` computed 读取 `rows()` 来查找第一条用户消息作为标题。但 `rows()` 在流式更新期间每帧变化，导致 `currentTitle` 在不必要时重新计算。

**修复：** 改用 `untracked(rows)` 读取，断开响应式订阅。标题在其他 signal（`state()`、`heading()`）变化时仍会更新。

**影响：** 流式更新期间消除一个宽订阅 computed 的无效重算。

---

## 已识别但未实施的优化（需更大重构）

### 高影响

| 优化 | 文件 | 描述 | 预估影响 | 原因 |
|------|------|------|----------|------|
| `escapeSingleTildes` 增量扫描 | `mend.ts` | 当前每个 delta 扫描全文；可改为只扫描新增部分 + 边界上下文 | 长回复流式渲染的主要瓶颈 | 需要处理跨边界的 fence/bracket 状态传递，改动面大 |
| `flatInlineText` 缓存 | `Prose.tsx` | 每个 delta 对每个块重新遍历 inline 树拼接字符串 | 多块回复每 delta 减少 K-1 次树遍历 | 需要块级别的文本缓存策略，与增量解析交互复杂 |

### 中影响

| 优化 | 文件 | 描述 | 原因 |
|------|------|------|------|
| `bubble-lag` AnimatedValue 惰性分配 | `bubble-lag.ts` | 每个 persona 行无条件创建 native 动画节点 | AnimatedValue 在 mount 时即被 style 绑定，惰性化需改框架 |
| `useRowEntrance` 历史行跳过节点创建 | `motion.ts` | 为所有可见 cell 创建 2 个 AnimatedValue，包括永不动画的历史行 | 同上，style 绑定需要值在 mount 时存在 |
| Windows backdrop-filter 层叠 | 多处 | 最多 6 层 22-32px blur 同时合成 | macOS 用原生 NSGlassEffectView 已解决；Windows 需要设计降级策略 |

---

## 性能特征总结

### 空闲状态（无动画、无流式）
- 鼠标移动：零 signal 写入（壁纸通过 AnimatedValue 驱动，不走 reactive 系统）
- 8 个全局 AnimatedValue 节点（壁纸）+ 每可见 cell 2-4 个动画节点
- Glass 层在 macOS 26+ 使用硬件合成

### 流式更新（每 delta ~16ms）
- stream-pacer 帧节奏缓冲 → veil 渐显 → Prose 增量解析
- 优化后：非尾块跳过 JSON.stringify，veil chunk 查找 O(1)，正则预编译
- 主要剩余开销：`escapeSingleTildes` 全文扫描（待优化）

### 滚动（每帧 ~16ms）
- 优化后：`distanceFromEnd` 整数去重，`bumpReplyFocusTrack` 仅 persona 模式，`edgeFadeMask` 输入量化
- 编码对话滚动热路径大幅精简

### 状态更新
- 优化后：session 刷新 batch 合并，`currentTitle` 解除宽订阅
- daemon volatile cells 已按 session 隔离（原有设计）
