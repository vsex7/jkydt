# 驾校一点通 · VIP 科目一

主库共 **1,120 道**，含 580 道判断题和 540 道单选题。覆盖 **精选 500 题（5 卷）**、**专项 951 题（10 组）** 与 **考前秘卷 200 题（2 套）**，按原题号去重，每道题保留全部归属。以安装包题库 `20261026115318` 为基础，从同一手机的小车更新库 `20261227104008` 补入 751 号题及缺失的板书字幕与细分考点关联，并导入小车科目一模拟考试组卷规则表。

## 答题和复习

| 需要的内容 | JSON | SQLite |
| --- | --- | --- |
| 答题时显示 | [practice.json](practice.json) | `practice` 视图 |
| 交卷后核对答案、查看讲解 | [questions.json](questions.json) | `questions` 视图 |
| 按原卷、专项、考前秘卷或易混淆组练习 | [groups.json](groups.json) | `featured`、`special`、`secret`、`comparison_groups` |
| 模拟考试组卷规则 | [exam-rules.json](exam-rules.json) | `t_app_exam_regular*`、`t_app_exam_rule*` |
| 题图 | [images/](images/) | `image_files.media_content` |

[完整 SQLite 文件](vip.sqlite3) 内嵌所有题图，可以独立使用。JSON 文件使用 UTF-8，图片路径相对于本目录。答题时只读 `practice` 或 `practice.json`，可取得题号、题型、题干、有效选项与图片。关键词、标红、答案、字幕和知识点只在复习数据里提供。纯答题端只需复制 `practice.json` 和 `images/`。不要将整个目录作为答题端公开资源，完整数据库和复习文件都含答案。

在本目录执行下列命令可按原始卷内顺序取出精选一前三道练习题或秘卷一前三道练习题。

```sh
sqlite3 -readonly vip.sqlite3 'SELECT p.* FROM practice p JOIN featured f ON f.question_id=p.id WHERE f.paper_no=1 ORDER BY f.position LIMIT 3'
sqlite3 -readonly vip.sqlite3 'SELECT p.* FROM practice p JOIN secret s ON s.question_id=p.id WHERE s.paper_no=1 ORDER BY s.position LIMIT 3'
```

交卷后用题号取回讲解。第 7732 题在两个源库中都没有字幕，复习时可显示单独标注的知识点提示。

```sql
SELECT id, answer, answer_text, subtitle, review_hint, review_hint_source
FROM questions WHERE id=7732;
```

`review_hint` 仅在缺字幕、上级知识点或视频地址时提供，界面请标作“复习提示”。`review_hint_source` 为 `point.content` 时引用该题已有的知识点正文，为 `detail_point.name` 时引用细分考点。原缺失字段仍为空。

## 原分类

- **精选**取自 `t_app_question_category` 的 `gs='xc'`、`kemu=1`、`category=5`。按原始 `sort_order` 的 1 至 500 顺序，每 100 道分一卷。卷次和名称来自手机界面，五卷首题的题干及选项均已抽查。JSON 的 `featured` 对应 SQLite 的 `featured` 视图，`position` 从 1 开始。
- **专项**取自 `t_vip_point_question`。原始分组键为 `pid`，源表未提供组名或独立排序字段。下表与 `topic_hint` 是根据关联考点归纳的检索提示，分组以原始编号为准。`groups.json` 保留源表读取顺序。JSON 的 `special.pid` 对应 `questions.vip_pid`，与普通知识点的 `Point.id` 分开使用。
- **考前秘卷**取自 `t_app_question_category` 的 `gs='xc'`、`kemu=1`、`category IN (3, 4)`，按 `sort_order` 1 至 100 排序。两套秘卷互不重合，合计 200 题：其中 157 题与原 1,077 题重合，**新增 43 题**（29 单选 + 14 判断，含 30 张新增 WebP 题图）。JSON 的 `secret_paper` 对应 SQLite 的 `secret` 视图和 `vip_secret_papers` 表。
- **其他原始分类关系**保存在 `t_app_question_category` 和 JSON 的 `categories` 中，共 40 个分类代码、3,450 条记录。仅包含这 1,120 道题的关系。有 30 道专项题没有通用分类行。读取全部题目以 `practice` 或 `questions` 为起点，避免用通用分类内连接筛掉这 30 题。
- **751 号题**位于专项 32 第 88 位，在 740 和 755 之间。知识点为“交通标志”，细分考点为“警告：注意儿童”。源库没有为其分配精选试卷、通用分类或易混淆组。[原始核对记录](../vip-km1-audit/recovered-751.json) 只用于追溯，导入时不要重复添加。
- **易混淆对比**使用 `groups.json` 的 `comparison` 或按 `questions.comparison_group` 取非空分组。只使用组内实际存在的 VIP 成员，跳过单题组。合入 43 道秘卷新题及 34 条易混淆关联后，可对比练习组由 115 组增至 **134 组**（351 题）。

| 精选卷次 | 手机显示名称 | 题数 | 其中也属于专项 |
| --- | --- | ---: | ---: |
| 1 | 高频100题 | 100 | 98 |
| 2 | 高频100题 | 100 | 39 |
| 3 | 高频100题 | 100 | 89 |
| 4 | 易错100题 | 100 | 81 |
| 5 | 冲刺100题 | 100 | 67 |

| 秘卷编号 | 原始 category | 名称 | 副标题 | 题数 | 与原 1,077 题重合 | 新增题数 |
| ---: | ---: | --- | --- | ---: | ---: | ---: |
| 1 | 3 | 考前冲刺秘卷一 | 新规考点提炼 | 100 | 74 | 26 |
| 2 | 4 | 考前冲刺秘卷二 | 精选高频考点 | 100 | 83 | 17 |

| 原始 pid | 专项主题提示 | 题数 | 其中也属于精选 |
| ---: | --- | ---: | ---: |
| 7 | 扣分 | 79 | 47 |
| 23 | 特殊天气 | 38 | 4 |
| 24 | 交警手势 | 12 | 2 |
| 25 | 记分周期 | 48 | 30 |
| 26 | 罚款 | 25 | 16 |
| 28 | 判刑与扣留 | 66 | 45 |
| 29 | 驾驶证与机动车登记 | 130 | 78 |
| 30 | 事故与故障处理等 | 166 | 73 |
| 31 | 速度与灯光 | 99 | 23 |
| 32 | 通行原则等 | 288 | 56 |

## 模拟考试组卷规则

`exam-rules.json` 与 `vip.sqlite3` 中的 4 张 `t_app_exam_*` 表（`gs='xc' AND kemu=1`）在安装包与更新库中完全一致：

- **标准模式（`t_app_exam_regular` / `t_app_exam_rule`）**：100 题，45 分钟（2,700 秒），90 分及格，每题 1 分；全国默认（`city_id=0, areacode=0`）按章节配比抽题共 40 判断 + 60 单选（含 20 难题），另保留 360 行各省市地方配比。
- **新规/精简模式（`t_app_exam_regular_newrule` / `t_app_exam_rule_newrule`）**：50 题，30 分钟（1,800 秒），90 分及格，每题 2 分；4 个章节共 20 判断 + 30 单选（含 10 难题）。

## 字段与覆盖范围

| 数据 | 涉及题数 | 使用说明 |
| --- | ---: | --- |
| 题干、有效选项、答案 | 1,120 | JSON 的 `options` 按 A 至 D 编排，`answer` 为字母，`answer_text` 为原文，`answer_index` 从 1 开始。判断题 A 为正确、B 为错误。 |
| 题图 | 377 | 按字节去重后 356 张 WebP。原始文件名与网址在 `image_refs` 和 `image_info` 中。 |
| 讲解字幕 | 1,119 | 原有 976 条，补回 104 条（含秘卷新题 4 条及 751 号题 1 条），连同板书元数据保存。字段 `subtitle_version` 标明来源版本。 |
| 知识点 | 1,116 | 23 个上级分组、68 个知识点。330783、330788、330798、330799 缺少上级知识点关联，均已有原字幕和细分考点。 |
| 细分考点 | 1,120 | 覆盖全部题目。来源版本见 `detail_point_version`。 |
| 标红与关键词 | 547 / 288 | 仅使用可对齐原题干的标记，`red_question` 删除【】后与展示题干一致。6 道另有选项标记。 |
| 易混淆题 | 376 | 原始关系共 159 组。可对比练习的 134 组包含 351 道题。 |
| 视频讲解地址 | 1,090 | 缺视频地址的 30 题均有讲解字幕，并提供细分考点提示。 |
| 题目及答案音频地址 | 1,120 | 同时保留分段朗读地址。 |

题图已离线保存。视频、封面、音频、板书 ZIP 保留源库提供的地址与元数据，未下载或验证远程地址。未收录个人答题记录、账号或支付信息。

## 来源与兼容性

- `source` 记录驾校一点通 `com.jxedt` 18.9.1 内置的 `assets/csndb004e85.data2 → assets/packages/updb.db`。`supplement_source` 记录同一应用下的 `update/db/question/0/xc.db`。751 号题全条来自更新库；其余 1,119 题（含秘卷新增 43 题）均来自安装包原库，缺失的 4 条秘卷字幕从更新库补入。
- `web_note` 保留全部 43 个原始字段。`raw_questions` 保留来自安装包原库的 1,119 道题。读取当前全部题目请用 `questions` 或 `practice`。`raw_` 前缀表保留调整前的存储值，`supplement_` 前缀表只放新增关联。题号 27170、33412、33463、33612 的判断题残留选项已在展示时隔离。避免按题干合并，题号 938、939 的题干与选项相同，题图和答案不同。
- 对外的关联表沿用原名，长整数记录 ID 投影为十进制文本，可由 Node.js 默认模式读取。直接访问 `raw_` 原表时，须启用 `statement.setReadBigInts(true)` 或用 `CAST(id AS TEXT)`。
- 通过 [审查与修复记录](../vip-km1-audit/README.md) 查看源库缺项、编号核对结果和本地验证命令。
