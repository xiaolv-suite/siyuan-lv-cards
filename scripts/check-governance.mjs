// 治理一致性校验（docs/17 ↔ docs/31 计数核对自动化）：
// ① docs/17 的 [x] 总数 == docs/31 checkbox="x" 总数
// ② docs/31 summary 块（total/done/open/special/pending）与 entries 实际统计一致
// ③ docs/31 每包 summary.total == 该包 entries 实际数
// ④ docs/17「总计」统计行与 docs/31 summary 一致
// ⑤ 每条 entry 恰有一个主归属（primaryPackage 非空且在 packages 中存在）
// 用法：node scripts/check-governance.mjs（CI 门禁用，不一致退出码 1）
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";

const failures = [];
const md = readFileSync("docs/17-待办清单.md", "utf8");
const idx = JSON.parse(readFileSync("docs/31-待办工作包索引.json", "utf8"));

// ① 勾选总数一致
const mdChecked = (md.match(/^- \[x\]/gm) || []).length;
const idxDone = idx.entries.filter(e => e.checkbox === "x").length;
if (mdChecked !== idxDone) {
    failures.push(`docs/17 [x]=${mdChecked} vs docs/31 done=${idxDone}`);
}

// ② docs/31 summary 与 entries 实际统计
const actualDone = idx.entries.filter(e => e.checkbox === "x").length;
const actualSpecial = idx.entries.filter(e => e.checkbox === "🧪" || e.checkbox === "🧰").length;
const actualTotal = idx.entries.length;
const actualOpen = actualTotal - actualDone - actualSpecial;
const s = idx.summary;
if (s.total !== actualTotal) failures.push(`summary.total=${s.total} vs actual=${actualTotal}`);
if (s.done !== actualDone) failures.push(`summary.done=${s.done} vs actual=${actualDone}`);
if (s.open !== actualOpen) failures.push(`summary.open=${s.open} vs actual=${actualOpen}`);
if (s.special !== actualSpecial) failures.push(`summary.special=${s.special} vs actual=${actualSpecial}`);
if (s.pending !== actualOpen + actualSpecial) failures.push(`summary.pending=${s.pending} vs actual=${actualOpen + actualSpecial}`);

// ③ 每包 summary.total == 实际 entries 数
const byPackage = {};
for (const e of idx.entries) {
    byPackage[e.primaryPackage] = (byPackage[e.primaryPackage] || 0) + 1;
}
for (const pkg of idx.packages) {
    const actual = byPackage[pkg.id] || 0;
    if (pkg.summary.total !== actual) {
        failures.push(`package ${pkg.id} summary.total=${pkg.summary.total} vs actual=${actual}`);
    }
}
for (const key of Object.keys(byPackage)) {
    if (!idx.packages.some(p => p.id === key)) {
        failures.push(`entry primaryPackage "${key}" not found in packages`);
    }
}

// ④ docs/17 总计统计行与 docs/31 summary 一致（单元格数字带 ** 加粗）
const totalRow = md.match(/\|\s*\*\*总计\*\*\s*\|\s*\*\*(\d+)\*\*\s*\|\s*\*\*(\d+)\*\*\s*\|\s*\*\*(\d+)\*\*\s*\|\s*\*\*(\d+)\*\*\s*\|\s*\*\*(\d+)\*\*\s*\|/);
if (!totalRow) {
    failures.push("docs/17 总计统计行未找到");
} else {
    const [, total, done, open, special, pending] = totalRow.map(Number);
    if (total !== s.total) failures.push(`docs/17 总计 total=${total} vs summary=${s.total}`);
    if (done !== s.done) failures.push(`docs/17 总计 done=${done} vs summary=${s.done}`);
    if (open !== s.open) failures.push(`docs/17 总计 open=${open} vs summary=${s.open}`);
    if (special !== s.special) failures.push(`docs/17 总计 special=${special} vs summary=${s.special}`);
    if (pending !== s.pending) failures.push(`docs/17 总计 pending=${pending} vs summary=${s.pending}`);
}

// ⑤ 每条 entry 恰有一个主归属
for (const e of idx.entries) {
    if (!e.primaryPackage) {
        failures.push(`entry ${e.id} missing primaryPackage`);
    }
}

// ⑥ docs/17 分组统计行的 AQ/BZ 抽查（最近治理新增组，防手改漂移）
for (const [groupId, idPrefix] of [["AQ", "AQ-"], ["BZ", "BZ-"]]) {
    const groupEntries = idx.entries.filter(e => e.group === groupId);
    const doneN = groupEntries.filter(e => e.checkbox === "x").length;
    const openN = groupEntries.length - doneN;
    const row = md.match(new RegExp(`\\|\\s*${groupId} [^|]*\\|\\s*(\\d+)\\s*\\|\\s*(\\d+)\\s*\\|\\s*(\\d+)\\s*\\|`));
    if (row) {
        const [, total, done, open] = row.map(Number);
        if (total !== groupEntries.length) failures.push(`${groupId} 组统计 total=${total} vs actual=${groupEntries.length}`);
        if (done !== doneN) failures.push(`${groupId} 组统计 done=${done} vs actual=${doneN}`);
        if (open !== openN) failures.push(`${groupId} 组统计 open=${open} vs actual=${openN}`);
    } else {
        failures.push(`${groupId} 组统计行未找到`);
    }
}

// ⑦ 存储披露一致性：src/index.ts 声明的每个 *_DATA 文件必须在 docs/PRIVACY.md 披露
const indexTs = readFileSync("src/index.ts", "utf8");
const dataFiles = [...indexTs.matchAll(/_DATA = "([^"]+)"/g)].map(m => m[1]);
const privacy = readFileSync("docs/PRIVACY.md", "utf8");
for (const f of dataFiles) {
    if (!privacy.includes(f)) {
        failures.push(`storage file "${f}" not disclosed in docs/PRIVACY.md`);
    }
}

// ⑧ docs/17 基线改为版本事实源指针（解耦 8 份 md 的版本号硬锁；不再要求逐版改 md）
if (!md.includes("当前基线：以 package.json / plugin.json 与 CHANGELOG.md 为准")) {
    failures.push("docs/17 当前基线应指向 package.json / plugin.json 与 CHANGELOG.md（不得硬编码版本号）");
}

// ⑨ 主包体积预算（AT-14：单文件构建约束。修订史：32→95（v0.125.0，AT-12 单文件定案）→98（v0.149.0，BI-4 UI）
// →101（v0.151.0，AT-15 决策）→102（v0.155.0，BI-5/6/7 面板）→75（v0.158.0，AT-17 落地：hub/review 重组件
// 切独立 chunk（script 标签加载，思源移动端加载器同款机制），主包实测 67.14KB——启动传输量结构性回落；
// v0.174.0 dialogs chunk 切分：9 个对话框组件移出主包（挂载器注入防 split-brain），实测 41.89KB，预算第六次修订 ≤75→≤55KB 锁定收益；
// v0.210.6 顶栏条目自愈保活、数据重载回音抑制与 22 槽位生命周期治理，预算第七次修订 ≤55→≤58KB；
// v0.217.0 落地 22 槽位不可变快照持久化队列、跨页签卡包作用域穿透、撤销日志增量回滚与全局命令注册，主包实测 60.65 KiB，预算第八次修订 ≤58→≤62KB；
// v0.225.0 落地思源笔记文档深度联动（块属性镜像、来源反链构建、动态看板生成、双向制卡流与扩展设置），预算第九次修订 ≤62→≤68KB；⑤ e2e-isolated 已含 chunk 可服务断言。
// v0.233.0 落地 Epoch 7 全生态协同基础设施（Protocol v1.7.5：桌面 Bento 吸附罗盘、去中心化通知 Coordinator、全端穿透搜索与跨插件自动化），预算第十次修订 ≤68→≤100KB。
// v0.233.2 落地 Launchpad 5.5 + 3.8.10 原生桥（showDocTreeNativeMenu/openNativeAssetPicker/toggleNativeDock）与全端 IME/安全区加固，主包实测 120.71 KiB，预算第十一次修订 ≤100→≤128KB。
// v0.233.3 落地罗盘极速工作台（一键记事/LifeLog/日记底部/任务管理器）及手机端双入口自愈与草稿恢复，主包实测 129.2 KiB，预算第十二次修订 ≤128→≤136KB。
// v0.233.9 落地统一底座 v210、SiYuan v3.9 双轨制卡三态兼容与全生态跨机容灾/AI 路由，主包实测 ~150KB gzip，预算第十三次修订 ≤136→≤156KB。
// 2026-12-12 孙堃裁定按实际补预算（主包实测 283 KiB），保留启动测量；预算第十四次修订 ≤156→≤300KB。
// 2026-12-20 经孙堃批准 300→308KB（KIT-10/11 共享生命周期使主包 gzip 314,174 B）；预算第十五次修订 ≤300→≤308KB。
// dist 不存在时跳过——check 阶段先于 build）
// 单一事实源：与 check-bundle-budget.mjs 共用 bundle-budget.json，有效上限 = min(hard, ratchet)，不再维护 308K 旁路常量。
let mainGzipBudget = 0;
try {
    const budget = JSON.parse(readFileSync("bundle-budget.json", "utf8"));
    const ratchet = Math.floor(budget.ratchetBaselineBytes * (1 + budget.ratchetMaxGrowthPercent / 100));
    mainGzipBudget = Math.min(budget.hardMaxBytes, ratchet);
} catch (err) {
    failures.push(`读取 bundle-budget.json 失败：${err instanceof Error ? err.message : String(err)}`);
}
if (mainGzipBudget > 0 && existsSync("dist/index.js")) {
    const gz = gzipSync(readFileSync("dist/index.js"));
    if (gz.length > mainGzipBudget) {
        failures.push(`主包 gzip ${gz.length} B 超预算 ${mainGzipBudget} B（bundle-budget.json 有效上限 = min(hard, ratchet)）`);
    }
}

// ⑩ UI 层 import 边界（AX-8，v0.198.0）：src/ui 与 src/chunks 不得直连内核数据端点——
// siyuan 包只允许展示级 helper（showMessage/openTab）；数据面必须经 src/api 收口（超时/错误层统一）。
// 白名单外导入即失败；新增白名单项须在本节登记理由。
const UI_SIYUAN_ALLOW = new Set(["showMessage", "openTab"]);
function walkUiFiles(dir) {
    const out = [];
    for (const name of readdirSync(dir)) {
        const p = `${dir}/${name}`;
        if (statSync(p).isDirectory()) {
            out.push(...walkUiFiles(p));
        } else if (p.endsWith(".svelte") || p.endsWith(".ts")) {
            out.push(p);
        }
    }
    return out;
}
for (const dir of ["src/ui", "src/chunks"]) {
    if (!existsSync(dir)) { continue; }
    for (const file of walkUiFiles(dir)) {
        const text = readFileSync(file, "utf8");
        for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']siyuan["']/g)) {
            for (const name of m[1].split(",").map(s => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
                if (!UI_SIYUAN_ALLOW.has(name)) {
                    failures.push(`AX-8 边界：${file} 从 "siyuan" 导入 "${name}"（UI 层只允许展示级 helper：${[...UI_SIYUAN_ALLOW].join("/")}；数据面请走 src/api）`);
                }
            }
        }
    }
}

if (failures.length > 0) {
    console.error("治理一致性校验失败：");
    for (const f of failures) {
        console.error("  - " + f);
    }
    process.exit(1);
}
console.log(`governance OK: ${actualTotal} entries, ${actualDone} done, ${idx.packages.length} packages, docs/17 ↔ docs/31 一致${existsSync("dist/index.js") ? `, main gzip ${Math.round(gzipSync(readFileSync("dist/index.js")).length / 1024)}KB` : ""}`);
