# 双向滑轨扫描的坐标折返与已截件交割

仓库提供本地演练的合成资料与 Node.js 22 资料检查入口。

## 资料协议

原条坐标用毫米，区间左闭右开。F 行程将读数 u 加上装夹原点，R 行程将读数 u 从装夹右端扣除。一次行程的所有同源读数共用一个装夹解释。物理截取以刀位及实体签收为准，行程读数是纹向和端面对位的证据。

样例以第 0 分钟为交班起点。`due` 是最迟领取时刻，`returnDue` 是最迟归还时刻。样例中配组单截止时，单件借用可能仍未归还。`manifest` 是具名清单，签发后外站按清单里的件号备包装。具名清单变更须引用旧版并有目的站确认。未具名预约给出可兑现的整组权利，不规定提前多少时间选择具体件号。现有包装定位块已经按 P、Q 准备，可以立即开工，改按 R 准备要等下一班，不影响整组交付截止。

`orders` 和 `events` 记录独立到达的申请和读头事实。`controls` 是附加输入条件，各自独立于主事件流。`pairs` 给出已人工核对的端面候选，是否同一装夹下可兑现仍须联合读数和占用判断。

## 启动资料检查

在项目目录依次运行以下命令。测试覆盖输入目录、可移植启动与格式错误。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

## 现场接口

参见 [现场模拟器接口](field-link.md)。两台设备各用独立的状态文件，各自的上报资料及沿用的下游单据字段位于 `inputs/`。`npm test` 包含模拟器回环测试。

---

# 展陈工房 Node 工作台（本任务新增）

在两台独立模拟台之上实现的业务工作台：前站 `saw`（刀台与反向测头，`wire=object`，动作 `cut`）与后站 `receiving`（收件与包装台，`wire=lines` NDJSON，动作 `confirm-manifest` / `hand-out` / `inspect-end`）各自有独立进程、状态文件、序号、回证键与请求号；工作台通过 HTTP 分别轮询，**不导入任何整理好的流水**。

## 一键演练（推荐）

```sh
npm run demo          # 等价 node scenario.mjs：自动起两台模拟台 + 故障代理 + 工作台，跑完 80 项断言
npm run demo:keep     # 保留临时状态目录与 scenario-report.json，便于复查
```

`scenario.mjs` 会真实提交并校验整条班次：

1. 启动两台 `field-sim`（随机端口、独立状态文件）与工作台；工作台启动即载入 `inputs/case.json` 几何/订单/控件与 `inputs/consumer.json` 的旧清单 `wrap-PQ r1 [P,Q]`。
2. 面板上报 `pass-1` 扫描；工作台按协议解码两个装夹解释（m1：`[12,17]→[10,5]` 命中 Q 端面 5；m2：`→[11,6]` 命中 R 端面 11），保留歧义。
3. 现场提交 P/Q 签领（`rec-P/rec-Q`，含同请求号与同凭据重复）；后站设备上报 R 接收 `rec-R`。
4. 独立料 `U1/U2`（`controls.independentPair`）走独立预约与兑现，验证证据按实体/料批隔离。
5. `frame` 未具名整组保证（t=10）：在 m1/m2 下都有可交的相邻对才受理；`show` 申请单件 P 借用（due 60 / returnDue 190），工作台经后站 `hand-out` 命令 + 面板 `display-P/take-P` 证实交接；P 借出后复核 frame 在截止 160 仍可由 `Q+R` 兑现——可替换承诺**不**锁定候选件。
6. `T` 补截：工作台经故障代理向刀台发 `cut T`（`cut-T-blade16`）→ 代理断网 → 面板直连刀台送达 `done-4/blade16` → 同步时 saw 不可达且 T 保持 `CUT_NOT_CONFIRMED` 不入池 → 恢复代理后接回**同一个命令**、同一条截取记录；T 已截实但无后站签收/补验，仍不进拼配池。
7. 余条 `[14,20]` 补扫 `pass-2`（证据只绑定该余条实体）；后站 `inspect-end R` + 面板 `done-4/face-R` 完成已签收件补验，确立 `[P,Q]`、`[Q,R]` 两种配法。
8. `crate` 预约绑定旧清单 r1 `[P,Q]`；在 `at=160` 试领返回 `409 CLAIM_BLOCKED`，阻挡链明确指向 **`show`（P 借用，190 才归还，晚于供件截止 160）**；`GET /blockers?orderId=crate` 同结论，尝试留痕。
9. 值班员签发换版清单 `wrap-PQ r2 [Q,R]`（引用 r1）→ 工作台向后站发 `confirm-manifest` → 面板 `wrap-change`（minute 38，对应 `controls.manifestAck`）回证 → r2 确认生效；`/packing/version-check?revision=1` 显示已换版；`/manifests/wrap-PQ/history` 保留 r1 原列表、`rec-P/rec-Q` 旧签收与被挡尝试。
10. crate 按 r2 在 160 兑现 `Q+R` 并提交 `sign-crate-Q/R` 签领。
11. **重启工作台（同一状态目录、同一端口）**，重传 `pass`、`done-4`、`place`、`display-P` 与重复 `rec-P`、重复设备命令：原始流水保留重传行，但业务凭据去重，`rec-P/rec-R/take-P/blade16` 均无重复供给；Q/R 仍归 crate、P 仍在 show 借用期。
12. 现场提交 `reject-R` 补验（`controls.invalidatePair`，m2/QR）：`m2:Q+R` 配法置 `rejected`，m2 装夹解释退出“仍成立解释”；复核待兑现的 `frame`：仅存 m1 下 PQ 被 `show` 挡、QR 被已签收兑现的 `crate` 挡 → claim 返回完整阻挡链；值班员做带审计的 `hold` 处置。已交接的 P/Q/R 与已确认 r2 清单**不被补验推翻回滚**（交接与清单版本各按各的规则）。

最终输出 `演练断言：80/80 通过`，退出码 0；`--keep` 时报告在临时目录 `scenario-report.json`。

## 手工启动

```sh
# 两台独立设备（状态文件各自独立；端口省略打印回环地址）
node field-sim.mjs inputs/station-a.json /tmp/station-a.json   # 记录输出的 url
node field-sim.mjs inputs/station-b.json /tmp/station-b.json   # 记录输出的 url

# 工作台（默认端口 8787；可用位置参数 [stateDir] [port] 或环境变量）
SAW_URL=http://127.0.0.1:<a端口> RECEIVING_URL=http://127.0.0.1:<b端口> \
  node workbench.mjs .runtime/workbench 8787
# 浏览器打开 http://127.0.0.1:8787/ 看值班台看板（自动刷新）
```

测试：`npm test` 会运行资料检查、模拟器回环、`workbench.test.mjs`（领域规则 + 双设备 HTTP 集成 + 断网补截 + 重启换代 + 清单不可变）与 `scenario.test.mjs`（完整剧本回归）。

## 工作台 HTTP 接口（JSON）

| 方法与路径 | 作用 |
| --- | --- |
| `GET /health`、`GET /case`、`GET /clock`、`POST /clock {minute}` | 健康、内置资料、营业时钟 |
| `POST /sync`、`POST /sync/:source` | 立即轮询设备（分页、boot 409 换代重置、NDJSON/object 两种线格式） |
| `GET /devices` | 两设备 source/role/wire/boot/游标/可达性/已接受命令 |
| `GET /ledger/events?source=` | 设备原始事件（含重传新行，按 device+boot+seq 留痕） |
| `GET /evidence` | 归一化证据：扫描/截取/签收/补验/交接/清单确认 + 配法推翻记录 |
| `GET /availability?at=&stock=` | 当下可交件与不可交件及阻挡原因、全部配法状态 |
| `GET /pieces?at=`、`GET /pairings?at=` | 单件交付视图（含阻挡链）；装夹×候选对配法表（读数贴合度/证据/占用/推翻） |
| `GET /blockers?orderId=&piece=&at=` | **回答“哪项承诺挡住领取”**：承诺 id、代码、凭据、归还时刻与完整链 |
| `GET /orders`、`POST /orders`、`GET /orders/:id?at=` | 预约（`id` 可用 case 中的 frame/show/crate，字段缺省从 case 模板补） |
| `POST /orders/:id/claim` | 领取/兑现闸门：未具名单可传 `pieceIds+mount` 或由系统选可行对；具名清单按当前有效版本整表核对；失败 409 `CLAIM_BLOCKED` 并留尝试记录；成功单调消耗供给 |
| `POST /orders/:id/hand-out` | 向后站发 `hand-out` 设备命令（物理交接以面板回证为准） |
| `POST /orders/:id/disposition` | 值班员处置待兑现预约：`cancel` / `replan{newDue}` / `hold`（带 note，审计） |
| `POST /receipts` | 现场签领 `{stock,piece,proof,requestId}`；按 requestId 与 `(stock,piece,proof)` 双重幂等 |
| `POST /field-facts`（别名 `/inspections`） | 现场新补验/扫描/截取事实；`verdict:"reject"` + `mount/pair/witness` 触发配法推翻 |
| `POST /cuts` | 向 saw 发 `cut` 命令并登记 `command-accepted` 截取账（回条同步后升级 confirmed） |
| `POST /inspection-actions` | 向后站发 `inspect-end` 命令 |
| `POST /manifests` | 签发/登记清单版本，**继续接受 consumer 原字段** `{manifestId,revision,stock,pieceIds}`；同版本不可改，新版本号递增并引用 `revises`；r>1 初始 `pending-ack` |
| `POST /manifests/:id/request-ack` | 向后站发 `confirm-manifest`；设备 `packingAcceptedChange` 同步后版本 `confirmed` 并成为当前有效 |
| `GET /manifests`、`GET /manifests/:id`、`GET /manifests/:id/history` | 版本、不可变历史、关联旧签收与领取尝试、确认回证 |
| `GET /packing/current`、`GET /packing/version-check?revision=` | 包装台沿用的 readback 原字段；核对当前清单是否已换版 |
| `POST /devices/:source/commands` | 通用设备命令代理（幂等请求号透传） |
| `GET /attempts`、`GET /audit?limit=` | 领取尝试与全量审计 |

## 核心业务规则

- **装夹解释**：`x_F = mount[0] + u`，`x_R = mount[1] - u`；一趟扫描的全部读数共用一个解释。`pass-1` 的 `mountCandidates=[m1,m2]` 与数据中相差 1 mm 的两个零点构成歧义，工作台同时保留两套映射与端面偏差，不擅自定零点；补验/控件（`reject-R`）按证据推翻具体 `(mount,pair)` 并使该装夹解释退出“仍成立解释”。
- **同装夹相邻**：每组拼件必须在同一装夹解释下、由人工端面候选（`case.pairs`）+ 读数贴合 + 补验证据 + 当前占用联合判定；`case.pairs` 的 `[P,Q]`、`[Q,R]` 即样例的两种配法。
- **证据实体边界**：`pass-2/inFixture=[14,20]` 只证明台上余条；`face-R`/`reject-R` 只作用于 R；`independentPair` 的 U 料在独立 `stock` 下记账，任何配法/占用查询都按 stock 隔离。
- **保证与占用分离**：未具名整组保证只承诺“每个仍成立解释下至少一对可交”，不锁定具体件；因此 P 仍可被 show 单件借用。领取（claim）才产生单调的分配消耗；借用在 `at < returnDue` 期间构成 `LOAN_OUT` 阻挡。
- **清单版本合同**：同一 `manifestId` 的版本只增不改；换件必须经收件方设备确认；未确认的新版本不改变包装使用的当前列表；旧版本与其件号、旧签收、被挡尝试永久可查。
- **重启与重放安全**：工作台状态原子落盘（`workbench-state.json` + rename）；客户端 `requestId` 幂等；设备事件按 `(device,boot,seq)` 去原始重，业务证据按 `pass/proof/witness/manifest+revision/take-P` 去重；设备重启 409 后游标换 boot 重置。重传/重复确认只会增加原始流水与 `retransmissions`，绝不恢复已消耗供给。
- **未证实保守原则**：设备命令 `accepted` 而回条未观察时，对应截取保持未证实并挡在可选范围外；断网恢复后按同一命令 id 对账，不新建业务实体。

## 代码结构

- `workbench.mjs` — 启动入口（状态目录、端口、设备 URL 环境变量）。
- `lib/domain.mjs` — 纯领域规则：坐标解码、配法评估、单件交付/阻挡、承诺保证、值班总览。
- `lib/store.mjs` — 持久化账本、幂等、审计、设备事件归一化、全部业务状态机。
- `lib/device-client.mjs` — 两台模拟台的 HTTP 客户端与同步（object/NDJSON、分页、boot 换代）。
- `lib/server.mjs` — HTTP API 与值班看板（零依赖，Node 内置 `http`）。
- `lib/fault-proxy.mjs` — 可切换断网的转发代理（演练网络中断）。
- `scenario.mjs` — 端到端剧本 + 80 项断言（也被 `scenario.test.mjs` 回归调用）。
- `workbench.test.mjs`、`scenario.test.mjs` — `npm test` 覆盖。

