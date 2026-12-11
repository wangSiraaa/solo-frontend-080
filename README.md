# 机场冷链货站 · 三万运单时序回放台 + 舱位放行端

一套**本机运行**的机场冷链货站值班系统：32,000 条安检/温控运单时序流水与 44 组（含 13 个尾部窄峰）
高温/低温异常尖峰**启服即生**（确定性种子，浏览器与 Node 联查同源同数）。回放台解决老版本
「等距隔点抽样削平短时超温尖峰、滑块松手落点回弹错开多笔、慢帧倒盖定格」三类顽疾；
舱位放行端独立审查危品禁运开关与机坪剩余腹舱配额，放行单哈希链永久锁存。

## 运行

```bash
npm install        # 仅验证脚本需要 playwright（应用本身零运行时依赖，纯 ESM + Canvas）
npm start          # 启动本机静态服务 http://127.0.0.1:8787
# 浏览器打开 http://127.0.0.1:8787/
```

- 冷屏（主页）只加载 `index.html + src/styles.css + src/main.js` 及其静态依赖图，
  明文约 58 KiB（gzip 约 19 KiB），**远低于 125 KB**。
- 点击「开启回放抽屉」才动态 `import('./src/replay/ReplayConsole.js')`
  （含 Canvas 渲染器、滑块控制器、极值桶 Worker）；首次切到放行页签才动态引入
  `src/release/ReleaseTerminal.js`。

## 三路联查

```bash
npm test                 # 第一路：Node 核心实况（34 项断言，零依赖）
npm run verify:browser   # 第二路：真实 Chromium（Playwright）端到端
npm run verify           # 两路连跑
```

浏览器联查覆盖：CDP 冷屏抓包体积与动态导入边界、Chromium 内新旧算法对账、
真实鼠标拖滑块五次零漂移 + 游标几何对齐、480 帧高频连拖 P95、旧法对照截图、
筛选/1 分钟拉近、12 代慢帧风暴与定格防倒盖、放行端全场景（复核迭代/迟到投影/
危品禁运/腹舱清零/恢复放票）、刷新后首单锁存、**八轮开关回放抽屉 JS 堆涨幅 ≤ 14 MB**。
证据输出到 `/tmp/cargo-verify/`（`core-report.json`、`browser-report.json`、9 张截图、运行日志）。

> 无浏览器环境时 `verify:browser` 会打印 SKIP 并正常退出；核心 `npm test` 不依赖浏览器。
> 本机 arm64 容器若缺 Chromium 系统库，可 `npx playwright install chromium` 后用
> `npx playwright install-deps chromium`（需 root）；或自行解包 Debian arm64 依赖到用户目录并
> 注入 `LD_LIBRARY_PATH`（验证脚本会自动复用 `/tmp/chrome-deps`）。

## 架构与关键保证

```
index.html                 冷屏骨架（仅主页容器 + 抽屉壳）
src/main.js                当日航班货邮总览；抽屉/页签；动态导入；window.CARGO 联查钩子
src/styles.css             深色值班监控台样式
src/shared/
  rng.js                   确定性 RNG、cyrb53 哈希、时间格式化
  flights.js               6 个当日航班（腹舱容量/已用/禁运开关初态）
  waybillData.js           32,000 运单流水 + 窄尖峰锚点生成器、时间窗/航班查询、总览聚合
  bucket.js                极值时间桶（min/max 完整身份保留）、安检桶、旧等距抽样与旧落点映射
  frameGuard.js            代际令牌：过期慢帧提交即拒
  station.js               ProjectionBus(序号单调/迟到丢弃)、ReviewRegistry(复核迭代+定稿序号)、
                           ReleaseLedger(只追加+深度冻结+哈希链)、decideRelease(独立审查)
  persistence.js           localStorage / 内存存储同构适配器
src/replay/
  ReplayConsole.js         回放组件：工具栏、双层 Canvas、DOM 游标浮签、总览地图、缩放、复核卡
  ScrubController.js       高频滑块：input→RAF 合并、松手取消在途帧并同步精确定格（无 DOM 依赖，可 Node 测）
  chartRenderer.js         底图极值包络栅格化 / 定格 overlay / 总览地图绘制
  bucketWorker.js          32k 分桶移出主线程（按代际回传，主线程 FrameGuard 裁决）
src/release/ReleaseTerminal.js  舱位放行端 UI 与全部审查/台账交互
server.mjs                 零依赖静态服务器（gzip、MIME、穿越防护）
scripts/verify-core.mjs    第一路联查
scripts/verify-browser.mjs 第二路联查（Playwright）
```

### 零漂移链路（唯一真相）

滑块是 `min=0 max=切片长度-1 step=1` 的整数序号控件：

```
range.value(整数序号 i) → 当前切片 slice[i]（全分辨率记录）
                        → DOM 游标 transform / 浮签 / 复核卡 / 放行交接载荷
```

拖动帧与松手定格走同一个 `ScrubController.paintNow`；`change`/松手时取消尚未执行的
RAF 合并帧并以控件最终值同步 `release(i)`。不存在抽样网格或二次吸附，
因此定格的运单号与毫秒时间戳与滑块最终位置逐字段一致（联查 300 个随机落点 + 5 次真实鼠标拖拽验证）。

### 极值保真

每个等时间桶单遍扫描并保留桶内最高/最低温记录的**完整引用**（seq/运单号/时间戳/温度）；
底图按桶内 min/max 的真实时间排序连成触达极值的包络迹线，越限极值点与全部植入尖峰
另绘精确坐标标记层。联查证明：全量桶全局极值与 32,000 条原始记录完全相等，
44/44 尖峰所在桶幅度 100% 保留；10 分钟拉近窗口内锚点 11/11 本身即桶极值。
对照旧法 720 点等距抽样：43/44 尖峰被削平（最猛 14.15℃ 显成约 5.9℃），
旧滑块落点相对指针最大错开 23 笔。

### 性能取舍

- **拖动路径**：主线程只做一次 O(1) 序号取记录 + 一个 `translate3d` + 浮签文本；
  Node 帧体基准 P95 ≈ 0.001ms，Chromium 内 480 真实帧环 P95 远低于 16ms 门槛。
- **换筛选/维度/刻度/缩放**：才重栅格化整张底图；32k/1000 桶分桶中位约 0.5ms，
  且在 Worker 中执行；结果带代际 id，乱序晚到一律丢弃，`onCommitted` 后游标按新坐标补位。
- **内存**：抽屉关闭即 `AbortController` 移除监听、取消 RAF、断开 ResizeObserver、
  `worker.terminate()`、清空挂载 DOM；八轮重开实例计数归零、堆涨幅 ≤ 14MB。

### 放行裁决与锁存

`decideRelease` 独立返回全部不通过原因：`REVIEW_MISSING / TEMP_REVIEW_HOLD /
DG_PROHIBITED / BELLY_EMPTY / BELLY_INSUFFICIENT`。投影总线只接受严格递增 seq，
迟到旧投影直接丢弃；签单成功即在最新配额上原子预留并产生下一 seq。
放行单 `RL20261211-0001…` 经 cyrb53 哈希链串联并 `deepFreeze`，
持久化到 localStorage；复核每升级一次生成新定稿序号并可签新单，历史单永不修改，
篡改持久化内容会被哈希链校验定位到具体单号。

## 包清单说明

版本库只保留源程序与包清单（`package.json` / `package-lock.json` / `.gitignore`）；
`node_modules/`、验证产物 `/tmp/cargo-verify` 与任何运行期数据均不入版本库。
