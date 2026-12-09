# EvEJS PlayerBots 演进 Roadmap（审阅更新版 · 2026-12-01）

> **代码仓库与分支现状**：
> - `C:\Games\EVE\EVEJS\evejs-playerbots-addon`（`custom` 分支，当前 `d55a319`，含 2 个未提交文件：`playerBotFleetCommandRuntime.js` / `playerBotDirectorRuntime.js`）
> - `C:\Games\EVE\EVEJS\playerbots-main-work`（`main` 分支，当前 `4b01b59`，已包含 `custom` 全部提交 + 上游 PR #31/#32 `c710cfa` + 12 个新增本地提交；**当前线上 Docker 镜像 `evejs-local:main-4b01b59` 基于此分支构建**）
> - **上游基线**：`kroryan/evejs-playerbots-addon` `main` 已更新至 **`cc3bed2`**（2026-12-01，含 PR #33–#37，相对 `0bf594f` 新增 84 个提交），**已完成 EvEJS `261130.2`（Save Schema 36）全面适配，合并阻塞已解除**。**全部合并决策（决策 1–7）已确认定稿，可直接启动本地基线与上游 `cc3bed2` 合并。**
> **核心源码目录**：`integration/server/server/src/services/playerbots/`
> **运行环境**：本地 Windows PC（9950X3D）运行 Docker 栈，EvEJS 已升级至 **`261130.2`**（SQLite Schema 36，客户端版本 `3724492`，上游已完成 `261130.2` 适配，待完成合并后即可重新挂载 `playerbots-addon`）；**暂不管 NAS 同步与跨机卸载**。
> **市场前提**：`market-seederv3`（Jita 4-4 兜底基础物品与月矿复合材，T2/势力/死亡装成品默认 0 库存）+ **Jita 4-4 自定义补种脚本**（每次构建 v3 后执行，覆写/写入 `seed_stock`：**PI P1–P4 与 T2 制造材料按 1x 欧服现价无限量供应**，**大/小技能注射器 `40520`/`45635` 按欧服现价 1 折（0.1x）无限量供应，仅挂卖单、不挂买单防套利**）。现行采购策略继续优先查找非 Jita 区域货源，缺货再走 Jita，bot 在 Jita 主动挂买单的限制继续沿用。
> **活动空间**：经济 Overhaul 启动后收敛至 **The Forge（伏尔戈）**（所有军团 HQ 高安/低安均匀分布）与 **Geminate（双子座）**（按需获取 0.0 资源），其他星域暂时关闭。

---

## 零、当前进度总览、额外已落地能力与上游审阅

### 1. Phase 1 ~ Phase 4 进度总览

| 阶段 | 当前状态 | 本地已实现核心 | 上游 PR #34/#35 重叠情况 |
| --- | --- | --- | --- |
| **Phase 1：通用战斗 AI** | ✅ **本地已实现**（`a386699`） | 动态交战射程、装备分组缓存、泛用弹药补给与重装兜底、AB/MWD 与盾/甲修滞回状态机、PvE 异常 + L1 任务 | ⚠️ **高度重叠且上游已融合**：PR #36 新增 `playerBotCombatStepRuntime.js` / `playerBotCombatRangeRuntime.js` 并与 PR #35 `playerBotFitTactics.js` 完成融合（`6ecc2d0`），另新增矿工战斗无人机自卫 `playerBotMinerDefenseRuntime.js`（**决策 1 已确认采用上游**） |
| **Phase 2：配装引擎 + 船池 + Mastery** | 🟡 **部分实现**（`c680760` / `02771f1` / `b549db0` / `46dd550`） | 23 套 4 族 T1 + 采掘母版、`playerBotFitResolver.js` 动态 Meta 降级 + `validateFitForShip` 校验 + 写入 `playerBotProductionDemand.js` T2 需求记账表、换船前置技能直授 | ⚠️ **重叠且理念分歧**：PR #35 新增 5 流派 T1–T7 与市场买脑浆 `playerBotFitSkills.js`；PR #36 又新增 FitALL 5,300 套社区装配（`playerBotFitCatalogRuntime.js`）、按任务选船（`playerBotJobHullRuntime.js`）、视线外 GM 发船（`playerBotGmOutfitRuntime.js`）与脑插自救（`playerBotImplantRuntime.js`），见**决策 2、3、7b** |
| **Phase 3：战斗收益闭环** | 🟡 **部分实现**（`02771f1` / `7e79044`） | NPC/异常白名单 T2 加工品与有限次数 T2 BPC 掉落及幂等入军团工业机库 | ✅ **上游大幅省工**：PR #36 已在 `playerBotAgentMissionRuntime.js` 解锁 L1–L4 任务（`MAX_AGENT_LEVEL = 4`）并新增基础 `salvagePatrolWrecks`；合并后仅需禁用非战斗任务、放行 L2/L3 声望、接入真实 `salvagerRuntime.js` 概率打捞及战利品全归军团；Jita 售卖与销赃**已并入 Phase 4** |
| **Phase 4：独立经济 Overhaul（含 Phase 3 售卖）** | 🟡 **部分实现 / 已重构规划**（`02771f1` / `7e79044` / `d55a319`） | 需求驱动排期、复用军团缴获 T2 BPC 防重占开工、军团钱包采购补料与对账入库 | ⚠️ **核心分歧 + 关键利好**：PR #36 新增重型全工业树 `playerBotIndustryChainRuntime.js` + 纸面采集 `playerBotGatheringRuntime.js` + `playerBotWarEconomyRuntime.js`（见**决策 7a**）；**PR #37（`cc3bed2`）已实现军团买单自动交付至 Corporation Deliveries（flag 62）**，直接扫清 Phase 4 军团 HQ 买单底层障碍 |

### 2. 原 Roadmap 之外本地已落地的重要能力（合并时须保护）

1. **身份、合同与军团管理**（`17edc66`, `b108259`, `d400e5a`）：Stash 1:1 演员身份/头像包/跳过旧头像刷新/自定义联盟命名；自动接受私有物品交换合同（`playerBotAutoAcceptContracts.js`）；邀请清理角色、保持人类军团在线、停止时终止工业周期。
2. **Dashboard 工业与市场面板**（`d55a319`, `5b055dd`）：新增工业与销售面板（`view-industry.js`）及只读 Bot 市场浏览器（`view-market.js` / `playerBotMarketDashboardRuntime.js`）。
3. **军团 HQ 经济、原矿货运、精炼结算与护航**（`82e7b34`, `0a5e9eb`, `f1f3c21`, `2e909b9`, `b411b59`, `7cc130f`, `9f3570a`, `a96ffe8`, `32fc830`, `f575e0b`）：
   - 采矿与安保以军团 HQ 为基地，履约有资金的区域买单（`playerBotRegionalMarketRuntime.js`）。
   - 原矿货运托管凭证、军团采矿批次精炼结算（`reprocessingRuntime.js`、`reprocessingSettlementState.js`、`marketProxyService.js` 扩展）。
   - 矿带异常进场前护航集结，支持低安军团据点货运与工业销售恢复。
4. **PI 每日集中物流与闲置采矿**（`4b01b59`, `5cf36e5`）：将 bot PI 收集整合为每日物流并封顶兜底库存；闲置行星飞行员可用现有船采矿。
5. **未提交修复（仅在 `custom` 工作区）**：`playerBotFleetCommandRuntime.js` 舰队机库交付后实时同步至未订阅的指挥官客户端会话。

### 3. 上游 Playerbots 最新更新审阅（PR #33–#37，截至 `cc3bed2`）与 `261130.2` 兼容状态

- **✅ EvEJS `261130.2` 兼容阻塞已解除**：上游 PR #36（`3516b81`, `bb842b5`, `39fd91a`）已完成 **EvEJS `261130.2`（Save Schema 36 / 原生包 `0.2.152.19`）**全面适配——移除 3 个已删生涯文件、同步全部核心 overlay 与 `docker/entrypoint.sh` 堆上限控制，新增 `tests/upgrade-261130.test.cjs`（上游单测 `355 pass / 0 fail`）。
- **PR #33（`bd9ed2c`）**：修复结构 tick 节流导致 `marketProxyService.ensureStructureSnapshot()` 报错（拆出 `tickStructuresForSpaceTick()`），并新增 `tests/manifest-checksums.test.cjs` 防校验漏刷（可替代本地 `2e909b9` 临时修补）。
- **PR #34（`4545d42`，性能专项，零核心文件修改）**：
  - 13 个 playerbot runtime 接入非阻塞持久化 `flushTableDurable`（带 `flushTableSync` 回退）；
  - `playerBotTaskRuntime.js` 改为 O(1) 增量活动任务索引；
  - `playerBotRuntime.js` 写入代次缓存 + `peekCharacterRecord`；
  - 新增 `playerBotMarketDatabase.js`（读取 `market-server.local.toml` + `PRAGMA data_version` 买单缓存）；
  - `playerBotSpaceRuntime.js` 32,768 条深冻结路由后缀缓存 + 100ms 跳门整形；
  - 新增可选 `worker_threads` 计算池（`playerBotWorkerPool.js` / `playerBotWorkerTasks.js`）卸载 PI 选点与贸易预计算。
- **PR #35（`071b3e0`，5 流派船池 + 战术 AI + 市场脑浆 + 自愈）**：
  - 新增 `playerBotFitDoctrines.js` / `playerBotFitProgression.js`：Drone / Missile / Projectile / Hybrid / Amarr Laser 5 流派 T1–T5 + T6 势力/海军 + T7 T2 重突/掠夺舰 + 完整采掘/指挥线（含 `Porpoise`/`Orca`）+ 可选低安/00 旗舰（`capitalShipsEnabled` 默认关闭）。
  - 新增 `playerBotFitTactics.js`：修复 `capacitorRechargeRate`/`shieldRechargeRate` 缺 `/1000` 单位 bug；支持甲抗与 TTD 撤退、主动抗/盾甲修/推子/EWAR、3D 角速度拉距离、1s 激光晶体动态切换、防反跳分火、航母铁骑控制。
  - 新增 `playerBotFitSkills.js`：零刷点，富余 ISK > 350M 时在市场真实购买大/小技能注射器并按前置顺序分配 SP。
  - 新增 `playerBotOperationHistory.js` 有界最小堆清理（7 天 / 50,000 条）与 Director 自愈；Dashboard 新增实时开关（`smartAiEnabled` / `skillInjectorsEnabled` / `capitalShipsEnabled`）。
- **PR #36（`074b200`，EvEJS `261130.2` 适配 + 5,000 在线性能重构 + 战斗/任务/工业链/Brain）**：
  - **性能与调度重构**：独立 Director 进程（`playerBotDirectorProcessRuntime.js`）、调度器 64 并发 + 玩家附近紧急通道、修复隔夜 OOM（每分钟释放非太空技能缓存，堆稳在 ~52%）、去除 bot 步骤同步写库等待、视线外 Quiet Travel / SimJob 纸面模拟 + `playerBotLiveBudgetRuntime.js` 动态活人预算、主线程 Profiler 与 Processes / Director 看板页。
  - **战斗与配装扩展**：上游已将 `playerBotCombatStepRuntime.js`（logistics / tackle / sniper / kiter / drone / brawler 统一战斗步）与 PR #35 `playerBotFitTactics.js` 融合（`6ecc2d0`）；新增矿工战斗无人机自卫（`playerBotMinerDefenseRuntime.js`）、按任务选船（`playerBotJobHullRuntime.js`）、FitALL 5,300 套社区装配（`playerBotFitCatalogRuntime.js`）、视线外 GM 发船（`playerBotGmOutfitRuntime.js`，`EVEJS_PLAYER_BOTS_GM_OUTFIT=0` 可关）与缺槽脑插（`playerBotImplantRuntime.js`）、军团舰队（`playerBotGangRuntime.js`）与战损统计（`playerBotWarEconomyRuntime.js`）。
  - **任务与工业链**：`playerBotAgentMissionRuntime.js` 原生解锁 L1–L4 任务（`MAX_AGENT_LEVEL = 4`）；`playerBotCombatRuntime.js` 新增基础残骸打捞 `salvagePatrolWrecks`；新增全自动工业树 `playerBotIndustryChainRuntime.js`（T1–T3 拷贝/发明/反应/旗舰，10x 工业加速）+ 纸面采集 `playerBotGatheringRuntime.js`（气云/月矿/考古数据遗迹）+ 跨专精工作优先级 `playerBotWorkPriorityRuntime.js`。
  - **Brain 与运维**：新增可选本地/远程 Ollama Brain（`addons/playerbots/brain`）、新版 Dashboard（Activity / Performance / Processes / Director / War Economy / Brain / Killmails）及 Windows 辅助脚本。
- **PR #37（`cc3bed2` / `8a668ab`，军团买单交付修复）**：
  - 在 `marketProxyService.js` 中补齐军团买单（`isCorp = true`）成交后自动交付至目标站 **Corporation Deliveries（flag 62）**（个人买单维持进个人机库），附单测 `tests/corp-buy-order-deliveries.test.cjs`，直接支撑我们 Phase 4 需求端的军团 HQ 统一买单。

---

## 零点五、已确认合并决策（已定稿）

> **当前状态**：✅ 上游已完成 EvEJS `261130.2` 适配（`cc3bed2`），合并阻塞已解除且全部 7 项合并决策已定稿，可直接启动合并与改造。**合并后无需删档重置现有 bot**（合并时需检查 `SKILL_PROFILE_VERSION` 平滑补齐新流派入门技能，并确认 Jita 4-4 自定义补种已写入 1 折技能注射器卖单）。

1. **决策 1（战斗 AI 路线） — ✅ 已确认**：以上游已融合的 **`playerBotCombatStepRuntime.js` + `playerBotFitTactics.js` + `playerBotMinerDefenseRuntime.js`** 为准。弹药补给与战斗使用策略调整为：让 bot 在市场上采购**几种最便宜的兼容弹药**，并在战斗中**随机选用**（激光频率晶体可保留上游按射程切换，或与廉价兼容弹药逻辑做好协调）。
2. **决策 2（船池与配装引擎） — ✅ 已确认**：采用**方案 A（融合）**——以上游 5 流派 T1–T7 + 完整采掘/指挥船池（并参考审阅 PR #36 新增的 `playerBotFitCatalogRuntime.js` FitALL 社区装配与 `playerBotJobHullRuntime.js` 按任务选船）为基础，接入本地 `playerBotFitResolver.js` 动态 Meta 1–4 族谱降级、`validateFitForShip` 预校验与军团制式配装体系；**合并前须对船池与配装母版做全面审阅，修正其中不科学的配装**；低安/00 旗舰开关 `capitalShipsEnabled` **暂时保持关闭**。
3. **决策 3（技能成长机制） — ✅ 已确认**：**改用上游** `playerBotFitSkills.js`（真实市场购买大/小技能注射器并按前置顺序分配 SP，取消高阶技能/Mastery 直接写库授予）。因 `market-seederv3` 默认排除技能注射器（Category 5），通过 **Jita 4-4 自定义补种按欧服现价 1 折（0.1x）无限量供给大/小技能注射器（仅挂卖单、不挂买单）**；合并时注意将 `SKILL_PROFILE_VERSION` 保持 `>= 19`（或升至 `20`）以平滑补齐新流派入门技能、不降级已有技能，并可适当下调 `playerBotFitSkills.js` 原有的 350M 富余 ISK 购脑浆门槛以匹配 1 折价格。
4. **决策 4（上游 PR #34/#36 性能优化 + 本地双分支统一） — ✅ 已确认**：全量吸纳上游 PR #34 与 **PR #36 性能重构（独立 Director 进程、OOM 修复、64 并发调度、动态活人预算）及可选 Ollama Brain / 新版 Dashboard**（同时保留本地 `view-industry.js` 与 `view-market.js`）；合并前以当前线上部署的 `main`（`4b01b59`）为唯一开发基线，并合入 `custom` 工作区未提交的 `playerBotFleetCommandRuntime.js` / `playerBotDirectorRuntime.js` 修复。
5. **决策 5（本地核心层扩展保留） — ✅ 已确认**：本地修改/新增的 `marketProxyService.js`（**合并时保留上游 PR #37 的军团买单交付至 Corporation Deliveries flag 62 逻辑**并叠加本地采矿精炼结算扩展）、`reprocessingRuntime.js`、`reprocessingSettlementState.js`、`npcLoot.js`、`npcIndustryLoot.js` 在合并 `cc3bed2` 时全部适配并保留。
6. **决策 6（合并完成后的 Roadmap 下一阶段优先级） — ✅ 已确认**：完成与上游 `cc3bed2` 的合并后，优先执行 **Phase 4 独立经济 Overhaul（合并 Phase 3 售卖规则与压价竞争）**，随后补齐 Phase 3 剩余战斗项（L2/L3 声望放行、自动拾取打捞改造）。
7. **决策 7（PR #36 新增重叠/冲突模块取舍） — ✅ 已确认**：
   - **7a. 上游工业链与纸面采集**：禁用 `playerBotGatheringRuntime.js` 与 `playerBotIndustryChainRuntime.js` 自动调度（`EVEJS_PLAYER_BOTS_INDUSTRY_CHAINS=0`，规避 `market-seederv3` 下 T2 估价失真、无视已有 T2 BPC、发明失败死循环、小船跨站丢货、BPO 硬研 ME 卡死及 90 天死价单等问题）；**保留并直接复用 `playerBotIndustryGraph.js`（纯 BOM 依赖树展开与原料分类）**，借鉴其多槽位并发（`SLOTS = 5`）、孤儿任务接管（`adoptOrphanedJobs`）、自动角色授权（`ensureBuilderRoles`）及 `playerBotWarEconomyRuntime.js` 战损看板，统一按本地 Phase 4 独立经济 Overhaul 执行。
   - **7b. 视线外 GM 自动发船与脑插**：关闭 `playerBotGmOutfitRuntime.js`（`EVEJS_PLAYER_BOTS_GM_OUTFIT=0`）与 GM Assistance，仅保留开局一次性发放满配 Orca。
   - **7c. 视线外纸面模拟**：保留 `playerBotFidelityRuntime.js` / `playerBotLiveBudgetRuntime.js` 性能框架，但在收敛至 The Forge + Geminate 后调高 `EVEJS_PLAYER_BOTS_LIVE_BUDGET`，确保两域核心经济尽量全员真实在太空运作。
   - **7d. 跨专精工作优先级**：保留 `playerBotWorkPriorityRuntime.js` 跨专精补位思路，移除其中的 `planetary` 派发以配合彻底关闭 PI。

---

## 一、总原则与“允许作弊”边界

### 1. 允许作弊 / 简化的边界（优先跑通闭环、降低复杂度）

1. ~~**技能直接授予**~~：**已废弃（按决策 3 改用上游真实市场 Skill Injector 机制）**；仅保留 `playerBotProvisioningRuntime.js` 的初始基础技能档位配置，高阶技能全部由 bot 用真实 ISK 在市场购买技能注射器提升（**Jita 4-4 自定义补种按欧服现价 1 折无限量提供大/小技能注射器卖单，不挂买单**）。
2. **击杀自动拾取与自动打捞**：清波或击杀 NPC 后，按核心真实掉落表 + `salvagerRuntime.js` 概率表直接把战利品与打捞件写入货舱（严格受剩余货舱容量限制，满仓即止）并清除残骸，**无需飞向残骸、锁定残骸或打捞器读条**。
3. **L2 / L3 代理人声望放行**：bot 换上巡洋舰（L2）或战列巡洋/战列舰（L3）后，若代理人声望不足，允许直接补足声望门槛，**无需硬刷 L1 任务凑声望**。
4. **弹药采购与战斗重装**：按决策 1，出站前让 bot 在市场采购**几种最便宜的兼容弹药**，战斗中**随机选用**；优先走正常 Dogma 模块重装流程，若战斗中途换弹卡死允许扣减货舱真实弹药后直接写入装填状态。
5. **战斗微操**：按决策 1，**以上游 `playerBotFitTactics.js` 为准**（直接获得主动抗/修/推子/EWAR、3D 角速度拉距、1s 激光晶体切换、TTD 撤退等能力，无需自研维护）。
6. **活动空间收敛**：所有军团 HQ 均均匀分布于 **The Forge（伏尔戈）**（高安与低安均匀分布），允许按需前往 **Geminate（双子座）** 获取 0.0 资源；**其他星域暂时关闭**，集中流动性并便于运行与观测。
7. **暂缓建筑与旗舰 + 开局满配 Orca**：第一阶段暂缓自主建筑采购/部署与旗舰/Rorqual 生产；开局直接为每个军团发放满配 **Orca**（及对应指挥技能），跳过漫长的指挥舰攒钱期。
8. **T2 发明跳过**：第一阶段不组织 T1 BPO → Copying → Invention 产线，**完全依赖战斗掉落的 T2 BPC** 驱动 T2 制造。
9. **PI 与 T2 材料全面简化（方案 b）**：彻底关闭 bot 的 PI 建星、采集与运输任务，把原 PI bot 全部释放去采矿/工业/战斗/贸易；**PI P1–P4 与 T2 制造材料（T2 组件/加工品等）均暂不组织生产、军团也不挂买单**，统一由 Jita 按欧服现价无限量供应，军团工业缺料时直接从 Jita 采购（战斗掉落的 T2 组件仍可入库优先复用），以后再组织自产。
10. **军团配发直转 & 清理无意义任务**：军团在 HQ 向成员配发制式船体与基础 T1 装采用同站幂等物品转移（跳过繁琐的私人合同流程）；禁用非战斗 bot 的采矿/货运代理人任务（`playerBotAgentMissionRuntime.js` 仅保留 `security` 安全战斗任务）。
11. **原矿统一精炼流通**：原矿种类过多，外场统一压缩运回 HQ 后**一律精炼成基础矿物与冰产物再流通**，不在市场流转碎片化原矿。
12. **高复杂度支线跳过 / 后置**：T3 舰船、虫洞气云、低安/00 月矿反应链全部跳过，继续由 Jita v3 种子兜底；不阻塞主经济闭环。

### 2. 核心原则与不可违背的红线

- **尽量模拟真实供需，高复杂度环节允许务实走捷径**：核心经济主干（矿产采掘与精炼、市场买单/卖单 escrow 流通、军团财政与津贴、T2/燃料块制造、装备与战利品流转）坚持真实供需驱动与价格发现；对过于复杂、不易模拟或投入产出比过低的支线/冷启动环节（如开局发放满配 Orca、Jita 4-4 自定义补种 1x PI/T2 材料与 1 折技能注射器、跳过 T2 发明、自动拾取打捞等），允许明确记录在简化边界中走捷径，避免死锁或过度工程化；买不到时无缝降级（T2 → Meta → T1）或排队等待，绝不卡死在 `blocked`。
- **Jita 出售规则（已并入 Phase 4 独立经济 Overhaul 实施，⬜ 未实现）**：允许军团/bot 在 Jita 挂卖单，也允许向 Jita 的钱包托管买单出售。市场撮合继续排除 Jita 的 NPC／种子买单，Jita 区域买单覆盖外站时同样适用。即时出售和挂单时的撮合都执行该规则，并保留现有自成交校验。
- **保证幂等与校验完整**：不破坏重启恢复幂等性，提交前必须刷新 `manifest.json` 并通过既有与新增单测。

---

## 二、分阶段实施清单（Phase 1 ~ Phase 4）

### Phase 1：通用战斗 AI 升级（武器、弹药、射程、推进、主动抗与维修） — ✅ 本地已实现（`a386699`） / ⚠️ 与上游 PR #35 重叠

**目标**：让 bot 能正确驾驶四族代表船，使用炮台、导弹、无人机及主动盾抗／甲抗稳定交战与清场。

**首期范围**为 PvE 异常和现有 L1 安全任务。两个入口复用武器、射程、推进和维修逻辑。护航、自卫和 PvP 沿用各自现有战斗策略，L2/L3 任务在 Phase 3 开放。

- **涉及文件**（均位于 `integration/server/server/src/services/playerbots/`）：
  - `playerBotCombatFitRuntime.js`
  - `playerBotCombatRuntime.js`
  - `playerBotCombatDecisionRuntime.js`
  - `playerBotCombatPolicy.js`
  - `playerBotAgentMissionRuntime.js`
  - `playerBotSupplyRuntime.js`
- **具体实现状态**：
  1. ✅ **装备分组缓存**（已实现于 `a386699`）：在 `playerBotCombatFitRuntime.js` 按 `shipID + fitRevision` 缓存高/中/低槽分类结果，拆出武器、推进、主动抗、盾修、甲修、无人机控制分组。
  2. ✅ **动态交战射程**（已实现于 `a386699`）：替换写死的 `15 km` 交战距离（炮台 `optimal + 0.5 * falloff`、导弹 `弹药速度 × 飞行时间 × 0.75`、纯无人机 `控制距离 × 0.7`，并受 `最大锁定距离 × 0.9` 约束）。
  3. ✅ **弹药补给与开火重装**（已实现于 `a386699`）：`playerBotSupplyRuntime.js` 出站前按 `isChargeCompatibleWithModule` 补足泛用弹药，锁定后激活全部武器，空弹触发重装。
  4. ✅ **推进与防御状态机**（已实现于 `a386699`）：AB/MWD 距离与电容阈值控制、主动抗与盾/甲修滞回开关、按配装判断撤退条件。
  5. ✅ **已确认合并方向（决策 1）**：合并上游后切用 `playerBotFitTactics.js`，并将弹药补给与开火策略调整为“购买市场上几种最便宜的兼容弹药，战斗中随机使用”。
- **验收状态**：
  - ✅ 已新增单测 `tests/pve-combat.test.cjs` 覆盖动态射程、推进/维修滞回、主动抗撤退与弹药补给重装。

---

### Phase 2：灵活配装引擎 + 4 族 / 势力 / T2 船池 + Mastery 1–5 技能 — 🟡 部分实现 / ⚠️ 与上游 PR #35 重叠且分歧

**目标**：告别写死单线 T1 配置，实现“按钱包预算与市场库存动态选型、缺货无缝降级、T2 缺口反哺工业”的多样化舰队。

- **涉及文件**：
  - **已新建**：
    - `integration/server/server/src/services/playerbots/playerBotFitResolver.js`
    - `integration/server/server/src/services/playerbots/playerBotProductionDemand.js`
    - `integration/server/server/src/services/playerbots/data/bot-progression-fits.json`
    - `scripts/build-bot-fittings-catalog.js` / `scripts/build-bot-progression-fits.js` / `scripts/bot-fitting-blueprints.js`
  - **已修改**：
    - `playerBotFitPlanner.js`、`playerBotProvisioningRuntime.js`、`playerBotOperationRuntime.js`、`playerBotDirectorRuntime.js`
- **具体实现状态**：
  1. 🟡 **母版装配库清洗生成**：
     - ✅ 已实现（`c680760`, `02771f1`, `46dd550`）：生成 23 套母版（`data/bot-progression-fits.json`，含 65 组装备族谱 `variants`），覆盖 4 族 T1 战斗线（护卫→驱逐→巡洋→战巡→战列，共 20 套）与基础采掘线（`Venture` / `Procurer` / `Hulk`，共 3 套），并增加买不起升级自动跳过（`b549db0`）、复用已有船体（`3a17091`）与 Venture 强制/优先配装（`46dd550`）。
     - ⬜ 合并改造项（决策 2）：采用上游 PR #35 的 5 流派 T1–T7（含势力/海军、重突/掠夺舰与完整采掘/指挥线），**审阅并修正其中不科学的配装母版**，接入本地 `playerBotFitResolver.js` 与 `playerBotProductionDemand.js`；低安/00 旗舰保持关闭。
  2. ✅ **同族衍生级替换引擎（`playerBotFitResolver.js`）**（已实现于 `02771f1`）：
     - 基于 `variants` 族谱按钱包预算与实时市场库存/价格挑选最高可用档位；缺 T2 无缝降级 Meta/T1，并将期望的 T2 装备与无人机写入 `playerBotProductionDemand.js` **T2 需求记账表**。
     - 下单前调用 `liveFittingState.validateFitForShip` + `buildShipResourceState` 校验 CPU/PG/校准值。
  3. ✅ **技能成长机制（已确认改用上游 — 决策 3）**：
     - 取消原计划的 Mastery I–V 直接写库晋级，合并后改用上游 `playerBotFitSkills.js`（真实市场购买大/小技能注射器并按前置顺序分配 SP）。
- **验收状态**：
  - ✅ 已新增单测 `tests/progression-fits.test.cjs` 覆盖装备降级、T2 需求记账、预算跳过等；Mastery 晋级与 T2/势力船池验收待决策后推进。

---

### Phase 3：战斗收益闭环（L2/L3 安全任务 + 自动拾取打捞 + 战利品归集） — 🟡 部分实现

**目标**：让战斗系 bot 通过 L2/L3 安全任务与异常/小行星带刷怪稳定产出赏金、装备、T2 BPC 与打捞件，并全部归集至军团反哺经济循环。

- **涉及文件**：
  - `playerBotAgentMissionRuntime.js`、`playerBotCombatRuntime.js`、`playerBotCombatProgressRuntime.js`
  - `playerBotBlueprintLoot.js`（已新建）、`playerBotIndustryStock.js`（已新建）、`space/npc/npcIndustryLoot.js`（已新建）、`space/npc/npcLoot.js`（已新建）
- **具体实现状态**：
  1. 🟡 **解锁 L2 / L3 安全任务与小行星带刷怪**（上游 PR #36 已解锁 L1–L4 框架）：
     - 上游 PR #36 已将 `playerBotAgentMissionRuntime.js` 升级至 `MAX_AGENT_LEVEL = 4`（L1–L4）；合并后仅需**禁用非战斗 bot 的 `mining`/`transport` 代理人任务（仅保留 `security`）**、补足 L2/L3 声望放行及空闲战斗 bot 小行星带刷怪。
  2. 🟡 **击杀掉落、自动打捞与战利品全归军团**：
     - ✅ **已实现（基础）**（`02771f1`, `7e79044`）：`npcIndustryLoot.js` + `npcLoot.js` 实现白名单 T2 加工品与有限次数 T2 BPC 掉落；`playerBotBlueprintLoot.js` + `playerBotIndustryStock.js` 实现白名单 BPC 与缺口组件入军团工业机库；上游 PR #36 亦新增了基础 `salvagePatrolWrecks`。
     - ⬜ **待完成**：将自动拾取与打捞改造为按核心真实掉落表 + `salvagerRuntime.js` 概率表全量自动进货舱并清残骸；并将回站归集逻辑升级为**战斗 bot 所有战利品（掉落装备、BPC、打捞件和垃圾，除自身弹药燃料外）全部上交军团机库**（由 Phase 4 军团经济统一分流）。
  3. ➡️ **Jita 出售规则放宽 & 销赃路由**：**已整体并入下方 Phase 4 独立经济 Overhaul 的统一售卖与压价竞争模块**。

---

### Phase 4（独立经济 Overhaul）：军团制供需重构 + 主产业链 + 统一售卖（合并 Phase 3 售卖） — 🟡 已重构规划 / 可在合并上游 `cc3bed2` 后启动

**目标**：彻底告别“散户 bot 各自扫货/卖垃圾”的割裂模式，建立以**军团为单位**的供需闭环；优先跑通 **T2 制造** 与 **建筑燃料（燃料块、重水、液臭、同位素、锶包等）** 核心产业链，并补齐统一售卖与压价竞争出口。

> **实施时机**：上游 `cc3bed2`（EvEJS `261130.2` 适配 + PR #37 军团买单交付）及全部合并决策（决策 1–7）均已定稿，完成本地基线合并后即可启动。

#### 0. 全局空间收敛与行为去噪
1. **星域限定（The Forge + Geminate）**：
   - 所有军团 HQ 均部署在 **The Forge（伏尔戈）**，在**高安与低安均匀分布**；
   - **允许前往 Geminate（双子座）** 获取 0.0 资源（放行 The Forge ↔ Geminate 走廊的低安/0.0 采矿与物流路由）；
   - **其他星域暂时关闭**，集中市场流动性并方便运行与观测；合并 PR #36 后调高 `EVEJS_PLAYER_BOTS_LIVE_BUDGET`，确保两域内尽量全员真实活跃。
2. **清理无意义行为与冲突模块**：
   - 禁用非战斗 bot 的采矿/货运代理人任务（`playerBotAgentMissionRuntime.js` 仅保留 `security` 安全战斗任务）；
   - 彻底关闭 bot 的 PI 建星、采集与运输任务（并从 PR #36 `playerBotWorkPriorityRuntime.js` 移除 `planetary` 跨专精派发），将原 PI 人力释放至采矿、工业、战斗与贸易；
   - 合并 PR #36 后**关闭上游重型 `playerBotIndustryChainRuntime.js`、纸面采集 `playerBotGatheringRuntime.js` 及视线外 GM 发船 `playerBotGmOutfitRuntime.js`（`EVEJS_PLAYER_BOTS_GM_OUTFIT=0`）**，防止旁路真实市场；
   - **Jita 4-4 自定义补种（PI / T2 材料 / 技能注射器）**：因 `market-seederv3` 默认对材料采用 3x 售价且排除了技能注射器，构建后统一通过自定义补种脚本写入 Jita 4-4 `seed_stock`：
     - **PI P1–P4 与 T2 制造材料（T2 组件/加工品等）**：按 **1x 欧服现价**无限量供应，暂不组织生产，**军团不挂此类材料买单**，工业缺料直接从 Jita 采购，以后再组织自产；
     - **大/小技能注射器（`40520` / `45635`）**：按 **0.1x（欧服现价 1 折）**无限量挂卖单，不挂买单防套利。
3. **暂缓重型支线与启动扶持**：
   - 暂缓旗舰（Rorqual 等）与自主建筑采购/建造；
   - 开局直接为每个军团发放满配 **Orca**（及对应指挥技能）。

#### 1. 需求端重构（军团统一采购 + 津贴制 + 两层配装）
1. **军团统一财政与津贴制（方案 B）**：
   - 采矿、制造、战利品售卖等全部产出收入归入军团钱包；
   - 军团按活跃度/角色定时给成员发放津贴作为个人零花钱，用于 bot 购买技能注射器（决策 3）及自费升级装备。
2. **HQ 统一军团买单（`useCorp = true`）**：
   - 扩展 `playerBotTradeRuntime.placeBuyOrder` 支持 `useCorp = true`，直接复用上游 **PR #37 已合入的军团买单成交交付至 Corporation Deliveries（flag 62）** 底层机制；
   - 军团 Trader 根据军团财政实力与成员编制缺口，统一在 HQ 下军团买单采购**战斗/采矿/运输制式船体、基础 T1 装备及工业原材料**（定价锚定 `Jita 基准价 + 跳数溢价`）；满足后同站直接配发给 bot；挣到钱后逐档升级编制并下更多单。
   - **防冷启动死锁**：通过 **人类玩家填单 + 贸易 bot 跨团搬砖填单 + 关键买单超时 Jita 采购兜底** 三路保障流通。
3. **两层配装与旧装回收**：
   - 军团负责通过买单采购并配发制式船体与基础 T1 装备；
   - bot 停站时根据市场供应与个人零花钱，自费购买 **Meta 1–4 / 势力 / T2** 配件原地升级；换下来的旧 T1 装退回军团机库。
4. **军团机库库存阈值处理（旧装 & 战利品通用）**：
   - 同品类剩余库存 **`≤ 10`**：留在军团机库复用；
   - 剩余库存 **`> 10`**：将多余部分交军团挂市场出售；
   - 剩余库存 **`> 100`**：直接送去 **化矿（Reprocessing）** 回流军团原料库（BPC 及不可精炼物品除外）。

#### 2. 生产端重构（采矿舰队 + 压缩精炼 + T2/燃料主产线 + 战利品全归军团）
1. **利润导向选矿（矿石 & 冰矿）**：
   - 出站前根据市场真实 Buy Order 价格（按精炼后的基础矿物/冰产物净收益）与本军团工业缺口，结合跳数决定开采什么矿石或冰矿及目标星系（接入核心 `iceSystemAuthority.js`，需要 0.0 矿时可前往 Geminate）。
2. **采矿舰队编组**：
   - 以 **1 艘 Porpoise / Orca + 若干采矿船** 组成采矿舰队（暂缓 Rorqual），并确保本地绑定至少 **1 名战斗 bot** 随时清理 rat 护航；
   - 修复 `playerBotFleetCommandRuntime.js` 中舰队矿工未传 `marketStationID` 导致选矿估值失效的问题。
3. **统一压缩与精炼**：
   - 接入核心 `inSpaceCompressionMgrService` / `structureCompressionMgrService` 统一压缩原矿与冰矿以提升运力；
   - **所有原矿运回 HQ 后一律先精炼成基础矿物与冰产物再进入市场/工业流通**，不在市场流转碎片化原矿。
4. **主产业链聚焦（T2 制造 + 建筑燃料）**：
   - **T2 制造**：第一阶段跳过发明，完全依赖战斗掉落 T2 BPC；军团收集到 T2 BPC 后，若目标市场该产品在售数量 **`< 100`**，即进入持久化生产规划；**直接复用上游 `playerBotIndustryGraph.js` 做待产队列 BOM 汇总与原料分类，并借鉴上游多槽位并发（`SLOTS = 5`）、孤儿任务接管（`adoptOrphanedJobs`）与自动授权（`ensureBuilderRoles`）机制**；每隔固定周期汇总待产队列 BOM，扣除库存与在途买单后由军团 Trader 在 HQ 统一下材料买单（**PI P1–P4 与 T2 制造材料除外：暂不组织生产、不挂买单，直接按欧服现价从 Jita 采购，战斗掉落的 T2 组件可优先复用**；其他冷门材料保留超时 Jita 兜底）。
   - **建筑燃料产线**：冰矿精炼产物（重水、液臭、同位素、锶包等）搭配 Jita 采购的 PI 原料生产 4 族燃料块（Fuel Blocks）；当前尚无需求端的冰矿产物先挂在市场上出售。
5. **战斗战利品全部上交军团**：
   - 战斗 bot 掉落的装备、BPC、打捞件及垃圾（除自身弹药/燃料外）回 HQ 后全部上交军团机库，由军团按 BPC 入产线、材料入工业库、装备/垃圾按 `>10 挂市 / >100 化矿` 统一处理。

#### 3. 售卖出口与压价竞争机制（合并 Phase 3 售卖部分）
1. **Jita 售卖规则放宽**：
   - 允许军团/bot 在 Jita 挂卖单及向 Jita 钱包托管买单出售；市场撮合继续严格拦截 Jita NPC/种子买单（含区域买单覆盖外站），并保留现有自成交校验；配合本地 ≥85% 就地卖 / 附近枢纽销赃路由。
2. **短单 + 军团间动态压价竞争**：
   - **3 天短有效期**：卖单统一挂 3 天，到期退回后降价重挂，自然清理僵尸单；
   - **周期性动态改单**：扩展 `playerBotMarketMakerRuntime.js` 的 `repriceStandingOrders`，开放**不同军团之间互相按 tick 压价**（同军团不互压），并对滞销超时卖单按阶梯降价（如每 6–12 小时下调 3%–5%）；设置成本底价（Cost Floor）防恶性踩踏，触底仍滞销的按需触发化矿或清仓。

- **涉及核心文件**：
  - 需求与财政：`playerBotCorpEconomyRuntime.js`、`playerBotTradeRuntime.js`、`playerBotTradeRunRuntime.js`、`playerBotCorporateProcurement.js`、`playerBotFitResolver.js`
  - 采矿与舰队：`playerBotOperationRuntime.js`、`playerBotSpaceRuntime.js`、`playerBotFleetCommandRuntime.js`、`playerBotMiningEscortRuntime.js`、`playerBotCorpDepositRuntime.js`（参考核心 `iceSystemAuthority.js`、`inSpaceCompressionMgrService.js`、`structureCompressionMgrService.js`）
  - 工业与去噪：`playerBotIndustryGraph.js`（复用）、`playerBotIndustryCycleRuntime.js`、`playerBotProductionDemand.js`、`playerBotIndustryStock.js`、`playerBotWarEconomyRuntime.js`、`playerBotAgentMissionRuntime.js`、`playerBotPlanetaryRuntime.js`、`playerBotBlueprintLoot.js`、`playerBotCombatRuntime.js`
  - 售卖与压价：`playerBotMarketMakerRuntime.js`、`playerBotMarketPolicy.js`、`playerBotRegionalMarketRuntime.js`、`services/market/marketProxyService.js`
  - 全局调度：`playerBotDirectorRuntime.js`、`playerBotHomeBaseRuntime.js`、`playerBotWorldSeedRuntime.js`
