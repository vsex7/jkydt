# vip-km1-curated — 驾校一点通 VIP 科目一题库的优化派生包

本目录是 `../vip-km1/` 的**派生优化版本**，原始数据集保持只读、不做任何修改。
所有派生内容都带 `provenance`、`review_status`、`confidence`、`validation`，可回溯到原题与来源指纹。

> 当前版本所有派生内容均为机器生成/机器校验（`machine`、`machine-curated`、`machine-draft`、`pending-legal-review`），
> **没有任何条目被标记为 `human-approved`**。涉及法条与处罚的 L3 内容为草稿，须人工 + 法务复核后才能作为权威依据。

## Quick start

需要 Node.js 24（使用内置 `node:sqlite`）。

```bash
cd vip-km1-curated

node check.mjs                 # 只读校验：源指纹、原字段逐字节未改、所有派生字段可复算
node build.mjs                 # 校验源指纹后，由 curation/ 确定性重建全部输出
node build.mjs --freeze-source # 仅在原始数据有意更新并完成人工复核后，显式重钉源指纹
```

- 源数据变化（新增/删除/修改任何文件）时，`build.mjs` 与 `check.mjs` **都会直接报错并列出变化文件**，不会静默生成不一致的数据。
- 构建是确定性的：同一源指纹 + 同一 `curation/` 输入重复构建，全部输出逐字节一致。
- 以下情况 `build.mjs` 直接失败：某条非 C 级口诀出现反例或单选命中多个选项（歧义）、S 级命中不足 5 题、A 级命中不足 3 题、口诀检查项 0 命中、口诀选择器使用 `detail`/`notDetail`、提示/辨析硬编码 A/B/C/D 选项字母、派生对比组成员文本/图片/选项重排不满足声明条件。
- `../vip-km1/` 与 `../vip-km1-audit/` 始终未写入；`vip-km1-audit/check.mjs` 仍然通过。

## 目录结构

```
vip-km1-curated/
├── questions.json             # 1120 题：原字段逐字节保留 + 每题的 optimized 扩展
├── practice.json              # 无答案练习视图：仅 5 个原字段，无 taxonomy/优化元数据
├── groups.json                # 原分组数据 + 134 个组标签 + 12 个派生对比组（derived_comparison）
├── mnemonics.json             # 27 条口诀（全库选择器评估、四档分级、反例与单选歧义逐题记录）+ 4 条图示参考
├── hints.json                 # 31 道原 review_hint 题的重写提示（不硬编码选项字母）
├── taxonomy.json              # 章/阶段/知识点/细分考点统计、章↔阶段对照、名称规范化、补全与待复核项
├── point-cards.json           # L3 草稿：68 张知识点卡片 + 2 条待法务复核纠错草案 + 字幕勘误
├── images/                    # 与源 images/ 逐字节一致的 356 张图片
├── curation/                  # 可人工编辑的输入（改这里 → 重新 build）
│   ├── mnemonics.json
│   ├── visual-reference.json
│   ├── group-labels.json
│   ├── derived-groups.json
│   ├── hints.json
│   ├── short-tips.json
│   ├── runtime-config.json
│   └── taxonomy-decisions.json
├── provenance/
│   ├── source-fingerprint.json  # 锁定的源指纹（362 个文件）
│   ├── review-queue.json        # 人工抽查队列（288 项）
│   └── build-manifest.json      # 全部输出文件字节数与 sha256（含 runtime/）
├── runtime/                   # 瘦身运行包（应用分发用；紧凑 JSON，约 916 KB 不含题图）
│   ├── practice.json          # 274 KB 1120 题纯答题（5 字段，与源 practice.json 一致）
│   ├── review.json            # 201 KB 答题后复习视图：答案 + 短提示 tip + 规则/对比组索引
│   ├── rules.json             # 12 KB 24 条 S/A/B 口诀 + 4 条图示参考 + 精简速查表（C 级排除）
│   ├── groups.json            # 33 KB 134 原对比组标签 + 12 派生对比组
│   ├── subtitles.json         # 361 KB 1119 条原字幕（可选按需加载，含已识别勘误修正）
│   ├── first-pass.json        # 17 KB 首轮必学候选 389 题（68/68 上级知识点，分批混排）
│   └── manifest.json          # 运行包文件字节数与 sha256
├── build.mjs
├── check.mjs
└── README.md
```

`curation/` 是输入，其余 JSON 与 `images/`、`provenance/build-manifest.json`、`runtime/` 都是 `build.mjs` 的确定性输出，请勿手工编辑输出文件。

## 源指纹

- 源目录：`../vip-km1/`（`README.md`、`questions.json`、`practice.json`、`groups.json`、`exam-rules.json`、`vip.sqlite3` + `images/` 共 356 个文件，合计 362 个文件）。
- 文件哈希：每个文件 `sha256`，按 POSIX 相对路径排序。
- 复合指纹：对每行 `<file sha256>  <posix relative path>\n` 拼接后的 `sha256`。
- 当前复合指纹：`c4906f7dc0d1747e0616e29c1d93f2c7f3f865e7c7292e5f1be1f9d9560ccc0d`。
- 每个派生对象的 `provenance` 内都嵌有 `source_dataset: "vip-km1"` 与 `source_sha256`；题目级 `provenance` 还记录 `source_subtitle_present`、`source_subtitle_sha256`、`source_subtitle_version`，聚合对象用 `source_subtitle_sha256`（按 `source_question_ids` 计算的 subtitle 指纹束）锁定所引用的全部字幕。

## 分层说明

### L1 — 结构修复与统计（确定性，`review_status: "machine"`）

- **章节统计重算**：`taxonomy.json.chapters` 中每章同时给出数据库声明的 `declared_count`、按 1120 题重算的 `actual_count`、`count_delta`、`count_matches_declared`、`empty`。
  - 26 个章中仅 5 个有题（id 1, 2, 3, 4, 364），21 个为空章；声明数合计 1185，实际合计 1120。
  - 5 个有题的章声明数均与现状不符，例如 `机动车基础知识` 声明 0、实际 106。
- **章 ↔ 阶段对照**：`chapter_stage_crosswalk`、`chapters[].stage_breakdown`、`chapters[].point_breakdown`。跨章阶段（如“扣分处罚题”分布在 4 个章）被如实保留，不强行归并。
- **补全缺失的分类**：4 道题（330783、330788、330798、330799）源数据没有 `stage`/`point`，在 `optimized.taxonomy` 中按 `curation/taxonomy-decisions.json` 的推论补全，标记 `inferred: true` 并写入 `inferred_assignments` 供人工抽查；原字段仍为 `null`。
- **细分考点名称规范化**：仅做机械显示规范化（去首尾空白、ASCII `:` → 全角 `：`、折叠 `：`、`--` → `-`），共 7 个名称变化，记录在 `detail_point_normalization.changed_source_names`。
  - 18 组同名细分考点（36 个 id）在 `taxonomy.json` 中通过 `canonical_key` / `merged_ids` 标出，便于合并理解。
  - 规范化后仍有 131 个名称（139 个 id）没有“主题：”前缀，**不自动重命名**，列入 `without_topic_prefix` 与抽查队列（`detail-point-topic-prefix`）。
- **已应用的细分考点修正（`machine`，只改 `optimized.*`，原字段未动）**：覆盖同一细分考点 id 下的全部题目。
  - 题 7732（`detail_point` 49592）：原“安全带：起步前系好安全带”与题干（安全头枕）不符，改为“安全头枕：头枕中心支撑头部”，对应提示同步重写。
  - 题 356 / 33636 / 33639 / 33681（`detail_point` 48684）：原“12分：高速、城快路上上倒车、逆行、掉头、穿越中央分隔带”多一个“上”字，改为“12分：高速、城快路上倒车、逆行、掉头、穿越中央分隔带”。
  - 题 203（`detail_point` 49468）：题干问桥梁，原“隧道：50米内不得停车”改为“桥梁：50米内不得停车”（该细分考点 id 仅本题使用）。
- **关键词/红字对齐**：`optimized.cues` 给出 `terms`（源 `keywords` 与 `red_question` 中【】高亮的有序并集）、`keyword_terms`、`red_spans`、`alignment`。
  - `alignment` 取值：`none`(567)、`matched`(278)、`red-only`(265)、`keywords-only`(6)、`partial`(3)、`no-overlap`(1)。
  - `partial`/`no-overlap` 共 4 题（27169、33540、33615、33651）已加入抽查队列 `cue-keywords-partial`。
- **`optimized.cues` 校验**：逐题验证 `red_question` 去掉【】后与 `question` 完全一致。

### L2 — 记忆辅助与教学讲解（`review_status: "machine-curated"`）

- **27 条已验证口诀**（`mnemonics.json.mnemonics`，输入 `curation/mnemonics.json`）
  - 每条都是对全库 1120 题可复算的选择器 + 答案正则，构建时现场评估；命中题数、命中题 ID、反例逐题列出。
  - 单选题额外把 `predict` 套到全部选项上，要求只匹配唯一正确选项；命中多个选项记为歧义（`ambiguities` / `stats.ambiguous_count`），S/A/B 级出现歧义即构建失败。当前 63 道单选命中全部唯一（`total_ambiguous: 0`）。
  - 选择器**禁止使用 `detail` / `notDetail`**（防止用结论式细分考点名筛选、再“预测”同一串词形成循环自证）；每个检查项必须至少命中 1 题。
  - 分级：**S** 6 条（零反例、单选唯一命中且至少命中 5 题）、**A** 11 条（零反例、单选唯一命中且至少命中 3 题）、**B** 7 条（零反例、单选唯一命中但命中不足 3 题、范围窄或属文字技巧，如 `juyi-xing-end` 已从 S 降为 B）；S/A/B 任一条出现反例或歧义即构建失败。
  - **C** 3 条为概率型兜底经验，允许反例并逐题记录：`cautious` 2/3（66.7%）、`judge-yingdang` 44/54（81.5%）、`judge-baojing` 17/21（81.0%）；`confidence` 即命中率。C 级不得盲选，`caveats` 中写明反例。
  - 27 条口诀合计命中 191 题次、覆盖 182/1120 题（16.25%）；每条 `source_question_ids` = 命中题 ID，`provenance.source_subtitle_sha256` 锁定被引用的字幕。覆盖率仍是已知短板，扩展属后续工作。
- **4 条图示参考**（`mnemonics.json.visual_reference`，输入 `curation/visual-reference.json`）
  - 原 `wiper-fan-long`、`pedal-order`、`front-engine-rear-trunk`、`city5-road7` 依赖 `detail` 选择器循环自证，已移出已验证口诀，改为不给命中率背书的图示/识图参考（`review_status: "machine-draft"`，`validation.text_validated: false`）。
  - 每题 `optimized.visual_reference_ids` 与知识点卡片 `linked_visual_reference` 可查到对应关系。
- **134 个对比组标签**（`groups.json.comparison_labels`，输入 `curation/group-labels.json`）
  - 为原 `groups.json.comparison` 的每组补充 `title`（组名）与 `distinction`（一句话辨析），覆盖 351 道对比组题目；全部不硬编码选项字母。
  - 原 `featured` / `special` / `secret_papers` / `comparison` 数组原样保留。
- **12 个派生对比组**（`groups.json.derived_comparison`，输入 `curation/derived-groups.json`；不修改原 134 组）
  - `derived-2635-2636`：黄实线不得掉头 vs 黄虚线可以掉头。
  - 6 对“题干+选项完全相同、仅配图不同”的题：`440/441`（注意危险 vs 施工）、`924/925`（车门锁 vs 儿童安全锁）、`938/939`（制动踏板 vs 加速踏板）、`7777/7778`（右方车先行 vs 转弯让直行）、`33462/909`（右转向灯 vs 左转向灯）、`2572/2574`（转弯让直行 vs 右转让左转）。
  - 5 对“题干相同、选项集合相同但顺序不同、仅配图不同”的题（`kind: reordered-options-image-contrast`）：`676/677`（变道 vs 减速慢行手势，短口诀“横摆变道，下压减速”）、`401/402`（上陡坡 vs 下陡坡）、`906/907`（右转向 vs 左转向指示灯）、`657/180002`（不同形态中心圈）、`7752/7818`（不同漫水路段，同一正确做法）。
  - 构建时逐组校验声明类型对应的题干/选项集合关系、选项顺序与图片 sha256 互不相同；每题 `optimized.derived_groups` 与卡片 `related_derived_groups` 同步挂接。
- **31 条重写复习提示**（`hints.json` + 每题 `optimized.hint_curated` / `hint_meta`，输入 `curation/hints.json`）
  - 只针对源数据中带 `review_hint` 的 31 题；原 `review_hint` / `review_hint_source` 保持不变，重写文本单独放在 `hint_curated`。
  - 全部用选项原文（如“应选‘后风窗玻璃刮水器及洗涤器’”）而非 A/B/C/D 字母，选项乱序后仍成立；构建与校验均会拒绝硬编码字母的提示。
  - 每条包含 `basis`（依据）、`source_review_hint`、`confidence`、`validation`，均从答案/细分考点/知识点红字/字幕出发撰写。

### L3 — 仅草稿（`machine-draft` / `pending-legal-review`）

- **无水印无泄题练习视图 `practice.json`**
  - 与源 `practice.json` 逐条一致：每题只保留 `id/type/question/options/image` 五个字段，**不包含任何 `optimized`/分类元数据**；知识点名称（如题 940 的 `变速器操纵杆`）、细分考点名等都可能直接写出正确选项，一律不进练习视图。复习/选题阶段如需分类，按题号与 `taxonomy.json` 关联。
  - `check.mjs` 逐条比对源 `practice.json`，禁止任何额外键（`optimized`、`taxonomy`、`point`、`answer*`、`subtitle`、`hint*`、`cues`、`mnemonic*`、`derived_groups`、`detail*` 等），并抽查历史泄题样例文本不得出现。
- **68 张知识点卡片**（`point-cards.json.cards`，`review_status: "machine-draft"`，`confidence: 0.75`）
  - 一一对应源数据 68 个 `Point`；`content` / `red_content` 逐字复制并附 sha256，按行拆成 `sections`（含 `plain`、`marked`、`spans`）。
  - 每张卡片自动汇总：所属阶段、章节分布、该知识点下全部细分考点及题号、命中的已验证口诀、图示参考、原对比组与派生对比组、挂接的纠错草案/字幕勘误与已应用的 L1 修复。
  - 全部 68 张卡片题目集合恰好划分 1120 题（不重不漏）；`source_question_ids` 完整。
  - 注意：部分 `Point.content` 只是概括性条款，不能覆盖其全部细分考点；卡片是“原文 + 索引”草稿，不是完整讲义。
- **纠错草案**（`point-cards.json.draft_corrections`，均为 `review_status: "pending-legal-review"`、`validation.passed: false`，**均未应用**到 `optimized.taxonomy`）
  - `draft-281-sentencing`（题 281，`confidence: 0.6`）：细分考点名“7年以上逃逸或情节恶劣”混淆两档刑罚，建议改为“3年以上7年以下：逃逸或特别恶劣情节”。
  - `draft-33721-scoring`（题 33721，`confidence: 0.7`）：细分考点名“12分：轻微伤事故后逃逸，不构成犯罪”分值错误，按记分办法轻微伤/财产损失逃逸尚不构成犯罪的一次记 6 分（轻伤以上或死亡逃逸才记 12 分），建议改为“6分：轻微伤事故后逃逸，不构成犯罪”；本题答案 B 本身不变。
  - 两条均挂接在对应题目的 `optimized.draft_corrections`、对应知识点卡片与抽查队列（高优先级），须由 `subject-expert`（科目一教研）+ `legal`（法务）复核。
- **字幕勘误**（题 33676，`optimized.subtitle_notes` / `point-cards.json.subtitle_notes`，`machine-draft`，`confidence: 0.99`）
  - 源字幕结尾称“所以这道题答案咱们直接选择D选项错误”，但本题是判断题（仅 A 正确 / B 错误），源答案为 B；勘误记录原文摘录、问题说明与建议读法，**不改原字幕**，列入抽查队列 `subtitle-note:subtitle-33676-option-letter`。

## 瘦身运行包 `runtime/`

面向学习端的精简分发数据；开发/审查用的完整 provenance、validation、分级统计仍保留在上方主输出中。`runtime/` 全部为紧凑 JSON，由 `curation/runtime-config.json` 控制，`build.mjs` 确定性生成、`check.mjs` 独立复算。题图不重复打包，JSON 中图片路径仍是 `images/...`，应用分发时把根目录 `images/` 作为资源目录提供（或与 `runtime/` 同放一个资源根）。

| 文件 | 大小 | 内容 |
| --- | ---: | --- |
| `practice.json` | 274 KB | 1120 题纯答题视图，仅 5 个原字段，与源 `practice.json` 完全一致 |
| `review.json` | 201 KB | 答题后复习视图：`id/answer/answer_text/tip/error_rate/rules/visual_refs/compare_group/derived_groups`；题干/选项/图片按 id 与 `practice.json` 关联，不重复存储 |
| `rules.json` | 12 KB | 24 条未排除等级口诀 + 4 条图示参考 + 1 张高速能见度速查表 |
| `groups.json` | 33 KB | 134 个原对比组标签 + 12 个派生对比组（含 676/677 短口诀“横摆变道，下压减速”） |
| `subtitles.json` | 361 KB | 1119 条原字幕，可选按需加载，不进入默认学习展示；已应用 33676 字幕勘误 |
| `first-pass.json` | 17 KB | 首轮必学候选 389 题（`machine-draft` 启发式，覆盖 68/68 上级知识点，含 119 个题图路径） |
| `manifest.json` | 1 KB | 上述 6 个运行文件的字节数与 sha256 |

- **默认短提示**：`review.json[].tip` 按优先级选取一句：已核实专项短提示（`curation/short-tips.json`，9 题）→ 对比组短口诀 → 可靠核心口诀（≤18 字，104 题）→ 可直接用于解题的细分考点名（881 题）→ 不显示（待审内容、或单选项提示会重复答案时，共 126 题）。实测有 994 题给出短提示，目标约 6–15 字；完整字幕留在可选的 `subtitles.json`。
- **纠错与待审隔离**：`281`、`33721` 等 `pending-legal-review` 题的 `tip` 设为 `null`，待审核内容不进入默认提示；`203` 的细分考点已从“隧道”改为“桥梁”；`33676` 的运行字幕将“D选项错误”替换为已核对读法，原始字幕只在开发输出中保留。
- **C 级默认移除**：`curation/runtime-config.json` 的 `rules_exclude_tiers: ["C"]` 使 3 条概率型口诀（`cautious`、`judge-yingdang`、`judge-baojing`）不进入运行包；保留下来的 24 条 S/A/B 口诀之间命中题无重叠（原先 9 道重叠均由 C 级造成），应用无需展示复杂分级/统计字段。
- **相似题/同规则合并**：每题通过 `rules`、`visual_refs`、`compare_group`、`derived_groups` 回指核心规则与对比组；规则覆盖题直接在 `rules.json[].question_ids` 中汇总，同规则题掌握后只需抽查。
- **首轮必学候选（389 题）**：保留全部 340 道 `error_rate ≥ 0.20` 题，再经“补齐原 418 题候选的 301 个细分考点代表 → 补齐未覆盖口诀 → 补齐缺失的 17 个上级知识点代表”选出 389 题；细分考点 318 个（保留原 301 个）、上级知识点 68/68、完整入选派生图片对比组 3 个。`first-pass.json` 同时给出 `priority_order_question_ids`（错误率降序）与按 60 题分批混排后的 `first_pass_question_ids`（判断题正误/题型/知识点交错，首批同时含判断正确、判断错误与单选）。仅作为学习优先级启发式，不保证通过率。
- **未进入运行包的项**：详细逐题讲解、错项分析、变式题练习、大量知识点卡片、法条原文、C 级口诀与全部开发级校验字段；它们仍保留在开发输出中（`point-cards.json`、`hints.json`、`mnemonics.json` 等）。

## review_status 语义

| 值 | 含义 | 当前数量 |
| --- | --- | --- |
| `machine` | 确定性投影/机械规范化/校验，不含教学判断 | 题目聚合 715；抽查队列 7 |
| `machine-curated` | 机器编写并做了一致性校验，待人工抽查 | 题目聚合 402；抽查队列 204 |
| `machine-draft` | 未经人工审核的草稿/参考 | 题目聚合 1（题 33676 字幕勘误）；抽查队列 75 |
| `pending-legal-review` | 涉及法条/处罚，等待人工与法务复核，`validation.passed=false` | 题目聚合 2（题 281、33721）；抽查队列 2 |
| `human-approved` | 人工已核准（当前 **0** 项） | 0 |

题目级的 `optimized.review_status` 是其下 `taxonomy`、`cues`、`group`、`derived_groups`、`hint_meta`、`draft_corrections`、`subtitle_notes` 各项状态的最大值（按上表从低到高），`optimized.confidence` 为各项最小值，`optimized.validation.passed` 仅当全部子项 `passed !== false` 时为 `true`。

## 人工抽查入口

`provenance/review-queue.json` 共 288 项，均未标记 `human-approved`（优先级合计：normal 274 / low 10 / high 4）：

| kind | 数量 | 优先级 | 说明 |
| --- | --- | --- | --- |
| `mnemonic` | 27 | normal / low（C 级 3 条） | 核对已验证口诀的表述与适用范围 |
| `visual_reference` | 4 | low | 核对 4 条图示参考（不计入口诀统计） |
| `group_label` | 134 | normal | 核对原 134 组组名与一句话辨析 |
| `derived_group` | 12 | normal | 核对 12 个派生对比组标题与辨析 |
| `hint` | 31 | normal | 核对重写提示（均不含选项字母） |
| `point_card` | 68 | normal / high（2 张含纠错草案） | 抽查 68 张知识点草稿卡 |
| `subtitle_note` | 1 | low | 核对 33676 字幕口误勘误 |
| `draft_correction` | 2 | high | 281 量刑、33721 记分纠错（人工+法务） |
| `inferred_taxonomy` | 4 | normal | 4 道缺失分类题的补全 |
| `detail_point_override` | 3 | normal | 7732 安全头枕修正、48684 错字修正（各覆盖共用该细分考点 id 的题目）、203 桥梁/隧道修正 |
| `cue_alignment` | 1 | low | 4 题关键词与红字高亮未完全对齐 |
| `detail_point_naming` | 1 | low | 131 个无“主题：”前缀的细分考点名 |

## 更新流程

1. 修改 `curation/` 下对应输入（口诀、图示参考、组标签、派生组、提示、专项短提示、分类决策、运行包配置）。
2. 运行 `node build.mjs` 重建；若某条 S/A/B 口诀出现反例或单选歧义、样本量不足、选择器用了 `detail`、检查项 0 命中、提示/辨析硬编码选项字母、运行包配置/表格引用无效、专项短提示非法、源数据变化，构建会直接失败并说明原因。
3. 运行 `node check.mjs` 做独立复算校验（当前 100,577 条断言全部通过）。
4. 若原始 `../vip-km1/` 确实更新：先人工复核变化，再执行 `node build.mjs --freeze-source` 重新锁定指纹，然后重建并全量校验。
