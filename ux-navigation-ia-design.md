# 导航与信息架构优化方案

> 目标：把「功能找不到」变成「一眼看见 + 一次搜到」。
> 范围：`webui/` 前端导航层，不改后端 API。

---

## 一、现状盘点

### 1.1 功能总量

| 域 | 功能块 | 现在住哪 |
|---|---|---|
| 会话 | 对话、运行轨迹、审批、上下文、附件、反馈、会话管理 | 主界面 |
| 运维 | Wiki、监控、巡检、报表、数据源、变更、自动处置、Agent 接入、备份版本、任务（10 个） | 抽屉 `OpsDrawer` |
| 平台 | 运行监控（用量/费用/失败/积压）、审计日志 | 抽屉 `DashboardDrawer` |
| 知识 | 知识文档、项目记忆 | 抽屉 `KnowledgeDrawer` |
| 自动化 | 定时任务、通知渠道 | 抽屉 `AutomationDrawer` |
| 专家 | 专家库、Agent、资源 | 抽屉 `WorkshopDrawer` |
| 配置 | 模型、连接（服务器/节点/链路/口令/交互）、外部应用、MCP、自定义工具、运行审批、命令策略、知识检索、监控、外观、高级诊断（11 项） | 设置页 |

合计约 **40 个功能块**，分布在 1 个主界面 + 7 个全屏抽屉 + 1 个设置页里。

### 1.2 五个结构性问题

**P1｜入口太窄：全部工具只挂在左下角一个图标上**

`SessionSidebar.tsx:741-918` 里，唯一的功能总入口是「工作台」图标 → Popover → 「更多工具」。整个运维控制台（10 个模块）只是「更多工具」里的一行文字「运维 Wiki」。

从冷启动到「巡检」：`工作台` → `更多工具` → `运维 Wiki` → `巡检` = **3 次点击 + 一次"请选择项目"空态**。

快捷区只放了 3 项（监控/自动化/知识库），而运维主战场（巡检、变更、处置、备份）全在二级。

**P2｜命名互相踩：同一个词指至少两个东西**

| 词 | 出现处 1 | 出现处 2 | 出现处 3 |
|---|---|---|---|
| 监控 | 监控与审计（平台用量） | 运维控制台→监控（服务器指标） | 设置→监控与计费（只有说明 + 跳转按钮） |
| 知识库 | 知识库与项目记忆（文档/记忆） | 运维控制台→Wiki（项目手册） | 设置→知识库（Embedding 检索配置） |
| 项目 | OpsDrawer 顶部「项目」下拉 = **工作区** | 同屏「添加服务器到项目」= **服务器** | 设置里 `projects` 变量实为 `ServerTargetInfo[]` |
| 工作区 | 左栏「空间」分组 | 设置/自动化里叫「项目」 | 顶栏叫「工作区」 |

`OpsDrawer.tsx:2503-2530` 是最好的证据：同一个 `Space wrap` 里，左边「项目」选的是 workspace，右边「添加服务器到项目」加的是 server。

**P3｜载体过重：抽屉承载了本该是页面的东西**

- `OpsDrawer.tsx` **4015 行**，宽 `1560px`，**10 个横向 Tab**（`OpsDrawer.tsx:2556-2606`）。1280 宽屏下横向 Tab 会折成「…」，等于再藏一层。
- 7 个抽屉之间没有互相跳转，也没有"我在哪"的全局定位。
- 全站无路由（`package.json` 无 router）：抽屉状态只在内存里，**刷新即丢、无法深链、无法分享**。

**P4｜层级混乱：设置页在兼职做功能入口**

- 「命令执行策略」同时在工作台「更多工具」和设置「运行策略」。
- 「知识库」「监控」同时是工作台快捷操作和设置项。
- `MonitorSection.tsx` 整个页面只有 4 行只读文案 + 一个「打开监控面板」按钮——说明功能主体在别处，设置页只是块跳板。

**P5｜没有兜底检索**

设置页有搜索框（`SettingsPage.tsx:412`），主界面没有。全站只有 `⌘B` / `⌘J` 两个快捷键（`useLayoutController.ts:159-173`），没有 `⌘K`。功能一多，找东西只能靠背菜单树。

---

## 二、目标信息架构

### 2.1 三层模型

```
L0 会话层   我在这里干活       对话 · 运行轨迹 · 上下文面板
L1 对象层   我在管什么         工作区 · 服务器 · 知识
L2 平台层   系统怎么运转       运维 · 用量 · 自动化 · 工具 · 策略
```

现在的结构把 L1/L2 全塞进了 L0 的一个角落（左下角图标），所以"干活"和"管理"混在一起。

### 2.2 目标导航（左栏一级 → 二级页）

```
[+] 新建会话
╭─ 会话 ────────────────────╮
│ 置顶 / 今天 / 工作区分组    │
╰───────────────────────────╯
─────────────────────────────
▣ 工作区      文件、目录、会话归属
▣ 服务器      连接/节点/链路/口令/数据源/Agent
▣ 运维        监控/巡检/变更/处置/备份/报表/Wiki/审计/任务
▣ 知识        文档/记忆/检索设置入口
▣ 自动化      定时任务/通知渠道
▣ 专家        Agent 角色与能力包
─────────────────────────────
⌘K 搜索        设置        ?  帮助/功能地图
```

要点：
- 一级入口从 **1 个（popover）** 变成 **6 个常驻项**，任何功能 ≤2 次点击。
- 「运维」页内部用**左侧二级导航**，不用 10 个横向 Tab。
- 设置只保留"配置"，不再出现「打开监控面板」这类跳板。

### 2.3 运维页拆分（原 OpsDrawer 10 Tab → 4 组）

| 新分组 | 吸收的原 Tab |
|---|---|
| 资产 | 数据源、Agent 接入 |
| 巡检与告警 | 监控、巡检、自动处置 |
| 变更与恢复 | 变更、备份版本 |
| 产出 | 报表（含容量）、Wiki、任务 |

---

## 三、命名统一（一次定死，全站替换）

| 概念 | 唯一叫法 | 废弃说法 |
|---|---|---|
| workspace | **工作区** | 空间、项目 |
| server target | **服务器** | 环境、项目、主机 |
| 当前会话绑定服务器 | **当前服务器** | 环境 |
| 平台用量/费用 | **用量** | 监控、监控与计费 |
| 服务器指标/告警 | **服务器监控** | 监控 |
| 文档 + 记忆 | **知识库** | 项目记忆（作为子页） |
| 自动生成的运维手册 | **运维手册** | Wiki、知识库 |
| 审批与预算 | **审批与预算** | 运行与审批 |

必须改的三处文案：
1. `OpsDrawer.tsx:2507` 「项目」→「工作区」；`2518`「添加服务器到项目」→「添加服务器」。
2. `DashboardDrawer.tsx:723` 「监控与审计」→「用量与审计」。
3. `SessionSidebar.tsx:233-241` `workspaceToolLabel` 里的「监控」→「用量」（其余标签随之调整）。

---

## 四、改造清单（按优先级）

### P0｜一天内可上，纯前端、零后端改动 —— ✅ 已实施

| # | 改动 | 文件 | 验收 |
|---|---|---|---|
| 1 | 命名统一（第三节全部文案） | `OpsDrawer` `DashboardDrawer` `SessionSidebar` `NAV_ITEMS` | 全站搜索无「空间/环境（指服务器）」，无重名「监控」 |
| 2 | 工作台 popover 改为**直接入口**：底部一排 icon+文字（工作区/服务器/运维/知识/自动化/专家/用量/设置） | `SessionSidebar.tsx:741-918` | 到「巡检」点击次数 3 → 1 |
| 3 | 新增 **⌘K 命令面板**：索引导航页、设置项（`NAV_ITEMS` 已有 label/hint）、服务器、工作区、会话、定时任务；支持"新建会话/开巡检"动作 | 新增 `app/CommandPalette.tsx` + `useLayoutController` 注册快捷键 | 任意功能可被搜到并跳转 |
| 4 | 空态修复：`OpsDrawer` 未选项目时，展示工作区卡片（点即进入 + 新建），而不是一行 `Empty` | `OpsDrawer.tsx:2528` | 新用户不查文档也能进 |
| 5 | 侧栏常驻搜索入口（打开 ⌘K 面板） | `SessionSidebar.tsx` | — |

实施记录见第七节。

### P1｜3-5 天，结构调整

| # | 改动 | 说明 |
|---|---|---|
| 6 | **抽组件**：把 `OpsDrawer` 的 4 组内容拆成 `ops/AssetsPanel` `ops/InspectionPanel` `ops/ChangePanel` `ops/OutputPanel` | 4015 行单文件先拆，再换载体，避免一次改崩 |
| 7 | 运维从抽屉升级为**全屏页 + 左侧二级导航** | 保留 Drawer 作为"快速看板"入口可选 |
| 8 | 设置侧栏重排：模型与工具 / 连接与安全 / 知识与记忆 / 系统 | 「监控与计费」「知识库」改为纯配置，去掉跳转按钮 |
| 9 | **hash 路由**：`#/ops/checks?ws=xxx`，抽屉/页面状态同步到 URL | 刷新不丢、可分享、⌘K 跳转统一 |
| 10 | 服务器配置从设置页移出（连接管理 → 「服务器」页），设置只留默认值 | 运维最常用配置不该藏在设置第 3 层 |

### P2｜打磨

| # | 改动 |
|---|---|
| 11 | 功能地图页（`?` 入口）：一页列出全部能力，可被 ⌘K 搜到 |
| 12 | 首次使用引导：右侧「下一步」清单（配模型 → 连服务器 → 跑第一次巡检） |
| 13 | 导航埋点：记录每个入口点击次数，用真实数据决定哪些低频项收进「更多」 |
| 14 | 会话内建议卡片扩展：把巡检、变更、查知识库做成可点击任务（现只有 `SUGGESTIONS` 4 条） |

---

## 五、风险与注意事项

1. **别一次改完**：先 P0 的文案 + 入口（可当天验证），再动 `OpsDrawer` 结构。它内部耦合了大量 Modal/Table 状态，直接搬会连带回归。
2. **抽屉 → 页面迁移期并存**：`AppDrawers.tsx` 用 `Suspense` + 条件渲染，迁移时保留旧抽屉可回退，灰度切换。
3. **`projects` 变量名是历史债**：类型是 `ServerTargetInfo[]`，语义是服务器。改名会牵动 7 个文件，建议单独一次提交，不与 UI 改动混在一起。
4. **不要引入完整 router**：hash 路由足够，Electron 打包下也更稳。

---

## 六、怎么判断优化生效

| 指标 | 现状 | 目标 |
|---|---|---|
| 冷启动 → 进入巡检 | 3 次点击 + 空态 | 1 次点击 |
| 功能可被搜索到 | 仅设置页内 | 100% 一级功能 |
| 刷新后位置保留 | 否 | 是 |
| 「找不到某功能」类反馈 | 主观 | 按导航埋点定位 Top5 隐藏项 |

---

## 七、P0 实施记录（2026-10-28）

### 实际改动

| 文件 | 改动 |
|---|---|
| `webui/src/app/SessionSidebar.tsx` | 删除「工作台」「设置」两个 Popover，改为底部常驻：搜索入口 + 4×2 网格（工作区/服务器/运维/知识/自动化/专家/用量/设置）。领域包导航项自动追加，不覆盖已有入口。 |
| `webui/src/app/CommandPalette.tsx`（新增） | ⌘K 命令面板：功能、设置项、工作区、服务器、会话五组统一检索，↑↓/↵/esc 可用。 |
| `webui/src/App.tsx` | 注册 ⌘K 快捷键，挂载命令面板。 |
| `webui/src/styles/context-shell.css` | 新增 `.side-nav*` 样式（含折叠态单列）。 |
| `webui/src/styles/command-palette.css`（新增） | 命令面板样式。 |
| `webui/src/styles/ops-console.css`（新增） | 运维控制台工作区选择卡片。 |
| `webui/src/components/OpsDrawer.tsx` | 标题「运维 Wiki 与控制台」→「运维控制台」；「项目」→「工作区」；「添加服务器到项目」→「添加服务器」；空态改为工作区卡片；打开时继承当前工作区（`defaultWorkspaceId` 之前声明但未使用）。 |
| `webui/src/components/DashboardDrawer.tsx` | 标题「监控与审计」→「用量与审计」；Tab「运行监控」→「用量概览」。 |
| `webui/src/components/settings/shared.tsx` | 「监控与计费」→「用量与计费」，描述改为指向「用量」页。 |
| `webui/src/app/ComposerArea.tsx` / `useAppController.ts` | 「未选择环境」→「未选择服务器」；默认标签「全部环境」→「全部服务器」。 |
| `webui/src/extensions/ops.ts` | 导航项「运维 Wiki」→「运维控制台」。 |

### 与原方案的偏差

1. **8 个入口而不是 7 个**：多出「用量」。原「监控与审计」只存在于工作台快捷操作里，去掉 popover 后必须给「平台用量/费用/审计」一个归属，独立成「用量」比塞进「运维」更准确（一个管服务器，一个管平台自身）。
2. **主题快捷切换不再在侧栏**：原设置弹层里有「外观 → 浅色/深色/跟随系统」。去掉弹层后统一走 `设置 → 外观`，避免再造一个小弹层把功能藏回去。
3. **折叠侧栏**（⌘B，64px）下网格自动变单列、隐藏文字，只留图标。

### 踩坑记录

`.nav-rail` 这个类名在 `tokens-sidebar.css:101` 已被占用（旧的 56px 竖排图标栏，含 `.rail-item`/`.rail-brand`）。新导航最初复用了这个名字，导致被强制成 56px 宽、`align-items: center`，图标和文字挤在一起。最终改名为 `.side-nav*` 避开。**以后新增全局类名前先 grep 一遍。**

### 遗留（进 P1）

- Wiki 正文里的「项目概览」文案来自后端生成（`backend/src/ops_agent/ops/wiki.py:273,390`），前端未动，需后端一起改并考虑历史页面标题迁移。
- `.workspace-nav` / `.workbench-menu*` 样式已成死代码，P1 拆 `OpsDrawer` 时一并清理。
- 无路由仍未解决：刷新丢位置、不能深链。

### P0 修订（同日，按实际使用调整）

用户反馈后做了三处调整，方向比首版更贴近真实使用：

| 调整 | 原因 | 实现 |
|---|---|---|
| **移除「工作区」导航项** | 工作区的增删改已经在侧栏「工作区」分组上完成（分组头 `+` 打开 WorkspaceDrawer，分组 `...` 可重命名/移除），独立菜单是重复入口 | `SessionSidebar.tsx` 的 `coreNavItems` 删掉 workspace 项；WorkspaceDrawer 仍可从分组 `+` 和顶栏「管理工作区」进入，未成孤儿 |
| **改为竖排列表**，核心三项置顶 | 用户提供参考样式（图标 + 文字、行高 ~34、悬停整行高亮）；运维 Agent 最关心服务器/运维/自动化 | `.side-nav-item` 列表布局替代 4×2 网格；顺序：服务器 / 运维 / 自动化 ─ 知识 / 用量 / 专家 ─ 设置（两条分隔线分出主次） |
| **恢复「设置」Popover** | 外观（浅色/深色/跟随系统）属于低频但需要顺手可达的功能，不该埋在设置页第二层 | 设置行改为 Popover：设置中心（含副标题）+ 分隔线 + 外观三选一（带勾选，切换即时生效） |

顺带：⌘K 搜索入口从导航行移到品牌行右侧的放大镜图标（`pane-brand-action`），导航区不再被搜索行占高度；`CommandPalette` 同步移除「工作区」功能项（保留「工作区」分组用于切换当前工作区）。

最终侧栏结构：

```
[⚡ Ops Agent]            [🔍] [☰]
任务 (n)                     +
工作区 (n)                   +
  ...
────────────────────────────
[云] 服务器
[扳手] 运维
[日程] 自动化
─────
[书] 知识
[图表] 用量
[人] 专家
─────
[齿轮] 设置  → Popover：设置中心 / 外观
```

### P0 修订二：收敛成「三主 + 三辅」

#### 1. 侧栏只留三个核心模块

```
[⚡ Ops Agent]            [🔍] [☰]
任务 (n)                     +
工作区 (n)                   +
────────────────────────────
[云] 服务器          ← 600 字重
[扳手] 运维
[日程] 自动化
────────────────────────────  ← border-strong
[书] 知识   [人] 专家          [⚙]
```

- 文字 `font-weight: 600`；图标加 `stroke: currentColor; stroke-width: 0.9px` 增重，并用 `--text-secondary` 而非 faint。
- 知识 / 专家 / 设置降为同一行的工具行：`flex: none` 左对齐，齿轮 `margin-left: auto` 贴右；上方用 `--border-strong` 分割线，明确「这三个不是一级模块」。
- 设置改为 antd `Dropdown` + 嵌套菜单，二级「外观」→ 三级「明暗模式」→ 浅色/深色/跟随系统，当前项带 ✓（对齐用户给的 Qoder 参考图）。

#### 2. 用量并入设置，并重做内容

导航里的「用量」删除，改为 `设置 → 用量与计费`（原 `MonitorSection` 整页重写）。

旧内容的问题：4 行只读文案（计费口径 / 模型单价 / 运行预算 / 告警范围）+ 一个「打开监控面板」按钮，等于把功能主体放在别处，还答不出「花了多少」。

新结构（`usage-panel.css`）：

| 区块 | 内容 | 回答的问题 |
|---|---|---|
| 工具条 | 7/14/30 天切换、刷新、完整报表与审计 | 看哪个区间 |
| 四个指标 | 近 N 天 Token（输入/输出）、估算费用、运行成功率、需要关注 | 花了多少、稳不稳 |
| Token 消耗趋势 | 按天柱状图，悬停显示调用/运行/失败 | 什么时候烧得多 |
| 模型分布 | 按 Token 占比取前 4 | 钱花在哪个模型 |
| 需要关注 | 失败运行 + 积压审批（各最多 3 条）+ 共 N 条 | 有没有要处理的 |
| 脚注 | 单价在「模型服务」、预算在「运行与审批」 | 去哪改 |

完整报表 / 审计日志仍由 `DashboardDrawer` 承载，通过「完整报表与审计」按钮进入，不重复实现。

#### 3. 知识 / 专家 的定位

按「方便但不高频」处理：不做一级模块（不占 36px 行高），而是常驻在底部工具行，一次点击可达，视觉权重低于三个核心模块。⌘K 里仍然可以搜到「知识库」「专家库」。

### P0 修订三：去掉报表抽屉，图表重做

#### 1. 删除 `DashboardDrawer`（完整报表与审计）

- 组件文件删除，`app/shared.tsx` 的 lazy 导出、`AppDrawers` 渲染、`useAppController` 的 `dashboardOpen` 状态、`SettingsPage` 的 `onOpenMonitoring` 回调全部移除。
- 随之失效的样式 `styles/monitor.css` 一并删除（`.monitor-*` 已无引用）。
- **审计日志迁到 `设置 → 审计日志`**（系统分组，`SectionKey` 新增 `audit`），直接渲染 `AuditLogPanel`，保留搜索、类型/结果筛选、JSONL/CSV 导出。
- 踩坑：新分区必须同时加进 `extensions/registry.ts` 的 `CORE_SETTINGS_SECTIONS`，否则会被 `isSettingsSectionEnabled` 判为未启用而整项过滤掉（现象是导航里看不到，页面回落到第一个可用分区）。
- **能力损失提醒**：评测（eval）明细原本只在这个抽屉里，UI 已随之移除；`api.listEvaluations / getEvaluation` 仍保留，若需要可另挂到「高级诊断」。

#### 2. 用量页去掉跳转，只留信息

- 工具条只剩 7/14/30 天切换 + 刷新。
- 「需要关注」去掉「去处理」按钮，改为纯展示 + 「共 N 条」。

#### 3. 趋势图重做（原红框区域）

原问题：柱子带浅灰底轨道，空数据日看起来像"空柱子"；柱宽被 `max-width: 60px` 限死导致居中后两侧大片留白；日期只标 3 个且与柱子对不齐。

| 改动 | 做法 |
|---|---|
| 加刻度 | 左侧 y 轴 3 档（峰值 / 一半 / 0），与 3 条横向网格线对齐 |
| 去底轨 | 删掉灰色轨道；无数据日改画 2px 灰色短柱 |
| 铺满 | 柱子 `flex: 1` 铺满整宽，圆角 4px 仅顶部 |
| 对齐 | 日期标签与柱子共用 `flex: 1 + gap: 6px`，逐列对齐；按天数自动抽稀（7 天全显示，30 天约每 5 天一个） |
| 信息 | 右上角显示「峰值 X · 日均 Y」 |

---

## 八、外层搜索改造：按类型检索（2026-10-28）

### 8.1 问题

⌘K 面板是唯一的外层搜索入口，但它此前实际上是「一次全局扫描」：

| 问题 | 现象 | 代价 |
|---|---|---|
| 范围错位 | 正文检索调用 `POST /api/knowledge/search` 时 `workspace_id` 传 `null`，`_scope_filter` 只返回 `workspace_id IS NULL` 的全局文档 | 当前工作区的文档反而搜不到，用户以为知识库没内容 |
| 通道单一 | 只有文档块向量检索，项目记忆与会话历史完全搜不到 | 记过的事实、上周会话里说过的配置都找不到 |
| 全量预取 | 面板打开即拉全量 `documents` + `memories`，前端 `includes` 子串过滤 | 数据越多越慢，几百篇文档/上千条记忆时打开就卡 |
| 每键一请求 | 300ms 防抖，但无取消、无缓存，每次输入都触发一次 query embedding | 打字 10 个字可能发 5 次向量请求，纯浪费 |
| 类型不可选 | 无法只搜文档、只搜记忆 | 想找一条记忆，会被文档块挤满前 6 名 |

### 8.2 类型矩阵

把「搜什么」拆成六类，每类一条独立通道，各有自己的数据源、触发条件和条数上限：

| 类型 | 通道 | 数据源 | 触发 | 单类型上限 | 全部时上限 |
|---|---|---|---|---|---|
| 文档 | 向量 + 关键词（工作区 + 全局） | `document_chunks` | query ≥ 2 字 | 6 | 3 |
| 记忆 | 关键词 + 向量，仅当前有效版本 | `memory_entries/revisions` | query ≥ 2 字且已选工作区 | 6 | 3 |
| 会话 | 项目范围关键词，仅共享会话 | `session_events` | query ≥ 2 字且已选工作区 | 6 | 3 |
| 能力 | 本地索引（已加载的小清单） | 技能/提示词、MCP、自定义工具、专家 | 始终 | 8 | 8 |
| 功能 | 本地静态索引 | 功能入口 + 设置项 + 工作区/服务器/会话 | 始终 | 8 | 8 |
| 全部 | 前三条并行，按类型配额合并 | — | query ≥ 2 字 | — | 3/类 |

要点：

1. **单类型只打一条通道**。选「记忆」时不再跑文档向量检索，省掉一次 embedding 与全表余弦计算。
2. **全部 ≠ 全局**。仍然是三条通道，但每类最多 3 条，避免 6 条结果全来自同一篇文档的相邻块。
3. **能力/功能不出网**。这两类走本地索引，敲字即出结果，不占后端。
4. **未选工作区时只搜全局文档**，并显式提示「选择工作区后可搜索项目记忆与会话历史」，不静默返回空。

### 8.3 效率约束

| 约束 | 做法 |
|---|---|
| 范围 | 统一走 `/api/workspaces/{id}/context/search`，作用域由后端解析，前端不传任意 `workspace_id` |
| 防抖 | 320ms；query < 2 字不发请求 |
| 取消 | 每次请求带 `AbortController`，query/tab/工作区变化即中止在途请求 |
| 缓存 | 前端 30s LRU（上限 60 条，键 = 工作区 + 类型 + query）；后端已有 60s 结果缓存与 query embedding 缓存 |
| 配额 | `per_type_limit` 由前端按 tab 指定（全部 3 / 单类型 6），后端 `recall_project_context` 强制执行 |
| 不预取 | 打开面板只拉技能/提示词、MCP、自定义工具三类小清单；文档与记忆改为按需检索 |

后端配套改动：`ProjectContextSearchRequest` 新增 `per_type_limit`（1–10，默认 3），`recall_project_context` 增加同名关键字参数并纳入缓存键，默认值保持原行为。

### 8.4 交互

- 输入框下新增类型行：`全部 | 文档 | 记忆 | 会话 | 能力 | 功能`，`Tab` / `Shift+Tab` 循环切换。
- 右侧常驻范围提示：`范围：<工作区名> + 全局文档 · 文档 3 · 记忆 2 · 会话 1`。
- 结果按类型分组，每组独立限流；文档/记忆组末尾各有一条「去知识库继续找」的出口。
- 记忆命中打开知识库「项目记忆」页签；会话命中直接跳到该会话；文档命中带 query 打开知识库文档页。

### 8.5 实施记录

| 文件 | 改动 |
|---|---|
| `webui/src/app/CommandPalette.tsx` | 重写检索逻辑：六类 tab、分类型请求、中止与缓存、移除全量预取、移除遗留的 `setQuery('磁盘')` 调试默认值 |
| `webui/src/styles/command-palette.css` | 新增 `.palette-types` / `.palette-type` / `.palette-scope` |
| `webui/src/api/core.ts` | `searchProjectContext` 增加 `per_type_limit` 与 `signal`；`searchKnowledge` 增加 `signal` |
| `webui/src/api/types.ts` | `ProjectContextItem` 补 `session_id` / `document_id` / `kind` / `role` / `entity` / `predicate` / `workspace_id` |
| `backend/src/ops_agent/api_models.py` | `ProjectContextSearchRequest.per_type_limit` |
| `backend/src/ops_agent/api_routers/memory.py` | 透传 `per_type_limit` |
| `backend/src/core/project_memory.py` | `recall_project_context(per_type_limit=3)`，纳入结果缓存键 |
| `backend/tests/test_project_memory.py` | 新增类型隔离与每类型限量用例 |

验证：`test_project_memory.py` 7 项通过；`tsc --noEmit` 与 `vite build` 通过。

### 8.6 仍未做

- 会话历史的检索仍是 SQL `LIKE` + 打分（`EVENT_CANDIDATE_LIMIT` 上限内），不是 FTS5；量大时可能截断，接口会返回 `candidate_truncated`。
- 没有做「最近搜索」与结果点击埋点，无法用真实数据判断哪类最常被用。
- 面板不展示语义检索的降级状态（`degraded_reason`），只在失败时给一句提示；后续可把 `degraded` 直接显示在范围提示行。

---

## 九、MCP 与自定义工具收归能力中心（2026-10-28）

### 9.1 决策

**MCP 与自定义工具只在能力中心，设置页不留第二份。**

三条理由，重要性递减：

1. **概念分层不一致。** 设置里剩下的是「改系统行为」——模型服务、连接、审批、命令策略、审计、外观、高级；而 MCP、自定义工具、专家、技能是「我能用什么」。后者与专家、技能同住才自洽。
2. **不只是入口重复，是数据重复。** 设置侧 MCP 弹窗有 `allowed_tools`、`trust_readonly_annotations` 两个字段，能力中心侧最初没有；两处都能写同一份数据、字段集却不同，用户必然遇到「这儿改了那儿没生效」。
3. **使用频率不对等。** 看装了哪些 MCP、某个工具为什么调不通，是日常动作；进设置页是低频动作。低频入口装高频内容，等于每次都多点两层。

### 9.2 先补齐，再撤

撤入口前把设置侧独有的能力搬到能力中心，避免「简化」变成「缩水」。

| 能力 | 设置页原有 | 能力中心补齐后 |
|---|---|---|
| `allowed_tools` | 标签输入，留空=全部放行但默认需审批 | 换行/逗号分隔的文本域，写入 `payload.allowed_tools`；文案与设置页对齐（留空放行全部、但默认需审批；显式列出且只读才免审批） |
| `trust_readonly_annotations` | 开关 + 说明 | 开关 + 同义说明（仅对「允许工具」内且自称只读的工具免审批） |
| 列表可见性 | 只在编辑弹窗里能看到 | 卡片 meta 直接显示「放行 N 个工具 / 信任只读注解」，不用点开就知道现状 |
| 自定义工具测试参数 | 可填 JSON 测试参数 | 打开即按 `input_schema` 铺**必填字段模板**；显示字段清单（含必填标记）；「按 Schema 补齐全部字段」「清空」两个轻量动作；缺必填参数直接拦截；同一工具记住上次填过的参数 |
| 推荐安装 | `McpPresetModal`（必填校验、密钥框、命令预览） | 直接复用同一个组件，删掉能力中心原来的内联安装弹窗 |

`McpPresetModal` 从 `components/settings/modals/` 移到 `components/`，由能力中心与输入框「连接器」菜单共用一份。

### 9.3 摘除清单

| 文件 | 改动 |
|---|---|
| `webui/src/components/settings/McpSection.tsx` | 删除 |
| `webui/src/components/settings/CustomToolsSection.tsx` | 删除 |
| `webui/src/components/settings/modals/McpModal.tsx` | 删除（`allowed_tools` / `trust_readonly_annotations` 的原始实现） |
| `webui/src/components/settings/modals/CustomToolModal.tsx` | 删除 |
| `webui/src/components/settings/modals/CustomToolTestModal.tsx` | 删除 |
| `webui/src/components/settings/modals/McpDiscoveryModal.tsx` | 删除 |
| `webui/src/components/settings/modals/McpPresetModal.tsx` | 移到 `webui/src/components/McpPresetModal.tsx`，引用改两处 |
| `webui/src/components/SettingsPage.tsx` | 移除 5 个仍被挂载的旧弹窗与相关解构；导航项此前已移除 |
| `webui/src/components/settings/useSettingsController.ts` | 删掉 mcp/custom 的 19 个 state、`load()` 里的 3 个请求、8 个处理器与对应返回值（-192 行） |
| `webui/src/components/settings/shared.tsx` | `SectionKey` 去掉 `mcp` / `custom` |
| `webui/src/extensions/registry.ts` | `CORE_SETTINGS_SECTIONS` 去掉 `mcp` / `custom` |
| `webui/src/components/CapabilityPanels.tsx` | 补齐上表字段；卡片显示放行数；测试参数模板化；复用 `McpPresetModal` |
| `webui/src/styles/shell.css` | 新增 `.kb-test-actions` |

### 9.4 保留的入口

- 侧栏「能力」→ 能力中心 → MCP / 自定义工具两个 tab。
- 输入框 `+` → 连接器 → 「管理 MCP 服务」跳能力中心 MCP tab；推荐预设直接弹同一个 `McpPresetModal`。
- ⌘K 可搜到 MCP 服务、自定义工具、能力中心，命中后跳到对应 tab。
- 设置页若历史状态停在 `mcp` / `custom`，`SettingsPage` 的既有回退逻辑会落到第一个可用分区。

### 9.5 验证

`npm run build`（tsc + vite）通过；1440×900 截图核对：MCP 列表显示放行数与只读注解、编辑弹窗两个字段有值有说明、自定义工具测试弹窗预填必填模板。

---

## 十、能力中心三处收敛（2026-10-28）

### 10.1 专家库 + 我的专家 → 一个「专家」

两个 tab 其实是一件事的两半：`专家库` 只列**已发布**的专家，`我的专家` 是一个**新建/编辑表单**（底部再挂一个全部专家列表）。同一批数据被拆成两个入口，用户要先知道"发布过的在哪、没发布的在哪"。

改法：

- 只剩一个 `专家（N）` tab，列表覆盖**全部专家**（含草稿），卡片底部标 `已发布` / `草稿`；草稿卡片的主按钮是「发布」，已发布的是「使用」。
- 新建/编辑表单搬进弹窗（`创建自定义专家` 按钮 / 卡片「编辑配置」），保存后关闭，不再占据一个 tab。
- 分类筛选改用全部专家（原先只看已发布，草稿的分类不出现）。
- `TabKey`、`workshopTab` 同步去掉 `agents`。

### 10.2 MCP：目录优先，已装标绿

原先默认视图是"已安装列表 + 一个「推荐安装」下拉"，未安装的 20 个预设藏在二级菜单里，等于默认看不见。

改法：

- 顶部 `服务目录` 网格，**默认列出全部预设**（图标 / 名称 / 一句话说明 / 分类），未安装右上角是 `+`，已安装是绿色 `已安装` 标签，并在 meta 里显示 `已启用 · 放行 N 个工具`。
- 已安装的排在所属分类的最前面（见 10.5 的分类分组），进页面第一屏就能看到自己的状态。
- 目录上方 `Segmented`：全部 20 / 已安装 N / 未安装 N。
- 已安装列表保留在下方，开关、工具发现、编辑、删除仍只有这一处；目录卡片只负责"装/没装"，不重复管理动作。
- 删掉「推荐安装」下拉，安装统一走 `McpPresetModal`。

### 10.3 技能：内置 12 个可安装技能

技能原先只能手写：空态一句"还没有技能"，用户不知道一个技能该写什么。

- 新增 `backend/src/core/skill_presets.py`：12 个运维场景技能（日志排障四步法、磁盘水位治理、systemd 服务排障、网络连通性排查、容器与 Docker 排障、K8s Pod 故障定位、MySQL 慢查询定位、Redis 内存与热点、变更前后检查清单、事故复盘报告、主机安全基线自查、巡检报告写作规范），每个都是一段可直接拼进系统提示词的操作流程。
- `GET /api/skill-presets` 返回目录 + `installed` / `item_id` / `version` / `used_by`；`POST /api/skill-presets/{id}/install` 建库条目并发布 v1。
- 幂等靠新列 `library_items.catalog_key`（`_ensure_column` 增量迁移）：重复安装返回同一条目，**不覆盖用户改过的内容**。
- 技能 tab 顶部是与 MCP 同款的目录网格：`+` 安装、绿色 `已安装`、meta 显示 `已发布 v1` 或 `被 N 个专家引用`；下方仍是已安装技能列表（编辑 / 发布 / 删除）。
- 顺手修掉一个默认视图问题：技能 tab 之前默认落在「提示词」分段（`kind` 初值是 `prompt`），进 tab 看到的是提示词空态；现在默认落在「技能」。

### 10.4 MCP 目录分类：20 个平铺改成分组 + 分类筛选

20 个预设平铺在一个网格里，实际效果是"只看得见前 6 个"，剩下 14 个要滚动才出现，且用户无法按"我要连个数据库"这种意图直接跳过去。分类字段后端一直有（`McpPresetInfo.category`），只是前端没用。

改法：

- `Segmented` 下面加一行分类 chip（`Tag.CheckableTag`，复用专家库的 pill 样式，字号降到 12px）：`全部 / 云服务 5 / 容器与编排 4 / 监控与告警 3 / 数据库 5 / 开发协作 1 / 个人效率 2`，chip 上的数字是该分类的**总数**（不受 `已安装` 筛选影响，否则点「已安装」后所有 chip 都变成 0/1，失去导航意义）。
- 分类顺序**按后端目录里的出现顺序**取，不按字母排——保证「云服务」这类主战场在前，也避免前后端各排一次导致不一致。
- 网格改为按分类分组的多个 `.cap-grid`，每组一个 `.cap-group-head`（分类名 + `N 个`）；组间距比组内间距大，靠留白分层，不加分割线。
- 组内**已安装的排前面**（原先的全局排序下沉到组内）。
- 分类 chip 与 `全部/已安装/未安装` 是**与**关系：先按分类过滤再按安装状态过滤；过滤后无结果时给一句贴状态的空态文案（`该分类下还没有安装的服务` / `该分类下的服务都已安装`），而不是空白。
- 卡片里原本那个分类小标签删掉了——分组标题已经承担了这个信息，卡片里再写一遍是噪声；`.cap-tile-foot` 只在已安装时才渲染（放 `已启用 · 放行 N`）。

### 10.5 实施清单

| 文件 | 改动 |
|---|---|
| `backend/src/core/skill_presets.py` | 新增：12 个技能预设与目录字段导出 |
| `backend/src/core/db/models/knowledge.py` | `LibraryItemRecord.catalog_key` |
| `backend/src/core/db/migrations.py` | `library_items.catalog_key` 增量迁移 |
| `backend/src/ops_agent/repositories/library.py` | `create_library_item(catalog_key=)`、`get_library_item_by_catalog` |
| `backend/src/ops_agent/api_views.py` | `_library_item_dict` 带 `catalog_key` |
| `backend/src/ops_agent/api_routers/knowledge.py` | `/api/skill-presets`、`/api/skill-presets/{id}/install`、`_skill_usage` |
| `backend/tests/fakes.py` | FakeRepo 支持 `catalog_key` 与按目录键查询 |
| `backend/tests/test_skill_presets.py` | 新增：列表标记、幂等且不覆盖编辑、404、引用计数（4 项） |
| `webui/src/api/{core,types}.ts` | `listSkillPresets` / `installSkillPreset` / `SkillPresetInfo` |
| `webui/src/components/WorkshopDrawer.tsx` | 专家合并为单 tab + 表单弹窗；技能目录网格；默认分段修正 |
| `webui/src/components/CapabilityPanels.tsx` | MCP 目录网格、分类 chip、按分类分组、组内已装优先、筛选 |
| `webui/src/styles/shell.css` | `.cap-section` / `.cap-category-tags` / `.cap-group*` / `.cap-grid` / `.cap-tile*` |
| `webui/src/app/useAppController.ts` | `workshopTab` 去掉 `agents` |

验证：`test_skill_presets.py` 4 passed，`test_api/test_column_migration/test_architecture_boundaries/test_mcp_settings` 31 passed，`tsc --noEmit` 与 `vite build` 通过；浏览器实测点击 `+` 后卡片变 `已安装` 并弹出成功提示；分类 chip 实测 7 个、分组 6 个，点「数据库」只剩 `数据库 5 个`，`已安装 + 数据库` 落到空态文案。

## 十一、侧栏收起与运维页（2026-10-28）

### 11.1 收起 = 整条让位，不留轨道

原先收起后留一条 64px 图标轨道：logo 缩成一个闪电、会话缩成圆点、导航缩成图标、搜索缩成空胶囊。这条轨道既占宽度又几乎不可用，还要维护一整套 `.is-collapsed` 样式。

改法：

- `sidebarCollapsed` 为真时 `SessionSidebar` 直接返回 `null`，Sider 完全不渲染，内容区拿到整幅宽度。
- 删除轨道相关的 JSX（`collapsed-new-session` / `collapsed-sessions` / `collapsed-session`）与 CSS（`.single-sider.is-collapsed` 全段、`.collapsed-*`、responsive 里的滚动条选择器）。
- 展开入口跟着「当前视图的页头」走：对话页在 `.topbar` 左缘、运维页在 `.ops-page-head` 左缘，都用同一个 `.topbar-sidebar-reveal`；⌘B 不变。

### 11.2 运维：从宽抽屉升级为带二级导航的页面

问题：`OpsDrawer` 是一个 `width: min(1560px, 100vw)` 的抽屉，9 个横向 tab（Wiki / 监控 / 巡检 / 报表 / 数据源 / 变更 / 自动处置 / Agent 接入 / 备份版本 / 任务）挤在一行，找一个功能要先扫一遍 tab 文字；工作区没选时整块内容被选择器挡住，进不去任何功能。

改法：

- 组件更名 `OpsDrawer → OpsPage`，外壳从 `<Drawer>` 换成页面容器：`.ops-page`（页头 46px + 左导航 168px + 内容区），渲染在 `Content` 里，**保留左侧一级导航**，不再覆盖整个应用。
- 二级导航按「资产 / 观测 / 执行 / 接入 / 运行」分组：
  - 资产：服务器、Wiki
  - 观测：监控、巡检、报表
  - 执行：变更、自动处置、备份版本
  - 接入：数据源、Agent 接入
  - 运行：任务
- 行高 30、`--radius-sm`、图标 16px，与一级导航同一套视觉参数，两层导航读起来是一个系统。
- **工作区不再挡路**：`section` 提到 `useAppController`（`opsSection` + `openOps(section)`），未选工作区时只有内容区显示选择器，左侧导航照常可点、可切换。
- 页头常驻：标题 + `工作区名 · N 台服务器`、工作区选择、添加服务器、刷新、返回会话。

### 11.3 入口与页面一致

原先「服务器」入口打开的是 **设置页 → 连接配置**，而「运维」打开抽屉——同一层导航里一个是配置页、一个是业务抽屉，用户被迫在两种心智间切换。

- 「服务器」改为打开运维页的 **服务器分组**（业务视角：别名 / 名称 / 地址 / 登录用户 / 分组 / 状态 + 采集、Wiki 动作）。
- 「运维」打开运维页的 **监控分组**；两者是同一页面的两个视图，一级导航高亮跟随当前分组（`opsSection === 'servers'` → 高亮服务器，否则高亮运维）。
- 配置类动作收口到设置：服务器分组右上角「连接与凭据配置」直达 `设置 → 连接`，页内不再出现凭据、链路、节点表单。
- 工作区没有纳管主机时，服务器分组直接把「已配置但未加入」的主机列出来，一键加入，省掉再去开一个下拉。

### 11.4 实施清单

| 文件 | 改动 |
|---|---|
| `webui/src/components/OpsDrawer.tsx → OpsPage.tsx` | 抽屉外壳换页面外壳；二级导航分组；新增服务器分组；`section` 受控 |
| `webui/src/app/useAppController.ts` | 新增 `opsSection` / `setOpsSection` / `openOps()`；`openSession` 顺带关闭运维页 |
| `webui/src/app/SessionSidebar.tsx` | 收起直接返回 null；服务器/运维入口改走 `openOps`；高亮跟随分组 |
| `webui/src/App.tsx` | `Content` 内按 `opsOpen` 在对话视图与运维页之间切换；顶栏补展开按钮 |
| `webui/src/app/AppDrawers.tsx` | 移除 OpsDrawer 挂载 |
| `webui/src/app/shared.tsx` | `OpsDrawer` → `OpsPage` |
| `webui/src/app/CommandPalette.tsx` | 「运维控制台」改走 `openOps('monitoring')` |
| `webui/src/styles/ops-console.css` | `.ops-page*` / `.ops-nav*` / `.ops-block-*` / `.ops-candidate*` |
| `webui/src/styles/chat.css` | `.topbar-sidebar-reveal` |
| `webui/src/styles/context-shell.css`、`shell.css`、`responsive.css` | 删除收起轨道相关样式 |

验证：`tsc --noEmit` 与 `vite build` 通过；实测「服务器」进入运维页服务器分组且一级导航高亮服务器 → 页内切「变更」高亮回到运维 → 「返回会话」回对话 → 「运维」进入监控分组；收起后 Sider 不存在、展开按钮出现在当前页头；「连接与凭据配置」能落到设置。
