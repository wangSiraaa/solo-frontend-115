# 核电厂房多专业切片阅图端 + 施工签批后端

单机自托管（single-binary, zero-runtime-dependency）的核电站厂房多专业切片阅图端，
以及一体化的施工签批后端。仓库里只有手写代码与包清单 —— 所有切片在进程拉起后由确定
性算法即时生成，**不落任何构建物 / 缓存 / 生成图到磁盘**。

```
server/   零依赖 Node HTTP 服务：确定性切片栅格 + PNG 编码 + 签批域模型
public/   阅图前端（原生 Canvas，无框架、无打包步骤）
test/     backend（node:test）/ http（真实 HTTP）/ browser（真实 Chromium 验收）
scripts/  可选：浏览器验收环境自检（缺失共享库时给出指引）
```

## 快速开始

```bash
node server/index.js          # 默认 http://127.0.0.1:3000
# 或
PORT=8080 node server/index.js
```

打开首页即可看到**厂房标高导航表**；选中标高后前端才异步拉取该区的三专业合成切片包
（首包），随后拉取高分辨率分块瓦片并在 Canvas 上合成。

### 运行测试

```bash
node test/run-all.mjs         # 依次跑 backend + http + browser
# 或拆分：
node --test test/backend.test.mjs
node --test test/http.test.mjs
node --test test/browser.test.mjs   # 需要 Chromium，见下
```

`backend` / `http` 无需任何依赖。`browser` 需要一个 Chromium 可执行文件：

```bash
npm i -D playwright && npx playwright install chromium   # 常规机器
node scripts/setup-browser.mjs                           # 若裁剪容器缺共享库，按提示处理
CHROME_BIN=/path/to/chrome node --test test/browser.test.mjs
```

> 极简容器（无 root、arm64、缺 `libnss3` 等）可把依赖库下载解包到临时 sysroot，
> 仅设置 `LD_LIBRARY_PATH` 后运行；这些操作**全部发生在仓库之外**，不会污染工程目录。

## 设计要点

### 阅图：两套引擎，同一画布

前端内置两套渲染引擎，便于在真实浏览器里**复现旧缺陷、验证修复**：

| | 旧看图器 `legacy` | 修复版 `safe` |
|---|---|---|
| 切区时在途请求 | 不截断，任由其完成 | `AbortController` 立即中止 |
| 过期回调 | 无代次概念，迟到即叠印（**反盖**） | 单调 **generation** 过滤，过期即丢弃并 `ImageBitmap.close()` |
| 画布合成 | 不清屏，旧像素保留 | 每帧从干净背景重绘，仅画当前区 |
| 离屏/解码缓冲 | 只增不减（**内存膨胀**） | 退出即释放；定容热池 + 瞬态缓冲硬上限 |

在页面「诊断 / 缺陷复演」面板可切换引擎、策略与模拟延迟，HUD 实时显示：
解码池大小、离屏缓冲数、丢弃过期数、中止数、帧 p90、首包大小。

**跳区两种稳妥打法**（页面内可切）：

- **切即毁清 `destroy`**：切区瞬间中止在途请求并清空已解码池，跨区绝不串画、内存平直，
  代价是邻层互参需重新拉取。
- **定容热池 `hot-pool`**（默认）：保留至多 `HOT_POOL_MAX_AREAS` 个区、`HOT_POOL_MAX_TILES`
  张已解码瓦片的 LRU 池，邻层互参近乎即时；严格按上限淘汰并配合代次过滤，杜绝显存越界
  与旧画回写。

**正确性不变量**：任何时刻停手后，画布像素与勾选框状态都精确等于「最终落脚区 × 最终
图层可见集」。过期回调绝不落画。

### 算法生成的切片

`server/raster.js` 是纯函数：`(areaIdx, layerIdx) → RGBA`。每个专业层绘制各自的结构内容
（土建=墙体/柱/分区，管线=正交管系/阀门，暖通=风管/风口），并在**各自的探针方块**内绘制
一枚不透明白色登记块。三层探针互不重叠，故任意一层只在自己的探针处贡献实色 —— 这让
「当前画布到底属于哪个区、哪几层可见」可被像素级精确校验。

分块 256×256、共 3×2 块/区；`GET /api/tiles/:area/:layer/:x/:y.png`。首包为
`GET /api/areas/:id/bundle`，内含三专业 192×128 预览（每层独立 PNG，便于显隐精确合成），
服务端强制 ≤ **120 KB**（实测约 2.5 KB）。

### 施工签批后端

`server/signoff.js`（纯域模型）+ HTTP 封装。规则：

- 提交需 `areaId` + `图号` + `签章` + `审校代号`；缺一即驳回。
- **辐射安全停工红牌**挂起 → 驳回；**当日质保名额**耗尽 → 驳回。
- 无红牌且名额宽裕的常规岛汽机房照常放行。
- 图纸换版（`POST /api/admin/revise`）后同标高可**续签**新施工单。
- **旧签批永远锁死只读**：记录对象 `Object.freeze`，内容经 SHA-256 固化，`verify` 可校验未被
  篡改；换版只移动「当前生效」指针，绝不改写历史记录。

主要接口：

```
GET  /api/nav                         标高导航 + 区域状态 + 图层
GET  /api/areas/:id/bundle            首包（≤120KB，三专业预览）
GET  /api/tiles/:area/:layer/x/y.png  高分辨率瓦片
POST /api/signoff/submit              提交签批
GET  /api/signoff[?areaId=]           列出签批
GET  /api/signoff/verify?id=          校验记录哈希完整性
POST /api/admin/redcard|quota|revise  现场管控（红牌 / 名额 / 换版）
POST /api/debug/latency               模拟某区切片解码延迟（复演缺陷用）
```

## 验收映射（`test/browser.test.mjs`）

- **A1** 真实 Chromium 复演：慢旧层在切区后迟到并**反盖**新区。
- **A2** 旧看图器离屏/解码缓冲随翻区**只增不减**。
- **B1b** 同样慢旧层迟到，修复版**零反盖**（与 A1 对照）。
- **B1** 连切八处标高，最终画面三专业探针**精确对应落脚区**。
- **B2** 三路图层开关**精准响应**；离屏缓冲数量严守上限（`MAX_OFFSCREEN_BUFFERS`）。
- **B3** 高频切区 + 拨动图层，停手后**画面与勾选状态严丝合缝**。
- **B4** 首包 **≤120 KB**；连续翻区八趟清理后**堆增幅 ≤15 MB**；合图绘帧 **p90 ≤24 ms**。

后端 `test/backend.test.mjs` + `test/http.test.mjs` 覆盖：换版续签、过期底稿滞读驳回、
红牌挡单、名额清零、邻区顺利过批，以及**初代签批单原封未动**（哈希不变、对象冻结）。
