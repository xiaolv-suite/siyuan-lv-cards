/**
 * 全类型示例卡内容（WO-04 · 24 张卡面，覆盖全部卡型）。
 * 答案段一律用 ==挖空== 或块属性答案（属性问答 / 考试题 / 备注 / 遮挡）——
 * 块内换行没有问答切分语义，裸"问题\n答案"式示例会在问题态泄露答案（审计 D-1）。
 *
 * 24 张 = 13 张旧版示例（kind 原样保留，保证既有示例文档幂等升级）+ 11 张新增：
 * 1) 经典问答 qa；双向 bidi-a / bidi-b
 * 2) 挖空 cloze（多空）/ cloze-single（单空）；分组挖空 cloze-group（超级块两段 = 两个 group）
 * 3) 公式 formula；代码 code；表格 table
 * 4) 超级块问答 superblock（横排 col）/ superblock-row（竖排 row）
 * 5) 分隔符问答 delimited（::）/ delimited-triple（:::）
 * 6) 考试题 choice-single / choice-multi / judge / fill
 * 7) 免侵入属性问答 attr-direct / attr-recite / attr-dual（答案与题干全在块属性）
 * 8) 阶梯列表 sequence（列表块，每行 1 条）
 * 9) 备注问答 memo（custom-memo 作答案）
 * 10) 图片遮挡 occlusion-svg（内联 SVG + custom-lv-occlusion 双组带 label）
 * 11) 多段挖空超级块 superblock-cloze
 *
 * 每条 = { kind 幂等标记, md 内容, attrs 额外块属性 }，kind 写入 custom-lv-sample 供断点恢复；
 * kind 一经发布不得改名（改名会让存量示例文档重复建块）。
 */
export interface SampleCardItem {
    kind: string;
    md: string;
    attrs?: Record<string, string>;
}

/** 内联 SVG 遮挡示例的框数据：两组、各带 label，坐标按整图归一化（parseOcclusion v2 可解析）。 */
const SVG_OCCLUSION_ATTRS: Record<string, string> = {
    "custom-lv-occlusion": JSON.stringify({
        v: 2,
        mode: "hide-all-guess-one",
        activeGroup: 1,
        rects: [
            { x: 0.06, y: 0.3, w: 0.3, h: 0.4, group: 1, label: "数据源" },
            { x: 0.62, y: 0.3, w: 0.3, h: 0.4, group: 2, label: "结果集" },
        ],
    }),
};

export function allTypeSampleCards(): SampleCardItem[] {
    return [
        {
            kind: "qa",
            md: "示例 · 标准问答题：FSRS 调度模型中的 R 代表什么？\n==可提取性（Retrievability），即当前记忆的可提取强度。==",
        },
        {
            kind: "cloze",
            md: "示例 · 挖空题：HTTP 状态码中 ==200== 表示请求成功，==404== 表示资源不存在，==500== 表示服务器内部错误。",
        },
        {
            kind: "superblock",
            md: "{{{col\n示例 · 超级块多段问答：细胞呼吸分为哪三个阶段？\n\n糖酵解、柠檬酸循环、氧化磷酸化。\n\n糖酵解的场所是哪里？\n\n细胞质基质。\n}}}",
        },
        {
            kind: "bidi-a",
            md: "示例 · 双向卡（正向）：「小驴闪卡」的英文插件名是什么？\n==siyuan-lv-cards==",
        },
        {
            kind: "bidi-b",
            md: "示例 · 双向卡（反向）：siyuan-lv-cards 对应的中文插件名是什么？\n==小驴闪卡==",
        },
        {
            kind: "delimited",
            md: "示例 · 分隔符问答（:: 语法）：TCP 三次握手的第一个报文是什么 :: SYN（同步序列号请求）",
        },
        {
            kind: "choice-single",
            md: "示例 · 单选题：地球绕太阳公转一周大约需要多长时间？\nA. 1 天\nB. 30 天\nC. 365 天\nD. 10 年\n==正确答案：C==\n{: custom-exam-type=\"single\" custom-exam-answer=\"C\" custom-exam-analysis=\"地球公转周期约为一年（365.25 天）\"}",
            attrs: { "custom-exam-type": "single", "custom-exam-answer": "C", "custom-exam-analysis": "地球公转周期约为一年（365.25 天）" },
        },
        {
            kind: "choice-multi",
            md: "示例 · 多选题：下列哪些属于哺乳动物？（多选）\nA. 蝙蝠\nB. 鲸鱼\nC. 鳄鱼\nD. 鸭嘴兽\n==正确答案：ABD==\n{: custom-exam-type=\"multiple\" custom-exam-answer=\"ABD\" custom-exam-analysis=\"蝙蝠和鲸鱼是哺乳动物，鸭嘴兽是卵生哺乳动物；鳄鱼是爬行动物\"}",
            attrs: { "custom-exam-type": "multiple", "custom-exam-answer": "ABD", "custom-exam-analysis": "蝙蝠和鲸鱼是哺乳动物，鸭嘴兽是卵生哺乳动物；鳄鱼是爬行动物" },
        },
        {
            kind: "judge",
            md: "示例 · 判断题：FSRS 的参数可以按个人复习数据自动拟合优化。\n==正确答案：对==\n{: custom-exam-type=\"judge\" custom-exam-answer=\"对\" custom-exam-analysis=\"FSRS 用可优化参数拟合记忆模型，比固定参数的 SM-2 更贴合个人曲线\"}",
            attrs: { "custom-exam-type": "judge", "custom-exam-answer": "对", "custom-exam-analysis": "FSRS 用可优化参数拟合记忆模型，比固定参数的 SM-2 更贴合个人曲线" },
        },
        {
            kind: "fill",
            md: "示例 · 填空题（打字作答）：思源笔记本地存储使用的开源数据库是 ____。\n==SQLite==\n{: custom-exam-type=\"fill\" custom-exam-answer=\"SQLite\"}",
            attrs: { "custom-exam-type": "fill", "custom-exam-answer": "SQLite" },
        },
        {
            kind: "code",
            md: "示例 · 代码卡：下面这段 JavaScript 的输出是什么？\n`console.log(typeof null);`\n==\"object\"（历史遗留行为）==",
        },
        {
            kind: "formula",
            md: "示例 · 公式卡：写出正态分布的概率密度函数：\n$f(x) = \\frac{1}{\\sigma\\sqrt{2\\pi}} e^{-\\frac{(x-\\mu)^2}{2\\sigma^2}}$\n==$\\mu$ 是均值，$\\sigma$ 是标准差==",
        },
        {
            kind: "table",
            md: "| 示例 · 表格卡 (FSRS 核心变量) | 全称 | 含义 |\n| --- | --- | --- |\n| D | Difficulty | ==难度== |\n| S | Stability | ==稳定性== |\n| R | Retrievability | ==可提取性== |",
        },
        {
            kind: "cloze-single",
            md: "示例 · 单空挖空：思源笔记把工作空间数据保存在安装目录下的 ==data== 文件夹中。",
        },
        {
            kind: "cloze-group",
            // 超级块的两个子块各成一组（第 1 组 / 第 2 组）：逐组回忆、逐组揭晓，避免一次泄露两段答案。
            md: "{{{row\n示例 · 分组挖空（第 1 组）：TCP 建立连接需要 ==三次握手==。\n\n示例 · 分组挖空（第 2 组）：TCP 断开连接需要 ==四次挥手==。\n}}}",
            attrs: { "custom-lv-card-type": "cloze" },
        },
        {
            kind: "superblock-row",
            md: "{{{row\n示例 · 竖排超级块问答：HTTP 是无状态协议，这意味着什么？\n\n每个请求都独立处理，服务器不会自动保存上一次请求的上下文。\n\n那会话状态通常由什么承担？\n\nCookie、Session 或 Token。\n}}}",
        },
        {
            kind: "delimited-triple",
            md: "示例 · 分隔符问答（::: 描述卡）：光合作用 ::: 绿色植物利用光能，把二氧化碳和水合成有机物并释放氧气的过程，发生在叶绿体中。",
        },
        {
            kind: "attr-direct",
            // direct：正文就是题干，答案只存在块属性里，原文 100% 零涂黄、零改动。
            md: "示例 · 属性问答（direct）：小驴闪卡把复习调度交给谁？",
            attrs: {
                "custom-lv-card-type": "qa",
                "custom-lv-attr-subtype": "direct",
                "custom-lv-answer": "思源内核的 FSRS 调度器；插件只负责体验层与本地数据分析。",
            },
        },
        {
            kind: "attr-recite",
            // recite：题干存 custom-riff-title，正文即完整答案（可配 custom-lv-hint 提示）。
            md: "示例 · 属性问答（recite）：FSRS 的四个核心状态是未学习、学习、复习、悬置。其中「悬置」表示卡片被暂时移出复习队列，但仍保留调度参数，随时可以恢复。",
            attrs: {
                "custom-riff-title": "背诵自测：复述 FSRS 的四个核心状态，并说明「悬置」的含义。",
                "custom-lv-card-type": "qa",
                "custom-lv-attr-subtype": "recite",
                "custom-lv-hint": "四个状态 + 悬置为什么保留参数",
            },
        },
        {
            kind: "attr-dual",
            // dual：正面术语、背面释义，custom-lv-bidi="true" 允许正反双向复习。
            md: "示例 · 属性问答（dual）：普遍存在的；无处不在的。例句：Smartphones have become ubiquitous in daily life.",
            attrs: {
                "custom-riff-title": "ubiquitous",
                "custom-lv-card-type": "qa",
                "custom-lv-attr-subtype": "dual",
                "custom-lv-answer": "adj. 普遍存在的；无处不在的",
                "custom-lv-bidi": "true",
            },
        },
        {
            kind: "sequence",
            // 阶梯列表：入组块必须是列表块本身，题干只存 custom-riff-title。
            md: "* 建立 TCP 连接\n* 发送 HTTP 请求\n* 接收响应并解析\n* 关闭或复用连接",
            attrs: {
                "custom-lv-card-type": "sequence",
                "custom-riff-title": "按顺序回忆一次 HTTP 请求的四个阶段",
            },
        },
        {
            kind: "memo",
            // 备注问答：正文只放题干，答案放 custom-memo（存量思源块备注同样兼容）。
            md: "示例 · 备注问答：思源块备注可以作为闪卡答案，答案保存在哪个属性里？",
            attrs: {
                "custom-memo": "块备注（memo / custom-memo）；答案不写进正文，问题态不会泄题。",
            },
        },
        {
            kind: "occlusion-svg",
            // 内联 SVG（rect / circle / path / text 四个图元）配两组带 label 的遮挡框：
            // 图上刻意不写答案文字，标签只存在 custom-lv-occlusion 里，问题态不会被 SVG 文本泄题；
            // 复习时按组逐框揭晓，label 可作打字自检的期望答案。
            md: "示例 · 内联 SVG 图片遮挡：下图是数据从采集到入库的流程示意，请回忆两个被遮挡区域分别代表什么。 <svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 360 200\" role=\"img\" aria-label=\"数据流示意图\"><rect x=\"4\" y=\"4\" width=\"352\" height=\"192\" rx=\"12\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"/><circle cx=\"90\" cy=\"100\" r=\"28\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"/><rect x=\"242\" y=\"72\" width=\"56\" height=\"56\" rx=\"8\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"/><path d=\"M122 100 H238\" stroke=\"currentColor\" stroke-width=\"2\"/><text x=\"180\" y=\"86\" text-anchor=\"middle\" font-size=\"12\" fill=\"currentColor\">ETL</text></svg>",
            attrs: SVG_OCCLUSION_ATTRS,
        },
        {
            kind: "superblock-cloze",
            // 多段挖空超级块：每段语境各自保留，挖空按段逐空揭晓。
            md: "{{{row\n示例 · 多段挖空：HTTP 状态码按首位分为五类，其中 2xx 表示 ==请求成功==。\n\n4xx 表示 ==客户端错误==，5xx 表示 ==服务器错误==。\n}}}",
            attrs: { "custom-lv-card-type": "cloze" },
        },
    ];
}

/**
 * 旧版 5 张引导示例（保留内容兼容既有幂等标记，onboardingSample1–5 i18n 驱动）。
 */
export function sampleCards(): string[] {
    return [
        "示例 1 · 普通卡：思源内核的 ==FSRS 调度负责计算间隔==，小驴闪卡负责体验增强。",
        "示例 2 · 公式卡：质能方程 $E = mc^2$ 中 $c$ 代表什么？\n==光速（约 3×10⁸ m/s）。==",
        "示例 3 · 挖空卡：FSRS 的四个核心状态是 ==未学习、学习、复习、悬置==。",
        "示例 4 · 列表卡：FSRS 评分四档是 ==遗忘（Again）、困难（Hard）、良好（Good）、简单（Easy）==。",
        "示例 5 · 问答卡：什么是真实保持率（True Retention）？\n==按卡片成熟度分层统计的记忆保持比例，比整体正确率更能反映记忆效果。==",
    ];
}
