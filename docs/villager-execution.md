# Villager 新档执行记录

## 01 固定合并输入

候选分支为 `villager/new-save-261130.2`。原工作树仍在 `cfaddbb`。开始时暂存区为空，工作区有七个已改文件、已删的 `ROADMAP.md`、未跟踪的 `villager-roadmap.md`。原工作树继续保留这三类状态。七个文件另存为同级目录的 `villager-local-cfaddbb.patch`，候选提交 `c5e8be1` 也完整保存它们。

| 输入 | 候选合并提交 | 冲突处理 |
|---|---|---|
| 公共基线 `b3d9de3`、本地 `cfaddbb` | 起点 | 两者均是候选 HEAD 的祖先 |
| #40 `8be07a8`，包含 #39 `fa08601` | `8b2578b` | Dashboard `app.js` 保留只读 Bot Market，`view-industry.js` 采用上游队列。AgentMission 采用上游兜底，保留区域筛选。CorpMix 采用 Standing Orders。Operation 保留无矿枪指挥舰和矿石异常点护航，合入月矿能力，由部署开关控制。TradeRun 同时保留资金已托管的买单套利和上游合同交付。防卫测试合并两侧依赖桩。清单合并双方原版校验值，发布包在步骤 02 重建。 |
| #41 `f5f607e` | `48606d6` | 合入 GameStore/SQLite 性能改动，刷新清单 |
| #42 `1405163` | `b226e77` | Bootstrap 保留上游成就开关，加入停止和退出控制。DurableScheduler 采用 #42 的队列配置及默认 2048。 |
| #43 `a12c300` | `98e0c03` | HomeBase 保留回 HQ 和经营区规则，采用零克隆角色读取。清单合并并刷新。 |
| #44 `539aa55` | `483f36f` | AgentMission 合并两侧测试接口，BrainBridge 保留上游名称处理和零克隆读取。FleetCommand 合并合同护航、锁定和战斗模式。Gang 保留 raid 生命周期，并补撤退收尾。LiveBudget 采用 #44 配置。Operation 保留模拟月矿产物记账并采用持久化提交。Provisioning 保留混编接口和测试入口。清单合并并刷新。 |

使用 `git merge-base --is-ancestor <SHA> HEAD` 核对上述九个输入和本地快照，均返回 0。Director 的派工、防卫和空值修复，Economy 的库存逻辑，IndustryCycle 的单一 `peekCycle`，Operation 的指挥舰路径，TradeRun 的套利与运送，milestone-4a 测试及两种安装包的 manifest 均在候选树继续核对。

## 02 公共默认、候选安装与市场底库

- `13461d0` 恢复六专精、工业／采集／建筑默认值、PI 默认周期以及注射器 3.5 亿 ISK 钱包底线。移除 Forge 旧档迁移、API、测试和包装条目。Villager 环境单独放在 `deploy/villager.env`。
- 普通安装器在独立解包目录 `villager-stock-install-261130.2` 通过 dry-run、安装和 `python verify.py`。318/318 被管理文件与清单一致。第一次隔离启动镜像基于 `13461d0`。后续源码提交需要重建镜像才能在游戏进程中读回。
- 用安装版 Node v26.13.1 运行 13 个合并重点测试文件，94 通过。覆盖 manifest、v4 交付 flag 62、交易合同、月矿关闭开关、任务、SQLite、调度和 LiveBudget。
- 一次性 Docker 卷 `evejs-villager-candidate-261130-2-data` 用 SDE 3724492 和匹配的客户端记录重建，未复制已有游戏档。官方 `market-tools rebuild v4` 在该卷生成 548,250 条 NPC 种子订单，快照发布于 2026-12-03 13:50:48 UTC，市场健康。
- 独立网络内游戏的 MachoNet/gateway 健康检查通过。Dashboard 只读市场和 Industry 目录返回 HTTP 200，Industry 目录有 18 类。无人名册时的启动与读取已实测，尚无自动接单成交、配装上线和补弹的游戏内结果。

## 02a 配装梯队

- `4ad1820` 重建两个安装包。用 Node v26.13.1 在更新后的候选镜像运行 `EVEJS_ROOT=/app node --test --test-timeout=35000 --test-force-exit --test-concurrency=6 tests/*.test.cjs`，572 项中 571 通过、1 跳过。另有 manifest、配装、JobHull、战术的 16 项验证全部通过。

- 原有 20 套战斗和 3 套采矿母版逐 ID 重新生成，数据中的其余字段一致。以 SDE 的 `types.jsonl` 连续两次生成，SHA-256 均为 `1a54e3791cb2bf5b1e5ed74faab72c3c8ad7a15f4fd827d39541717ca72586b4`。
- 安全任务沿用上游对应梯队的难度、敌群和波次门槛，使用同一选点判断验证护卫拒绝、战巡接受。已登舰的审核装使用实际槽位和同族替代件匹配。移除无调用的 `teachPrerequisites`。
- Porpoise 和 Iteron Mark V 已纳入审核母版并通过下述实船验收。其余舰种与 Villager 的 FitALL 自动选装限制仍待实施。

### 开局两舰实船验收

- 使用 `deploy/fits/porpoise.eft` 与 `deploy/fits/iteron-mark-v.eft`。Porpoise 按附表 B，Iteron 采用现有 T1 工业舰低／中槽方案，追加 3 枚 Medium Cargohold Optimization I。两舰都经 `startSeededShipUpgrade` 从角色机库登舰，使用游戏装配、上线和库存权威入口。
- Porpoise（42244）13 件模块全部在线。CPU 418/437.5 tf，PG 396/525 MW，校准 225/400。实读无人机舱为 5 架 Mining Drone I 和 5 架 Vespa I，燃料舱旗标 133 确认是 12,000 重水。29／30 号槽的弹药分别为 42830／90733，各装了 300 发，其余仍在普通货舱。修正旧无矿枪门槛后，正常 `startMining` 派工，实飞至 Airaken 矿带 40011652，五架采矿无人机接受采矿指令并收回，再独立放出五架 Vespa。两门脉冲、核心和压缩机的原生激活均返回 1；首轮读回重水 11,830，两门脉冲各剩 299 发。完整采矿产物、加成倍率、压缩批次和护航联动留在后续矿队验收。
- Iteron Mark V（657）识别为运输，12 件模块全部在线。CPU 106/337.5 tf，PG 43.5/106.25 MW，校准 300/400。通过正常 `startHaul` 实际离站、跃迁、靠站，将 400 Tritanium 从 Airaken 60000529 运到 60002362；任务和目的站机库各读回 400。重启后两艘装配均重新识别到同一审核母版。回归覆盖 Iteron 已装改装件时不重复报缺。
- 证据保存在与工作树同级的 `villager-02a-validation.log`，一次性角色用隔离档原生名册重置清理，2 名测试角色删除、0 失败，名册读回 0。正式实例未参与。

## 03 部署配置读回

配置字段通过 Compose 展开。Dashboard 服务端读回目标／上限 280、最大在线 500、实时预算 280、PI 关闭且殖民上限为 0、GM 辅助关闭、旗舰关闭、联盟模式 0。Roster 读回 0，自动补员和雇佣关闭。对隔离档调用 WorldSeed 返回 HTTP 400 和明确关闭消息。月矿选点、采集、钻机开关及贸易协议改盟分开控制。以 `4ad1820` 重新安装并重启相同隔离卷后，游戏与市场健康检查仍通过，Dashboard summary、market、industry-catalog、settings 均为 HTTP 200。名册仍为 0、目标仍是 280、雇佣关闭。500/280 是测试起始值，待步骤 14 实测后定部署值。

## 04 固定名册建档与重启验收

- 在隔离卷 `evejs-villager-candidate-261130-2-data` 用 `tools/playerbots/apply-villager-roster.cjs` 将固定名册写入 EveJS。持久化读回 4 盟、14 团、280 名固定 bot。四盟依次为 63／75／71／71 人。逐个核对 Stash ID、角色名、角色 ID、军团、联盟、军团成员记录和头像。
- Villager9（140000007）以普通玩家角色担任 Blacked CEO。Blacked 共 19 人，含 18 名固定 bot。14 团的 CEO 和 NPC 行政 HQ 均已读回。各团使用名册首位 bot 作为指挥舰矿工，其余 13 团也由该 bot 担任 CEO。岗位按现有 CorpOrders 配比，280 人中分配 113 名工业、53 名安保、48 名主权、66 名贸易，行星开发为 0。盟主团依次为 Blacked、NRX-Studio、Lubed、Nympho。
- 已安装 12 枚军团图标和 4 枚联盟图标，重启后按 6 个尺寸逐文件核对内容。待补 Angelo Godshack、Holed。客户端内军团徽标显示留待客户端验收。
- 使用相同隔离卷重启游戏后，在通过 MachoNet 和 gateway 健康检查的进程中重新运行同一初始化入口。两次逐人读回的指纹均为 `82a16ede7bc8561304ca6f6cc76f7bcf1fd03f0ff27ec98bae99f4b29bda6c05`。重跑新增账户、角色、军团、联盟、归属变更和图标写入均为 0。同级目录 `villager-04-verified.json` 保存明细。混编与跨日出勤时的名册稳定性留待实际矿队运行时验收。
- 恢复原隔离游戏和 Dashboard 容器后，名册 API 返回同样的 280 个角色 ID，目标仍是 280，自动补员关闭。临时验收容器、日志和输入副本已清理，本步未创建备份卷或回滚镜像。

- 头像目录的组 ID 和人数符合方案 B，280 个 `stashId` 均唯一。已有明确总部的 Inaya、Maila、Uemon 在 The Forge，FDZ4-A 在 Geminate，均有可租办公室的 NPC 站。Oijanen 在 The Forge，但没有 NPC 站。用户已选一跳外的 Airaken VI - Moon 3 - Hyasyoda Corporation Mineral Reserve（60000529）作为 Blacked 行政 HQ。Keepstar 仍在 Oijanen，Sotiyo 仍在 Geminate 的 BWF-ZZ。

## 05 玩家技能、建筑与区域策略

- 通过 `tools/playerbots/apply-villager-player-base.cjs` 从权威 JSON 将 195 项技能按 typeID、等级、精确 SP 写入 Villager9（140000007）。合计 105,884,728 SP。来源角色 140000005 仅供追溯。原生训练字段已核对，训练队列为空且未激活。
- Blacked（98000003）名下有 Oijanen Keepstar（1030000000000，35834）和 BWF-ZZ Sotiyo（1030000000001，35827）。行政 HQ 读回 Airaken 60000529，距 Oijanen 一跳。按原生建站落点规则安放并通过正常游戏启动读回。
- 使用 Lubed 的外团驾驶员调用原生停靠与服务权限入口。两站均验证默认拒绝、独立允许停靠和装配、独立允许办公室业务三种结果。临时访问组已删除，控制权交回 Blacked 的默认 profile。上游 caretaker 可选出维护人，实际服务模块、燃料续航和库存仍由后续步骤验收。
- 自动经营区在 The Forge 和 Geminate。Oijanen 与 BWF-ZZ 对外团限制设立基地，服务访问按建筑 profile。通过原生市场买单入口确认隔离档 bot 不能在 Amarr 下单。以真实宇宙数据找到三条邻域缺矿往返路径；这些路径均进入低安或零安。当前高安作业设置下尚无域外真实采矿和回仓记录。
- 重启版候选镜像 `evejs-local:villager-candidate-05` 读回相同的技能及两座建筑 ID，重跑技能与建筑写入为 0。路由、军团、市场与建筑重点回归 35 项通过。明细在同级目录 `villager-05-verified.json`。临时输入及验收容器已清理。

## 06 吉他补种与市场成交验收

- 沿用原 v4 Iron Man 底库。以 2026-12-03 13:41:26 UTC 的 v2 格式快照及静态原图基准价，在 Jita 4-4 按 `villager-06-jita-plan.json` 写入 2,237 个有价品种。2,001 个为无限库存，236 个为浅库存。浅库存按矿物每种 100,000、弹药每种 10,000、无人机每种 100 起步。跳过缺价原图 21854 与 33067；注射器只有补种卖单。
- `tools/playerbots/Dockerfile.villager-market` 用 261130.2 的原生市场服务源构建候选镜像。仅明确登记的无限卖单跳过扣量，仍记录成交和幂等回执。有限卖单继续走原有扣量和汇总路径。Rust 的有限与无限成交回执测试均通过。
- 使用隔离档角色 140000022，经游戏正常即时买入入口实购 37 单位 Tritanium 和 3 单位 Bacteria。以 1,346.22 ISK 的一次性验证资金支付两笔成交，余额从 0 开始并回到 0。吉他机库和两笔钱包成交记录均可持久化读回。
- 重启市场及游戏后重跑同一补种清单，写入 0 项。Tritanium 仍为 99,963，Bacteria 仍为 2,147,483,647。80,288 条原 v4 回购、计划外卖单及原玩家订单表的校验值一致。隔离档原玩家订单为 0，另外通过带既有玩家单和 NPC 回购的回归样本验证保留行为。明细在同级目录 `villager-06-verified.json`。临时容器、脚本与日志已经清理。

## 07 调整 HQ 与发放开局资产

- 按 `deploy/villager-headquarters.json` 更新行政 HQ。10 团迁址，211 个固定成员的作业驻地更新。Deeper、Giorgio Grandi、NRX-Studio、Swallowed 的缩写分别为 DEEP、GIO、NRX、SW。14 团均读回所指定星系内的 NPC 站点。步骤 04 的原始建档报告保留供查阅。
- `tools/playerbots/apply-villager-starter-assets.cjs` 为 14 团各写入一笔 10 亿 ISK 的军团钱包流水，合计 140 亿 ISK。个人开局补款与贸易员额外补款在 Villager 关闭。每团一名固定驾驶员获配 Porpoise，其余为 99 艘 Venture、101 艘 Drake、66 艘 Iteron Mark V。通过游戏的登舰与装配入口上线，按舰逐槽、逐技能核验。重跑资金和舰船套件新增均为 0，重启读回 280 个舰船 ID。
- 初次出勤发现候选树缺少原有 PvE 模块控制、目标交战与无人机回收函数。已从本地上游实现恢复这些调用，再以更新的候选镜像复验。
- Airaken 普通矿带 40011652 的 Venture 首轮采到 483 Veldspar。Porpoise 两门脉冲、核心和压缩机的原生激活均返回 1，读回重水 11,830、两种已装填弹药各 299 发。返航被反跃迁拦住后用隔离档的原生停靠迁移安全收回。Iteron 实运 40 Tritanium 到 60002362；测试衍生的挂单已撤销，货样已清理，Drake 弹药已装回。详见同级目录 `villager-07-verified.json`。

最新安装包和 manifest 重新生成。Node v26.13.1 全套回归 574 项，573 通过、1 跳过。合并记录、当前候选卷、实船证据和固定名单计划继续保留。已清理旧测试容器，重复的两份候选安装备份已移入回收站。

## 08 税收、分红与 Blacked 权限

- 隔离档 14 团、280 人读回原生 50% 军团税。两笔 100 万 ISK 的测试分别经原生赏金及任务奖励服务结算，每笔个人与军团各得 50 万 ISK。复跑新增入账 0。任务使用测试奖励记录进入实际结算服务。
- 13 个自治团按 4 小时结算。主钱包保留 10 亿 ISK，并扣除已承诺的待付费用。安装已扣款的工单和市场已托管资金直接反映在钱包余额里。Deeper 在 16 亿 ISK 余额、2 亿 ISK 待付的样本中实付 4 亿 ISK 给 22 名固定成员，钱包剩 12 亿 ISK。同一期再次结算新增 0，余额恰好为 10 亿 ISK 时新增 0。另一笔 2 分 ISK 的测试在一笔已扣款未入账时中断，重跑补齐该笔入账并保住 10 亿 ISK。
- Blacked 关闭额外营业上缴和自动分红。玩家控制工单和库存处置，工人使用玩家授权的工业分部执行队列。无权限时实测安装被拒绝，授权后在 Airaken VIII 工厂通过实际产业服务安装和交付 100 发 Tungsten Charge S，工单 ID 970000000000000。隔离测试将已安装工单直接标记就绪以验收交付。旁边分部的 33 单位 Veldspar 保持原库存。
- 测试使用临时工厂办公室及分部权限，验收后撤销并恢复测试钱款。行政 HQ 仍为 Airaken 60000529。该站无制造服务，正式工单待 Villager9 选择作业站并配置办公室及权限。重启后读回 14 团税率、两笔分红回执及已交付工单。Windows 本机 Dashboard 首页及摘要接口均返回 HTTP 200。证据见同级目录 `villager-08-verified.json`。以候选镜像运行全套回归，576 项中 575 通过、1 跳过。

## 09 统一挂单与运输结算

- Villager 的市场入口只接受自治团机器人的军团挂单。个人钱包可即时购买，未成交余量留空。Blacked 自动市场操作受玩家托管限制，玩家本人仍可用原生市场。新军团买单使用团钱包托管，卖单从有权限的军团机库托管实物。贸易员优先运输军团现货到已有资金的买单，销售净额留在团库。
- 13 个自治团在现行行政 HQ 均有办公室。用原生租赁为其中 10 团补齐办公室，每团 10,000 ISK，合计 100,000 ISK。保留各团现有办公室。
- 买单 3 由 Giorgio Grandi 托管购买 10 件。Deeper 的 Iteron Mark V 在 Maila 装入 4 发 Tungsten Charge S，重启后按持久化运单恢复，通过原生停靠迁移抵达 Urlen 并成交。成交额 4,800 ISK，销售税 360 ISK，卖方团库实收 4,440 ISK。买方收到 4 件至 Corporation Deliveries 的 flag 62，随后按库存回执归入贸易分部。余量 6 件撤销，退款 7,200 ISK，买方合计支出 5,157.30 ISK，其中手续费 357.30 ISK。
- 卖单 4 来自 Deeper 军团机库。Blacked 驾驶员从个人钱包限价即时买 3 件 Damage Control II，实际成交 2 件，个人支出 200 万 ISK，军团支出 0，余量没有生成挂单。原生入口拒绝了机器人个人买卖挂单及 Blacked 自动军团买单。两条历史个人单均已撤销，原始订单流水保留。测试货物与测试资金已清理。
- 重启读回两笔新订单和 13 个办公室，游戏健康检查通过。Dashboard 首页和摘要接口均返回 HTTP 200。以候选镜像运行全套回归，577 项中 576 通过、1 跳过。订单、钱包流水和库存证据见同级目录 `villager-09-verified.json`。

## 10 按需求排产、采购、配发和回收

- 自治团排产和配发共用军团库存。报价考虑到站运费，允许加价按工单锁定，Dashboard 的 Stock decisions 显示采购和制造数量。Drake、Hobgoblin I 与 Tungsten Charge S 的全量低价、部分低价及缺货样本均跑过同一排产入口，重排保留已承诺的采购份额。Blacked 继续仅使用玩家队列。
- NRX 团库在 Urlen 实购一张 Tungsten Charge S BPO，花费 30,000 ISK。到 Itamo 后归入工业分部，同一原图完成两张原生工单，共交付 200 发。Hobgoblin II 使用与掉落复制品同样的原生状态，真实交付一轮后 BPC 从 2 次变成 1 次。测试通过原生停靠迁移及工单就绪入口缩短时间。
- 隔离档测试了 Venture 与旧装回库、再次发给另一驾驶员。补给样本实际发放无人机、弹药、两种脉冲弹药及重水，个人钱包零支出。战斗出勤中的损失补给留待继续观察。Deeper 与 Giorgio Grandi 的现任 HQ 无制造服务，当前走采购路径，行政 HQ 沿用原站。
- 重启读回三张已交付工单和一笔 BPO 交易。测试货物、临时技能与测试款均已清理。验收明细见同级目录 `villager-10-verified.json`。

## 11 军团储备与处置

- 自治团按工单交付吞吐提高目标，从 100 个矿篮和一倍打捞件升至 1,000 个矿篮和十倍打捞件。已占用物料和至少一份装备留库；低现金时只放行未占用库存。原生卖单为 1 天，重挂从实际退回库存取量，按外部最低卖价下调 5%。处置报价比较销售税、费用及精炼净值。Blacked 库存由玩家管理。
- 以 Tritanium 回放四组估值。无成交、仅 NPC 成交、仅同团成交均使用 2026-12-03 的 v2 快照，单价 7.92 ISK。三笔有效外团样本的加权中位数为 6 ISK。对同一原生精炼报价验证了售价高低两侧。实际跨日部分成交及重挂还需要观察。

## 12 Porpoise 矿队与原生精炼

- Olo 隔离验收使用驻点迁移让两艘实船到同一矿带。Venture 以原生库存接口把注入的 500 单位 Veldspar 移到 Porpoise 的 155 舰队舱。Porpoise 激活核心、两门脉冲和压缩机，放出 5 架 Mining Drone I。500 单位 Compressed Veldspar 转入 134 矿舱后实际归入 Blacked Raw 的 284 号办公室，货物所有权变为军团。重放卸货未新增库存。此次停靠沿用原生驻点迁移。
- Blacked Raw 另一批次用 Olo 的真实设施精炼了 600 单位 Veldspar，产出 1,200 Tritanium，团钱包扣 120 ISK。重复调用读同一回执，余矿、产出和扣款均无重复变化。仓库货样已清理，回执重启可读。两次完整自主出勤、遇敌切换与返回、两处设施的同批料实炼以及采矿至补船仍待验收。

## 13 建筑、燃料与工业页

- 自治团沿用现货完整建筑包路径。现货缺失时排入原生制造队列，由军团仓库发放已备齐的建筑与核心。续燃料优先读取军团库存，并按在线服务实际耗用形成需求。自治工业可执行有原生掉落 BPC 的 T2 配方，采购反应中间品。部署关闭月矿派工。
- 已从原生蓝图读取四种燃料块的配方。在隔离档向 Holed 的总部仓库注入 10 单位 White Glaze，实炼出 2,070 Nitrogen Isotopes，实际调拨其中 450 单位到工业分部，用一张一次性测试 BPC 完成工单 970000000000004，交付 40 个 Nitrogen Fuel Block。其余物料为测试库存，入单、扣料与交付走原生工业服务，测试用就绪入口缩短了等待时间。实地采冰、送达实际建筑续航和自治建筑建造上线还需要实测。
- Industry 页显示团库库存、目标、在途和缺口、承诺现金、生产队列和单项加价。Tiny 4K 的 Heavy Water 样本显示目标及缺口均为 2,400，现货和在途均为零。Blacked 的接口读回玩家管理标记。

## 14 隔离运行与重启检查

- 从 Dashboard 依次设定 70、140、280 的玩家视野外在线预算，每档取三笔短时样本。各档最高空间在线分别为 18、135、167，最高实际作业人数分别为 106、192、211。全档最高在线为 280。候选留在 280 做持续观察。短时样本尚未覆盖跨日、所有自治团的实账分红和正式开档的完整重演。
- 重启后逐一对照固定名单及 HQ，读回 280 人、4 盟、14 团、14 艘原开局 Porpoise、Villager9 的 195 项技能及两座 Blacked 建筑。初始驻地仍为 The Forge 与 Geminate。保留固定名单，自动雇佣启动权限仍关闭。
- 停服时实测触发调度器在持久化关闭后继续发布批次。已修正信号流程先排空调度，再释放存档租约。修正后带作业停服，进程退出码为 0，调度器、钱包及世界进程租约均已释放，随后在同一隔离档启动。最终完整回归 580 项，579 通过、1 跳过。保留同级目录 villager-11-14-verified.json 中的实物、钱包、重启及负载证据。正式存档切换单列执行。

## 正式开档

- 2026-12-04 将已运行的候选存档卷直接挂入 evejs-villager Compose 项目。游戏端口为 Windows 本机 26000，代理和 TLS 分别为 26002 和 443，Dashboard 为 26080。原 Dashboard 地址 26104 也映射到正式服务。
- Windows 已通过 MachoNet 握手、双协议代理健康检查和启动器证书检查。启动器使用 EveJS-261130.2 目录下的 Play.bat。StartLocalDocker.ps1 和 StopLocalDocker.ps1 已指向正式配置。
- 在确认正式服务运行且读取到 280 名固定成员后，删除原服数据卷及核实属于旧档的历史快照和测试副本，共 17 个存档卷。删除旧实例和候选临时容器。
