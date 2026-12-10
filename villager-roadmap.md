# Villager 新档实施计划

2026-12-03 定稿。目标是在 EveJS 261130.2 上运行 280 名固定身份的 bot，形成以亚旗舰损耗、补船、装备升级和军团间交易为需求的经济。官方功能进度由 [PLAYERBOTS_ROADMAP.md](PLAYERBOTS_ROADMAP.md) 维护。本计划只列合并时必须保护的本地行为、新档部署和需要补齐的差异。

开档执行顺序为 01 → 14；步骤 15 是开档时预留、经济成熟后按需启用的扩区方案。先在独立工作树和一次性新档完成验收，最后才实施正式开档。每步记录实际提交、验证命令和关键读回值；有依赖的步骤须以上一步的实测结果为准。下文以仓库根为起点，单独出现的 `playerBot*.js` 均在 `integration/server/server/src/services/playerbots/`。本文是待执行计划，文中的验收数字是预期值。

## 01　固定合并输入，建立可复现的工作树

**改哪里、怎么做**　在独立 Git 工作树从本地 `cfaddbb` 开始，先记录当前工作树的暂存、未暂存和未跟踪文件。单独保存七个已改文件的差异：integration manifest、Director、Economy、IndustryCycle、Operation、TradeRun 及 milestone-4a 测试。逐项带入候选树并核对；其中无矿枪指挥舰和交易逻辑不可只看 HEAD。以上游 main `b3d9de3` 为公共基线，先纳入 #40 `8be07a8`（已含 #39 `fa08601`），再依次核对并整合 #41 `f5f607e`、#42 `1405163`、#43 `a12c300`、#44 `539aa55`。用 `git merge-base --is-ancestor` 识别已包含的提交。按 SHA 工作，远端 PR 后续移动不改变本轮基线。

**验收**　列出上述各头与候选 HEAD 的祖先关系、冲突文件及选择理由；确认七个本地差异逐个有去向。若同一调用点存在两种不等价的游戏行为且本文没有裁决，保留两侧差异交用户裁决。原工作树仍可继续使用。

## 02　收敛差异，恢复上游默认行为

**改哪里、怎么做**　在合并结果中逐项比较上游版本，按行为还原默认值。下表是核对清单，不能以整文件覆盖代替比较。

| 位置 | 要核对的行为 |
|---|---|
| 两份 compose.override.yaml（根目录与 addons/playerbots） | 移走 Villager 专属部署值 |
| playerBotConfigurationRuntime.js | maxConcurrentColonySetups、planetaryEnabled |
| playerBotLiveBudgetRuntime.js | 移除本地 5000 硬编码，复用 #44 配置入口 |
| playerBotIndustryChainRuntime.js、playerBotGmOutfitRuntime.js、playerBotGatheringRuntime.js、playerBotStructureRuntime.js | 分别恢复工业、GM 配装、采集、建筑开关默认值 |
| playerBotAutonomyRuntime.js、playerBotPlanetaryRuntime.js | 恢复 PI 默认派工与周期 |
| playerBotFitSkills.js | 恢复钱包门槛 |
| playerBotRuntime.js | 恢复六专精定义；固定名单通过步骤 04 创建 |
| playerBotAgentMissionRuntime.js | 采用新版 #40 任务兜底行为 |

调度、SQLite 缓存、重复 peekCycle、买单交付、战斗、护航、武器补弹和模块上线优先复用 #39–44。保留审核版 `data/bot-progression-fits.json`、FitResolver 的 Meta 降级与装配预检、兼容廉价弹药策略、ProductionDemand、只读市场面板、自动接合同及 Stash 身份/图标。复用上游工业队列与 Industry 页。删除 Forge 旧档迁移前，搜索启动注册、导入、测试与 manifest 引用，连同失效入口清理。新 Python 工具确需 CLI 时用 Click。

**验收**　空配置启动与同一上游组合的默认行为一致。用一套缺高阶模块的配装验证合法降级；空弹药战斗员回站补到兼容弹药。原市场页、接合同和上游 Industry 页分别走通。用 `node --test tests/manifest-checksums.test.cjs` 检查打包清单，并在候选安装目录从正常入口启动。

### 02a　配装合并：本地解析器、上游选船、精选制式母版

**改哪里、怎么做**　从 `scripts/build-bot-progression-fits.js`、审核 EFT 和 `data/bot-progression-fits.json` 维护同一套可再生成的数据。当前接入 20 套 security、3 套 mining。保留 FitResolver 同族 Meta/T2/T1 替代、预算与技能检查、真实角色 Dogma 预检；上游 JobHull 与军团船型风格只在已审核、符合任务的母版中选船。对缺货、缺技能和当前船足以胜任分别处理，防止一次选装失败就换船、送装备或重复开工单。

| 顺序 | 实施与通过条件 |
|---|---|
| 1 修复梯队与任务匹配 | 在 FitResolver.getRungs、comparableTier 和实际选点调用处，从审核母版或上游同类梯队取得难度、敌群威胁及波次上限。当前 security 的 maxSiteDifficulty 固定为 1，战斗预算表也只到第 5 档；新增海盗、运输、T6/T7 时显式定义角色、预算和升级条件。用同一批候选点验证轻型船拒绝高威胁、合格高阶船能接受适当的更高难度点；所有启用梯队门槛均为有效数值。 |
| 2 分开开局技能和日常成长 | 当前树中 teachPrerequisites 可直接 grantCharacterSkillLevels，搜索仅见定义与导出。合并后复查调用者；无调用即删除函数和导出，有升级调用则转入正常技能规划。步骤 07 的一次性开局授权保留。日常缺技能时继续用现役船、训练或用个人钱包购买一折注射器并实际消耗。验收比较尝试升级前后 SP、钱包、注射器库存；零余额、缺技能不得靠 GM 或免费植入体让装备上线。 |
| 3 分批扩充母版 | 先覆盖现有四族战斗 T1–T5、Venture/Procurer/Hulk 与开局 Porpoise、Iteron Mark V。再从 FitProgression 精选 Retriever、Covetor、Skiff、Mackinaw，四族 T1 工业舰及 DST，海盗 T1–T4，以及各战斗流派的 T6 势力/海军、T7 重突/掠夺。T1–T7 在此指成长梯队。Orca 和普通货舰列入后续候选；保持本期亚旗舰与 Porpoise 边界，待对应职责、燃料或物流实测后逐类启用。跳货及战斗旗舰不随本次引入。 |
| 4 每套母版逐项验收 | 按船体可用槽位补齐适用 Rig；列出弹药、无人机、补给和缺货替代。检查 CPU、PG、校准、槽位、舱容、带宽、技能、装填兼容及武器/核心等岗位关键模块，再用真实角色装船上线并出勤。T2 缺货时用兼容 Meta/T1 完成任务；没有可行替代则记录缺口、保留可工作的旧配装。审核表按船型记录启用状态；高阶船体或装备还须在 v4 下有实际取得路径。 |
| 5 关闭 Villager 的 FitALL 自动选装 | 在部署配置控制候选来源，核查 Provisioning、Operation、JobHull、任务、补船与 GM 兜底；保留上游目录供普通部署使用，保留任务读取当前配装身份的接口。用新生、升级、损船替换和缺货四条路径验证，Villager 最终选中的 fit 均能追溯至审核母版；普通部署仍走原配置。 |

**生成与选用的回归检查**　每次增加一批船，沿同一艘船从审核源追到游戏中的实际出勤：

1. **审核源 → 生成文件。** 当前生成器只选 combat/main 与三个指定采矿 ID，并要求总数恰好为 23；其余获选的非战斗记录都会映射成 mining。改为按明确审核通过的母版 ID、角色和梯队生成。保留现有 23 套的回归清单，再校验新增批次的 ID、角色、梯队、族别、重复项及缺失项。连续生成两次，产物应相同。
2. **生成文件 → 装船计划。** 当前生成器只导出单个 flight 和 flag 5 的普通货舱。以 Porpoise 验证作业、护航两组无人机各 5 架能同时随船、分组出动；重水实际进燃料舱，两种脉冲弹药各自可装填。以 Iteron Mark V 验证角色仍是运输，实际配发清单与审核稿一致。复用已有装船入口，避免母版与启动脚本各自发一份。
3. **装船计划 → 真实派工。** 当前 OperationRuntime.roleLadder 只对采矿与非战争状态的 security 优先查本地母版；matchingRoleRungs 会优先检查社区配装。合并后同时检查新选船和“已登舰后重新识别”两条路径。对运输、海盗、平时及战时战斗分别派工，核对最终母版 ID、实际 hullTypeID、岗位和难度；重启及补船后仍按同一审核策略选船。保留上游任务吨位及战术约束。
4. **回归测试。** 扩展 tests/progression-fits.test.cjs 中现有的船池断言，使旧母版丢失和新母版不可达都能报错。运行 `node --test tests/progression-fits.test.cjs tests/job-hulls.test.cjs tests/multi-doctrine-and-tactical-ai.test.cjs`。随后在步骤 14 的测试档走一次真实派工，单独记录候选被拒是因为技能、供货、装配还是任务风险。

**经济验收（联动步骤 08–12）**　抽查同一艘船的 T1 配发和个人 Meta/T2 升级：正确区分钱包、机库与真实卖单库存。制式 Rig 需求能沿蓝图产生具体打捞件缺口；弹药与无人机纳入军团补给。对一次缺件反复调度，需求数量不叠加，Blacked 只显示需求或执行玩家已排的工单。按每批母版分别记录审核数、可出勤数和阻塞原因，再扩大启用范围。

## 03　建立部署配置，隔离新档初始化

**改哪里、怎么做**　从 `playerBotConfigurationRuntime.js`、LiveBudget、Dashboard Settings 和 compose 的实际读取点列出配置键、来源、默认值与生效时机。Dashboard 设置目标 280、提高 maxOnline/liveBudget、关闭 GM 辅助、旗舰与 PI 派工；在支持对应开关的部署层关闭额外 WorldSeed、自动雇佣（EVEJS_PLAYER_BOTS_HIRING=0）、自动改盟（allianceMode=0、TradeDeals）。若 TradeDeals 开关同时关闭其他交易行为，记录受影响范围并优先使用可单独关闭改盟的入口。固定名单生成前暂停自动补员。把玩家团额外利润上缴比例 EVEJS_PLAYER_BOTS_PLAYER_CORP_PROFIT_SHARE_PERCENT 设为 0。找不到有效配置键时，追到调用者，补最小配置入口；不改公共默认值。

**验收**　在空测试档重启后读回有效配置，并观察一次调度、混编与雇佣触发：无 PI 作业、旗舰采购、额外招募或改盟。另用未启用 Villager 配置的实例对照默认值。后续所有开局资产按新档标识、所有者与资产用途记录一次性发放，已有回执可重跑。

## 04　按方案 B 建军团、联盟和固定成员

**改哪里、怎么做**　读取 `../stash-portrait-pack/portrait-groups.json`，以组 ID 与 stashId 关联 StashCatalog、playerBotRuntime、玩家入团和上游联盟接口。先在新档建立 Villager9 角色（技能在步骤 05 恢复），建立军团与联盟，再按指定成员加入。玩家 Villager9 任 Blacked CEO，另计于 280 人之外。其余 13 团任命 bot CEO。以下星系按指定的 NPC 站点建档。

| 联盟 | 组 ID / 军团 / bot 人数 / HQ |
|---|---|
| Vixen Group（63） | 1 Blacked 18 Airaken（行政 HQ 60000529，Oijanen 为玩家基地）；10 Blacked Raw 23 Olo；5 Deeper（DEEP）22 Maila |
| Anal Vids（75） | 4 Giorgio Grandi（GIO）26 Urlen；12 NRX-Studio（NRX）26 Itamo；7 Angelo Godshack 23 Hykkota |
| Fuck You Cash（71） | 6 Lubed 22 Vattuolen；3 Holed 21 Sakkikainen；2 Tiny 4K（T4）19 Obe；11 Facials 4K（F4）9 Otsela |
| Sticky Dollars（71） | 8 All Anal 22 Tuuriainas；13 True Anal 20 Hurtoken；9 Nympho 16 Uemon；14 Swallowed（SW）13 FDZ4-A（Geminate） |

现行 NPC 站点及四个缩写调整见 `deploy/villager-headquarters.json`。已有名册使用 `tools/playerbots/apply-villager-headquarters.cjs` 更新行政 HQ 和成员的作业驻地，再执行步骤 07。

使用实际静态宇宙数据逐站核对指定 HQ 所属星域、可停靠地点与办公室。若指定地点与两域限制冲突，列出实际星域与候选站交用户选择，不静默换名。应用已有军团/联盟图标，两枚待补图标为 Angelo Godshack 与 Holed。CorpOrders、CorpMix、Director 中跳过不启用的 planetary，尤其检查上游“每种岗位至少一人”的分配路径。其余岗位按本团 Standing Orders 安排，玩家团沿用上游手动管理。

**验收**　持久化读回 280 个唯一演员、280 个 bot、14 团、4 盟，四盟人数为 63/75/71/71，逐个 stashId 对上所属团。Blacked 共 19 人含 CEO。每团至少一名已指定为步骤 07 指挥舰驾驶员的矿工，小团也有采集、制造或委托采购的可用路径。重启、混编、跨日后名单和联盟归属一致。

## 05　恢复玩家技能，设置建筑与区域策略

**改哪里、怎么做**　以 `../nas/villager9-skills-20261202.json` 为权威输入，核对 `../nas/import-character-skills.js` 的读入与写回。按新档角色身份写入 typeID、level、精确 SP，并按原生格式恢复训练字段；旧文本只作参考。通过 EveJS 建筑与军团接口创建 Blacked 名下 Oijanen Keepstar、BWF-ZZ Sotiyo，行政 HQ 设在 Airaken VI - Moon 3 - Hyasyoda Corporation Mineral Reserve（60000529），距 Oijanen 一跳。Oijanen 无 NPC 站，Keepstar 的所有权及服务使用分别验收。两座建筑的访问及服务权限由玩家在游戏 profile 中管理。RegionPolicy 与 HQ/选站/市场路由分开判断过境、作业、驻扎和实际服务访问。两星系保留给玩家设基地；外团在 profile 允许时可到站使用服务。开档阶段经济活动只在 The Forge 和 Geminate（后续按步骤 15 扩区），允许过境及邻近 HQ 采本域缺失资源后运回。检查上游 caretaker 维护能力，保留玩家对库存与服务权限的控制。

**验收**　逐 typeID 比较 195 条记录、合计 105,884,728 SP；旧角色 ID 仅作来源标识。读回建筑类型、owner、HQ、数量。用外团驾驶员分别测试 profile 允许及拒绝时的停靠和服务访问；在域外拒绝下单，但合法过境、采矿返回两域可完成。二次启动不重复造站。

## 06　生成 v4 市场，加吉他例外

**改哪里、怎么做**　在测试市场使用 EveJS `tools/market-seederv4` 生成 Iron Man 底库，再扩展 `tools/playerbots/seed-jita-custom.py`。保留底库原始 NPC 站点、数量与回购。吉他 4-4 加入全套可作为市场 BPO 出售的原图，按基准价一折；两种技能注射器按快照一折，仅卖、无限量；PI P1–P4 与 T2 中间材料按 v2 快照 1 倍无限量。基础 T1 矿物、T1 弹药和无人机用欧服快照价、小批量开局库存。输出逐 typeID 的原价来源、折扣、初始数量和缺价条目；排除 BPC、T2 成品与误分物品。冷启动具体数量作为部署清单参数。无可靠价格的条目列入缺口，不按零价上架。

**验收**　比较 v4 原库与补种后的订单集合，新增或覆写只发生在声明的地点和品种；按类别抽查价格、可成交数量及注射器无补种买单。实际吃掉一笔浅库存，重启不会补满。重复执行初始化不能重建已有交易库、删除玩家订单或重新填满已售库存。

## 07　发放船、技能、启动资金

**改哪里、怎么做**　从 Provisioning、StarterOrca、FitResolver、FitSkills 与配装数据进入。14 团各发 10 亿 ISK、一艘完整 Porpoise 和对应驾驶员技能；该驾驶员从本团矿工中选。个人不普发 10 亿。战斗员用 `../Phase2-Fittings-Review/eft/drake.eft`，普通矿工用 `venture-safe.eft`，商人用 Iteron Mark V；按实际岗位配足驾驶、操控、弹药、无人机和技能。核对自动 GM 配装、自动 Orca 与旧开局资金调用，避免同一人经两条路径领两次。完整指挥舰配装见附表。

**验收**　开局发放流水合计 140 亿 ISK 和 14 艘 Porpoise，包括 Blacked 的一份。按角色抽检实际登舰、模块上线、货舱装填与首次出勤；逐团用原生模块接口验证指挥驾驶员具备激活资格，抽一艘手动激活两门脉冲、核心和压缩机。中断后重试不重复给钱、给船、给技能。

## 08　接通税收、所有权与 Blacked 边界

**改哪里、怎么做**　核对原生赏金/任务结算入口、CorpEconomy、CorpHangar、IndustryChain、HqSteward、CorpDeposit 和钱包 journal。14 团的 bot 均按 NPC 赏金及任务应税收入的 50% 入团库，只扣一次。Blacked 关闭 75% 累计净利润额外上缴。**Blacked 的生产队列、库存处置和分红由 Villager9 管理**：bot 可按玩家工单取料、交付、按许可使用机库和维护建筑；自动选品、清仓、化矿、动用储备或分红的入口必须跳过玩家团。保持上游玩家团队列与机库分部权限。其余 13 团每 4 小时平分一次可分余额给本团 bot。可分额为 max(0, 可用现金 − 已承诺未支付的工单和补给 − 10 亿)；已转入托管的资金不重复扣。按团、结算期及成员记录支付回执，处理重启、部分支付及最小货币单位尾差。

**验收**　一笔 100 万应税收入个人和团各得 50 万；Blacked 跑过利润结算周期没有第二笔 75% 扣款。自治团可用 16 亿、未付承诺 2 亿时本期合计分 4 亿；低于底线时分零。对相同结算期重试不重付。给 Blacked 注入同样余额并放一件可化矿的富余装备，跨期后两者由玩家掌握；再手动排一张工单，bot 能取料开工交付。

## 09　统一挂单与运输结算

**改哪里、怎么做**　追踪 Trade、TradeRun、Economy、IndustryCycle、IndustryChain、装备升级与战利品出口的挂单、即时成交及撤单调用。13 团的 loot、矿物与富余产出归军团，由军团创建有资金的买单和有实物的卖单；贸易员代运并向已有买单交货。所有 bot 包括 Blacked 成员都禁止创建个人挂单；允许用个人资金即时买到 Meta/T2 升级件与注射器，未成交余量不得变成个人挂单。玩家手工下单照常。复用 #44 军团买单交付（flag 62）及 CorpHangar 搬运路径，分别核对付款方、物主、交付站与机库分部。

**验收**　一次跨团部分成交、余单撤销、重启继续运货，按订单 ID 核对托管、退款、税费、货物和最终团库。个人买升级件只扣个人钱包，无残余挂单。检查全部由 bot 自动创建的未结及已结订单 owner 均为军团；玩家团没有未经授权的自动订单。回归 #44 的 corp-buy-order-deliveries 测试与现有 trade-run 测试。

## 10　按需求排产、采购、配发和回收

**改哪里、怎么做**　以 ProductionDemand、IndustryChain、CorpHangar、FitResolver 及配装升级入口共用一份可用库存。按在役 fitting、实际消耗/损失和已承诺工单推算缺口，扣除现货、在制品、在途和未交买单。按角色生产/采购并配发 T1 船与基本装；个人升级后归还旧船和旧装。自治团先复用，每种已持有的船/装备留一份，再处理富余。军团供应弹药、无人机、两种脉冲弹药及重水；无人机按损失补，重水从冰矿精炼或采购取得。比较现成卖单的**到站成本**与制造成本 × (1 + 允许利润率)。利润率在 10%–100% 内随机，随队列拥挤度上升；每工单锁定一次并展示。低于门槛则采购加运输，无足量卖单则为剩余需求排产。Blacked 只执行玩家排的队列。

**验收**　同一条 Drake/无人机/弹药需求分别验证便宜现货、部分现货和缺货；反复调度不会为同一需求同时足额采购和制造。用市场购买的 BPO 在 Div 3 重复生产，钱包只付一次购图费；T2 掉落 BPC 单独跟踪剩余 runs。战斗损失、换装、无人机损失分别触发合理补给，入库的旧件可供下一位领取。运行 `node --test tests/industry-chain.test.cjs tests/market-driven-production.test.cjs` 并核对实际工单。

## 11　设置库存目标、卖价与回收底价

**改哪里、怎么做**　在 Economy、CorpDeposit、TradeRun 与市场统计入口使用同一份储备策略。自治团矿篮按附表，从 100 份逐步按工业吞吐提高至 1000 份；打捞件从 1 倍升至 10 倍。开局目标仅代表需求，不凭空发矿。优先为在制工单留料，只有报价便宜且留足现金才收储；富余挂卖或运往买单，现金不足可卖未占用储备。成交估值排除同团自成交与 NPC 种子单，样本不足按 v2 快照 × 200% 回退；采购仍可吃实际存在的 v4 或吉他补种卖单。卖单时长 1 天，未成交按市场外部最低卖价下调 5% 重挂。外部卖单为空时使用估值作报价起点。滞销品报价低于真实化矿净值时，对可化矿数量执行回收，并在现金和可用容量范围内按化矿净值挂收购单。下单前计入税费、运输和手续费，避免自己的订单反过来压自己的价格。

**验收**　用无成交、仅 NPC 成交、同团成交、外团成交四组输入回放报价。验证卖单部分成交后只重挂剩余量；分别在底价两侧验证继续出售或化矿。已绑定生产的材料、保留的一份装备与 Blacked 库存均不会被自动回收。记录估值样本、快照来源、净值与每笔材料去向。

## 12　贯通 Porpoise 矿队和真实精炼

**改哪里、怎么做**　依次走 Operation → FleetCommand → Inventory → CorpDeposit → 原生 reprocessingRuntime；使用 EveJS 原生模块、无人机、压缩、库存和精炼权威接口。保留当前无矿枪指挥舰识别及矿工向 FC 舰队舱转矿的路径。在 FC 的等待分支执行指挥工作。按以下顺序逐段验证，上一段产物就是下一段输入。

| 顺序 | 修改与验收 |
|---|---|
| 1 出勤 | 无矿枪 Porpoise 能担任 FC 并与 Venture 抵达同一矿点，不停在“等待采矿激光器”。 |
| 2 核心与加成 | 从燃料舱 133 扣重水；两门脉冲各装一种 charge，用矿工实际属性前后值及弹药扣减核对覆盖、持续时间。返航先关核心并等待周期结束；缺燃料能返回补给。 |
| 3 无人机 | 下矿时放 5 架 Mining Drone I；遇敌先回收，再放 5 架 Vespa I；敌退后切回。记录在外数量、带宽、损失与补领，无重复生成。 |
| 4 压缩与转运 | 矿工向 FC 的 155 舰队舱实际交矿，按权限、矿种和容量调用 Handle_CompressItemInSpace，转入 134 矿舱。用输入批次、压缩产物、剩余原矿和占用体积验证；155 满、134 满分别触发转舱或返航。 |
| 5 卸货 | 靠站后卸出 134 与 155 内属于该批次的矿，保留无关货物，实际进入军团机库。用真实 owner 与交付回执防重复归仓。 |
| 6 精炼 | 解除 fullOreYield 对军团访问、maximumOreQuantity 和报价的捆绑。保留权限及处理量检查，报价与结算均走原生设施、技能和改装件公式。自治团按生产储备精炼，移除“全矿物均有盈利外部买单”前置条件。用同一角色、同矿、两种设施比较实际结果；部分精炼后原矿余量正确，产物归团。 |

**整步验收**　观察连续两趟作业，至少一趟发生战斗切机、补重水或补弹。逐段对账至一张消耗该批矿物的工单。验证 Blacked 时，由玩家指定库存处理操作；自治团自动精炼策略不得接管玩家库存。

## 13　建筑与工业供给，补充 Dashboard

**改哪里、怎么做**　复用 StructureRuntime、#40 StructureFit/HqSteward、IndustryChain 与现有 Industry 页。自治团先核对 v4 实际供货，建筑包缺货时采购蓝图、用料制造并运输；从冰矿精炼物和吉他 PI 按原生配方生产四族燃料块，caretaker 按实际建筑服务需求续燃料。T2 按掉落的 2-run BPC、吉他 PI/T2 中间品和真实工单跑通。Villager 关闭 bot 月矿调度、选点和月矿专用装备配发，T2 中间品从市场购买。全自主反应/发明和旗舰不列为开档依赖。后续设施升级另评估：用步骤 12 的实际产率、矿量、运费、燃料和建造成本判断使用或建造精炼厂是否划算。

在 `addons/playerbots/dashboard/js/view-industry.js` 和已有统计 API 展示团库船、装备、耗材、目标/缺口、在途、承诺现金、生产队列与本单利润率。保留 view-market.js 的只读用途。Blacked 展示手动队列与玩家管理状态。

**验收**　验证四种燃料配方可下单，用实物完成至少一条“采冰 → 精炼 → 造块 → 运抵 → 服务续航”；在测试档让一个自治团实际建造并启用建筑。做一件亚旗舰 T2 物品，核对 BPC runs、投入与交货。Dashboard 的一个团、一种船、一项耗材逐项与服务端真实库存及工单对账。玩家团仍可通过正常游戏入口管理建筑 profile。

## 14　全规模试运行，交付新档

**改哪里、怎么做**　在候选安装上运行对应的合并、经济、舰队、市场、manifest 测试，再用新档从步骤 03 完整演练。通过 Dashboard 逐档提高在线预算，记录每档实际同时在线、正在工作人数、调度延迟和积压。选择能持续推进工单、矿队和战斗的最高稳定设置，保存为部署值。覆盖一次 4 小时分红、一次跨日卖单过期与雇佣触发、一次停服重启。正式重开是单独的部署操作，切换前确认目标实例及新档卷，保留原实例可回退。

**交付验收**　提交可复现的版本与配置、逐团名单及资产读回、Villager9 逐技能比对、买卖双方流水、一次采矿至补船的完整记录、Blacked 手动队列与 profile 的游戏内结果。确认重启后 280 人无增减、14 艘开局指挥舰无重复发放、两座玩家建筑归属正确。标明哪些路径有真实成交/库存记录、哪些只通过单元测试；后者不能代替对应的新档验收。

## 15　经济成熟后的可选扩区与迁团

**开档时预留（步骤 03–05）**　将 The Forge + Geminate 作为 Villager 初始经营区配置。所有选站、市场扫描、买卖单、工业与运输规划经 RegionPolicy 判断，并传入军团身份；没有单团配置时继承部署范围。现有 EVEJS_PLAYER_BOTS_ALLOWED_REGIONS 是全局限制，HQ 选站另有固定 Forge 的逻辑。把方案 B 的初始 HQ 分配限制在首次建团；重启需读取持久化 HQ。跨域过境、近邻采矿与当地经营沿用各自规则。此阶段只统一配置读取及“首次建团”判断，暂不开发自动扩张、自动选址或迁团调度器。

**何时启动**　由玩家在 Dashboard 查看成交、补船、库存和燃料供应后决定时间、目标地区及试点自治团。可先给一团开放新域市场和物流，在原 HQ 接单并运货；只有决定在新域长期驻扎时才迁 HQ。扩大全局可选范围时保留其他团原有范围；Blacked 的 HQ、库存和两座建筑 profile 仍由玩家管理。

**怎么迁**　在 RegionPolicy、CorpHangar、IndustryChain、TradeRun 和 Director 核对新旧站点。先确认目的站可停靠、有办公室、可用服务与可达物流，暂停试点团在旧总部新开工单；列出旧站现货、蓝图、订单托管、在制品、在途和成员驻地。复用正常军团迁 HQ 入口：当前 EveJS 的 Handle_MoveCorpHQHere 要求有持久化总监权限的角色停靠目标 NPC 站，只更新军团站点、星系并刷新会话。若目标是玩家建筑，先验证对应版本是否有支持的入口；可先设 NPC 行政 HQ，按 profile 使用建筑生产。新任务使用新驻地；旧订单在原站结算或撤单退款，在制品原地完工，通过实际航行和运输搬运成员、船、蓝图及货物。旧站义务清完后再收窄旧区经营权限。

**验收**　在测试档仅给一团开放第三个星域：该团能在那里成交，其他团仍限原两域；只扩经营区时 HQ 不变。迁 HQ 前在旧站各留一张部分成交单、一项工业工单和一批矿。迁后查三者仍可定位，完工、退款和运抵各记一次；重启后 HQ 不被初始名单改回，试点团能在新站完成一次采购、制造与配发。核对钱包、托管、库存、在途与搬运损耗，确认未搬物资仍在原站，未给试点团重复发船、发钱或补种整个市场。试点失败时关闭新增业务、结清在途后再决定是否迁回。

## 附表 A　自治团储备

每份矿篮为 Tritanium 1000、Pyerite 300、Mexallon 100、Isogen 30、Nocxium 5、Zydrine 2、Megacyte 1、Morphite 1。下列数量是一倍打捞件目标，未列品种目标为零。

  - 护盾改装件核心：`Malfunctioning Shield Emitter` 40、`Burned Logic Circuit` 40、`Charred Micro Circuit` 30、`Ward Console` 20、`Intact Shield Emitter` 10、`Logic Circuit` 10
  - 装甲/通用电子核心：`Armor Plates` 40、`Tripped Power Circuit` 40、`Alloyed Tritanium Bar` 30、`Tangled Power Conduit` 20、`Intact Armor Plates` 10、`Power Circuit` 10
  - 武器/无人机/工程核心：`Smashed Trigger Unit` 25、`Fried Interface Circuit` 25、`Broken Drone Transceiver` 20、`Melted Capacitor Console` 20、`Contaminated Lorentz Fluid` 20、`Contaminated Nanite Compound` 15

## 附表 B　每团 Porpoise 发放清单

```text
[Porpoise, EHP, Boosting + rat]

Drone Damage Amplifier II
Damage Control II

Large Shield Extender II
Large Shield Extender II
Multispectrum Shield Hardener II
Multispectrum Shield Hardener II

Medium Industrial Core II
Medium Asteroid Ore Compressor I
Mining Foreman Burst II, Mining Laser Optimization Charge
Mining Foreman Burst II, Mining Laser Efficiency Charge

Medium Core Defense Field Extender II
Medium Core Defense Field Extender II
Medium Core Defense Field Extender II

Vespa I x5
Mining Drone I x5

Mining Laser Efficiency Charge x1000
Mining Laser Optimization Charge x1000
```

燃料舱随船发 12,000 单位 Heavy Water。配装验证使用当前 SDE 与游戏服务，核对船 42244、工业核心 62591、压缩机 62622、脉冲 43551、弹药 42830/90733、重水 16272。Neon 的核算参考为 CPU 418/437.5 tf、PG 396/525 MW、校准 225/400、无人机舱 75/125 m³、带宽 50 Mbit/s；核心参考消耗 250 重水/75 秒。技能按实际装配和激活要求补齐（含 CPU Management V、Drones V、工业核心、压缩与采矿指挥技能），以真实驾驶员上线并运行一个周期作为验收。
