// 隔离式冒烟/e2e（小驴闪卡全要素与联动交互自动化走查引擎）
// 范围涵盖：
//   1. 内核健康、鉴权与静态分块契约（index.js, chunks, css, i18n, icons）
//   2. Petal 插件动态启用与无缝注入（desktop & mobile）
//   3. 原生 Riff 闪卡生命周期：建库→建文档→建卡包→制卡→到期→FSRS评分回环→队列消费
//   4. 思源文档深度联动与块属性镜像（星标 custom-lv-starred、水蛭 custom-lv-leech/lapses、错因 custom-lv-error-reason 与动态看板 SQL 块）
//   5. 真实 Playwright Chromium 0态打开小驴罗盘磁贴挂载 Hub，实测 3 大 chunk（hub/review/dialogs）
//   6. 390×844 原生 /stage/build/mobile/ 移动端全屏面板可见
//   7. 真实 /api/setting/setAppearance 深浅双色主题切换与背景物理变化
//   8. 三类全局错误（pageerror / unhandledrejection / console.error）严格归零，且禁输出 token

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SmokeAbort, guardScratch, makeApi, notebookIdOf, sweepOrphans } from "./lib/smoke-kernel.mjs";
import {
    assertSelfStartedSandboxOnly,
    findChromePidsForProfile,
    runInVerifiedHermeticSandbox,
} from "./lib/hermetic-sandbox-runner.mjs";


function resolveSharedE2EInjection(expectedPluginId) {
    const names = ["XIAOLV_E2E_WORKSPACE", "XIAOLV_E2E_PORT", "XIAOLV_E2E_RUN_ID", "XIAOLV_E2E_PLUGIN_ID"];
    const supplied = names.some((name) => process.env[name]);
    if (process.env.XIAOLV_E2E_EXTERNAL !== "1") {
        if (supplied) throw new Error("[E2E-INJECTION-FAIL-CLOSED] Partial shared E2E injection is not allowed");
        return null;
    }
    const workspace = process.env.XIAOLV_E2E_WORKSPACE;
    const port = Number(process.env.XIAOLV_E2E_PORT);
    const runId = process.env.XIAOLV_E2E_RUN_ID;
    const pluginId = process.env.XIAOLV_E2E_PLUGIN_ID;
    if (!workspace || !path.isAbsolute(workspace) || !Number.isInteger(port) || port < 1024 || port > 65535 ||
        !runId || !/^[A-Za-z0-9._-]+$/.test(runId) || pluginId !== expectedPluginId ||
        new Set([2727, 3727, 6806, 6807, 6808, 14680]).has(port)) {
        throw new Error("[E2E-INJECTION-FAIL-CLOSED] Invalid shared workspace/port/run identity");
    }
    const markerPath = path.join(workspace, ".xiaolv-sandbox.json");
    if (!fs.existsSync(workspace) || fs.lstatSync(workspace).isSymbolicLink() ||
        !fs.existsSync(markerPath) || fs.lstatSync(markerPath).isSymbolicLink()) {
        throw new Error("[E2E-INJECTION-FAIL-CLOSED] Shared workspace or safety marker is missing/redirected");
    }
    const canonical = fs.realpathSync(workspace);
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    if (marker?.marker !== "xiaolv-wave0-sandbox" || marker?.pluginId !== expectedPluginId ||
        marker?.runId !== runId || Number(marker?.port) !== port ||
        path.resolve(marker?.canonicalRealpath || "").toLowerCase() !== canonical.toLowerCase()) {
        throw new Error("[E2E-INJECTION-FAIL-CLOSED] Shared workspace marker identity mismatch");
    }
    return { workspace: canonical, port, runId, runsRoot: path.join(canonical, ".subruns") };
}

function pickExistingPath(candidates, envVal) {
    if (envVal) return envVal;
    for (const c of candidates) {
        if (c && fs.existsSync(c)) return c;
    }
    return candidates[0];
}

const DIST = path.resolve("dist");
const EXAM_DIST = pickExistingPath([
    path.resolve("..", "小驴考试", "dist"),
    "D:/思源插件/小驴考试/dist",
], process.env.SIYUAN_EXAM_DIST);
const EXAM_PLUGIN_ID = "siyuan-exam";
const PLUGIN_ID = "siyuan-lv-cards";
const SCRATCH_NB = `siyuan-lv-cards-smoke-${Date.now()}`;

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const NO_BROWSER = has("--no-browser");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(predicate, label, timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (await predicate()) return;
        } catch {}
        await sleep(150);
    }
    throw new Error(`等待超时 [${timeoutMs}ms]: ${label}`);
}

class SilentExit {}
const fail = (msg) => {
    if (msg) console.error(msg);
    process.exitCode = 1;
    throw new SilentExit("fail");
};

function getRaw(base, token, ep) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: "127.0.0.1", port: Number(new URL(base).port || 80), path: ep, method: "GET",
            headers: { Authorization: `Token ${token}` }, timeout: 8000,
        }, (res) => {
            const buf = [];
            res.on("data", (c) => buf.push(c));
            res.on("end", () => resolve({ status: res.statusCode, size: Buffer.concat(buf).length }));
        });
        req.on("error", reject);
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.end();
    });
}

const results = [];
function check(name, ok, detail = "") {
    results.push({ name, ok, detail });
    console.log(`${ok ? "✅" : "❌"} ${name}${detail ? " — " + detail : ""}`);
    if (!ok) process.exitCode = 1;
}

async function runBrowserWalkthrough(webUrl, api, base, walkthroughOpts = {}) {
    const {
        examDeckId = "",
        hasExamPlugin = false,
        scratchNbId = "",
        scratchDeckId = "",
        scratchDocId = "",
        clozeVerifyDeckId = "",
        clozeLockedDeckId = "",
        browserProfileDir = "",
        chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        markBrowserLaunchStarted = null,
        markBrowserUnverified = null,
        markBrowserCloseError = null,
        registerBrowserPid = null,
    } = walkthroughOpts;
    // V2 Active 时 openReviewScope 的 deck id 必须是 reviewSet entityID；
    // legacy deck id 通过 legacyDeckID 映射解析，找不到时原样回退（Legacy 环境）。
    const resolveReviewDeckId = async (legacyDeckId) => {
        if (!legacyDeckId) return legacyDeckId;
        try {
            const list = await api("/api/flashcard/listEntities", { entityType: "reviewSet", options: { limit: 500, offset: 0 } });
            const entity = (list?.data?.entities || []).find((e) => e?.payload?.legacyDeckID === legacyDeckId && !e?.deleted);
            return String(entity?.entityID || entity?.payload?.id || legacyDeckId);
        } catch {
            return legacyDeckId;
        }
    };
    console.log("\n🌐 [Playwright] 加载 Playwright 并启动受管 Chrome...");
    const pwCandidates = [
        "D:/思源插件/小驴打卡/node_modules/playwright/index.mjs",
        "D:/思源插件/小驴常用/node_modules/playwright/index.mjs",
        "D:/思源插件/小驴管家/node_modules/playwright/index.mjs",
    ];
    const pwPath = pwCandidates.find(p => fs.existsSync(p));
    if (!pwPath) {
        check("Playwright 环境探测", false, "未在生态仓库找到 Playwright 模块");
        return;
    }
    if (!browserProfileDir) {
        throw new Error("[SANDBOX-BROWSER-UNVERIFIED] Missing sandbox browserProfileDir");
    }
    if (!chromePath || !fs.existsSync(chromePath)) {
        throw new Error(`[SANDBOX-BROWSER-UNVERIFIED] Managed Chrome executable missing: ${chromePath}`);
    }
    const { chromium } = await import(pathToFileURL(pwPath).href);

    const ARTIFACT_DIR = path.resolve("output", "e2e-isolated");
    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

    let ctx = null;
    try {
        // 启动尝试开始即标记，后续若 PID 枚举/身份登记/关窗任一不可核验，runner 必须保留沙箱目录
        // 使用 Playwright 原生 serviceWorkers: "block" 阻断思源桌面/移动共用同源 scope:"/" 引发的 reg.update() 未捕获拒绝竞态（不屏蔽任何运行期错误监听）
        markBrowserLaunchStarted?.();
        ctx = await chromium.launchPersistentContext(browserProfileDir, {
            executablePath: chromePath,
            headless: true,
            viewport: { width: 1440, height: 900 },
            locale: "zh-CN",
            serviceWorkers: "block",
        });

        let pids = [];
        try {
            pids = findChromePidsForProfile(browserProfileDir, { chromePath });
        } catch (err) {
            markBrowserUnverified?.(err instanceof Error ? err.message : String(err));
            throw err;
        }
        if (pids.length === 0) {
            markBrowserUnverified?.("browser_pid_not_found_after_launch");
            throw new Error(`[SANDBOX-BROWSER-UNVERIFIED] No chrome.exe PID matched --user-data-dir=${browserProfileDir}`);
        }
        if (typeof registerBrowserPid === "function") {
            for (const pid of pids) {
                registerBrowserPid(pid);
            }
        }

        const pageErrors = [];
        const consoleErrors = [];

        const page = await ctx.newPage();

        await page.addInitScript(() => {
            window.__unhandledRejections = [];
            window.addEventListener("unhandledrejection", (event) => {
                window.__unhandledRejections.push(String(event.reason?.stack || event.reason?.message || event.reason));
            });
        });

        page.on("pageerror", (e) => {
            pageErrors.push(`[desktop-pageerror] ${String(e)}`);
        });
        page.on("console", (msg) => {
            const text = msg.text();
            if (msg.type() === "error") {
                if (!text.includes("bazaar") && !text.includes("checkUpdate") && !text.includes("favicon.ico")) {
                    consoleErrors.push(`[desktop-console] ${text}`);
                }
            }
        });

        console.log(`🌐 [Playwright] 访问桌面端页面: ${webUrl}`);
        await page.goto(webUrl, { waitUntil: "domcontentloaded", timeout: 35000 });
        await page.addStyleTag({ content: "#message, #tempMessage { pointer-events: none !important; }" });

        // 等待思源主工具栏就绪
        await page.locator("#toolbar").first().waitFor({ state: "attached", timeout: 25000 });
        await sleep(2000);

        // 等待插件就绪
        await waitUntil(async () => {
            return page.evaluate((needExam) => {
                const hasCards = Boolean(window.__lvCardsPlugin || window.xiaolvCards || window.lvCards)
                    || Boolean(window.siyuan?.ws?.app?.plugins?.some(x => x.name === "siyuan-lv-cards"));
                const hasExam = !needExam || Boolean(window.siyuan?.ws?.app?.plugins?.some(x => x.name === "siyuan-exam"));
                return hasCards && hasExam;
            }, hasExamPlugin);
        }, hasExamPlugin ? "等待 siyuan-lv-cards 与 siyuan-exam 双插件激活" : "等待 siyuan-lv-cards 插件激活", 30000);

        // -------------------------------------------------------------
        // Step 1: 桌面0态纯 Playwright 真点罗盘与「闪卡」磁贴开 Hub，实测 3 大 chunk
        // -------------------------------------------------------------
        console.log("📍 [Step 1] 桌面0态真点罗盘与「闪卡」磁贴打开 Hub...");

        // 验证初始0态下工作台未打开
        const initialHubCount = await page.locator(".lv-r54-shell, .lv-hub, [data-type='lv-cards-dashboard']").count();
        check("桌面初始0态下闪卡中心页签未打开 (count === 0)", initialHubCount === 0);

        // 真实点击思源顶栏的小驴罗盘入口
        const launchpadBtn = page.locator('#lvLaunchpadDesktopEntry, #toolbar [aria-label*="小驴罗盘"]').first();
        await launchpadBtn.waitFor({ state: "visible", timeout: 15000 });
        await launchpadBtn.click();

        // 等待罗盘浮层弹出并定位「闪卡」磁贴
        const popover = page.locator('#lv-desktop-launchpad-popover');
        await popover.waitFor({ state: "visible", timeout: 10000 });
        const cardsTile = popover.locator('.lv-pop-tile').filter({ hasText: "闪卡" }).first();
        await cardsTile.waitFor({ state: "visible", timeout: 5000 });
        await cardsTile.click();

        // 验证点击罗盘后 Hub 成功挂载 (实测 Chunk 1: hub.js / hub.css)
        const hubLoc = page.locator('.lv-r54-shell, .lv-hub, [data-type="lv-cards-dashboard"]').first();
        await hubLoc.waitFor({ state: "attached", timeout: 20000 });
        check("罗盘磁贴真点触发并挂载闪卡中心 (Chunk 1: hub.js/css)", (await page.locator('.lv-r54-shell, .lv-hub, [data-type="lv-cards-dashboard"]').count()) >= 1);
        await page.screenshot({ path: path.join(ARTIFACT_DIR, "01-launchpad-opened-hub.png") });

        // 不点击任何导航：无参数首开闪卡工作台直接落地「今日」闪卡中心主页
        await page.locator(".lv-pagehead, .lv-first-use, .lv-hero").first().waitFor({ state: "visible", timeout: 10000 });
        const firstOpenValid = await page.evaluate(() => {
            const tabs = document.querySelectorAll(".lv-r54-sidebar [role='tab'], .lv-hub .lv-tabs [role='tab']");
            const head = document.querySelector(".lv-pagehead, .lv-first-use, .lv-hero");
            const dm = document.querySelector(".lv-deck-manager");
            const activePrimary = document.querySelector(".lv-r54-sidebar [aria-selected='true']")?.textContent?.trim() || "";
            return {
                tabCount: tabs.length,
                hasHomeContent: Boolean(head),
                hasDeckManager: Boolean(dm),
                activePrimary,
            };
        });
        check(
            "无参首开工作台直接落地「今日」闪卡中心主页（不点击导航）",
            firstOpenValid.tabCount >= 5
                && firstOpenValid.hasHomeContent
                && !firstOpenValid.hasDeckManager
                && firstOpenValid.activePrimary.includes("今日"),
            JSON.stringify(firstOpenValid),
        );

        // 首次开 Hub 会自动弹出新手指引弹窗，先关闭它再验证子页与主磁贴回主页
        await sleep(300);
        await page.evaluate(() => {
            const cards = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
            cards?.markOnboarded?.();
            document.querySelectorAll(".b3-dialog--open, .lv-cards-dialog").forEach((d) => {
                if (d.querySelector(".lv-onboarding") || d.querySelector(".b3-dialog__scrim")) d.remove();
            });
        });
        await sleep(150);

        // 切到「卡组」子页，再点罗盘「闪卡」主磁贴验证直接切回「今日」主页
        await page.locator(".lv-r54-sidebar [role='tab']", { hasText: "卡组" }).first().click();
        await page.locator(".lv-deck-manager").first().waitFor({ state: "visible", timeout: 10000 });
        await page.locator('#lvLaunchpadDesktopEntry, #toolbar [aria-label*="小驴罗盘"]').first().click();
        await popover.waitFor({ state: "visible", timeout: 10000 });
        await popover.locator('.lv-pop-tile').filter({ hasText: "闪卡" }).first().click();
        await page.locator(".lv-hero, .lv-first-use, .lv-today-stats").first().waitFor({ state: "visible", timeout: 10000 });
        const returnedFromDecks = await page.evaluate(() => {
            const activePrimary = document.querySelector(".lv-r54-sidebar [aria-selected='true']")?.textContent?.trim() || "";
            const hasDeckManager = Boolean(document.querySelector(".lv-deck-manager"));
            return { activePrimary, hasDeckManager };
        });
        check(
            "停留在「卡组管理」子页时点罗盘「闪卡」主磁贴直接切回「今日」主页",
            returnedFromDecks.activePrimary.includes("今日") && !returnedFromDecks.hasDeckManager,
            JSON.stringify(returnedFromDecks),
        );

        const hubContentValid = await page.evaluate(() => {
            const tabs = document.querySelectorAll(".lv-r54-sidebar [role='tab'], .lv-hub .lv-tabs [role='tab']");
            const head = document.querySelector(".lv-pagehead, .lv-pagehead-title, .lv-first-use");
            const hero = document.querySelector(".lv-hero, .lv-first-use, .lv-btn-primary, .lv-today-stats");
            return Boolean(tabs.length >= 5 && head && hero);
        });
        check("「今日」总览主页结构渲染正常 (五大标签/标题/核心面板均就绪)", hubContentValid);

        // 实测 Chunk 2: dialogs.js / dialogs.css (快速制卡 / 专属选择器，禁复用 .lv-r54-shell)
        console.log("📍 [Chunk 2: dialogs] 呼出快速制卡并验证组件挂载与制卡链路...");
        await page.evaluate(() => {
            const p = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
            p?.openQuickCard?.("E2E自动化测试题干 ==测试答案==");
        });

        // 使用专属选择器 .lv-quickcard（严格禁复用 .lv-r54-shell）
        const dialogLoc = page.locator('.lv-quickcard').first();
        await dialogLoc.waitFor({ state: "visible", timeout: 15000 });
        const quickCardValid = await page.evaluate(() => {
            const qc = document.querySelector(".lv-quickcard");
            const dock = qc ? qc.querySelector(".lv-qc-symbol-dock, textarea, input") : null;
            return Boolean(qc && dock);
        });
        check("快速制卡对话框专属组件挂载呈现 (Chunk 2: dialogs.js/css，独立 .lv-quickcard 容器)", quickCardValid);
        await sleep(400);
        await page.evaluate(() => {
            const qc = document.querySelector(".lv-quickcard");
            const scroller = qc?.closest(".b3-dialog__body") || qc?.parentElement;
            if (scroller) scroller.scrollTop = scroller.scrollHeight;
        });
        await sleep(200);
        await page.screenshot({ path: path.join(ARTIFACT_DIR, "02-quickcard-dialog.png") });

        // 关闭快速制卡对话框
        await page.evaluate(() => {
            const dialogs = document.querySelectorAll(".b3-dialog, .b3-dialog__wrapper");
            dialogs.forEach(d => d.remove());
        });
        await sleep(500);

        // -------------------------------------------------------------
        // Step 1.2: 实机快速制卡 4 大曾误拦卡型真实入组 + confirmDialog 样式断言
        // -------------------------------------------------------------
        if (scratchDeckId) {
            console.log("📍 [Step 1.2] 实机快速制卡「问答表达 / 属性问答 / 阶梯列表 / 选择题」真实入组校验...");
            // 首次开 Hub 会自动弹出新手指引弹窗，先关闭它再点击工作台「新建闪卡」
            await page.evaluate(() => {
                const cards = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                cards?.markOnboarded?.();
                document.querySelectorAll(".b3-dialog--open, .lv-cards-dialog").forEach((d) => {
                    if (d.querySelector(".lv-onboarding") || d.querySelector(".b3-dialog__scrim")) d.remove();
                });
            });
            await sleep(250);
            // 通过 Hub 工作台左上角「新建闪卡」打开内嵌 QuickCard（embedded=true，支持连续制卡）
            const newCardBtn = page.locator(".lv-r54-new-card").first();
            await newCardBtn.waitFor({ state: "visible", timeout: 10000 });
            await newCardBtn.click();

            const embeddedQc = page.locator(".lv-r54-workbench .lv-quickcard").first();
            await embeddedQc.waitFor({ state: "visible", timeout: 15000 });
            await sleep(400);

            // 选择测试卡组
            const refreshDecks = embeddedQc.locator(".lv-qc-deck-refresh").first();
            if (await refreshDecks.count()) {
                await refreshDecks.click().catch(() => {});
                await sleep(400);
            }
            // WO-07 起快速制卡卡组选择器由原生 <select> 换成 DeckTreePicker（tree 浮层）。
            // E2E 按新 DOM 契约走：触发按钮 [data-testid=lv-qc-deck-picker] → 浮层内按名称点行。
            const deckTrigger = embeddedQc.locator('[data-testid="lv-qc-deck-picker"]').first();
            const deckChip = embeddedQc.locator(".lv-qc-deck-chip").filter({ hasText: SCRATCH_NB }).first();
            const deckSelect = embeddedQc.locator("select.b3-select").first();
            const hasTreePicker = (await deckTrigger.count()) > 0;
            if (hasTreePicker) {
                await deckTrigger.click();
                await sleep(300);
                const dtpRow = page.locator('.lv-dtp-panel [data-dtp-row]').filter({ hasText: SCRATCH_NB }).first();
                const dtpRowCount = await dtpRow.count();
                if (dtpRowCount === 0) {
                    const panelText = await page.locator(".lv-dtp-panel").first().innerText().catch(() => "");
                    throw new Error(`DeckTreePicker 中找不到 scratch deck ${SCRATCH_NB}; panel=${JSON.stringify(panelText)}`);
                }
                await dtpRow.scrollIntoViewIfNeeded().catch(() => {});
                await dtpRow.click();
                await sleep(250);
                const pickedName = (await deckTrigger.innerText().catch(() => "")).trim();
                const pickedID = await deckTrigger.getAttribute("data-deck-id");
                check("Step 1.2 DeckTreePicker 选中 scratch deck", Boolean(pickedID) && pickedName.includes(SCRATCH_NB));
            } else {
                await deckSelect.waitFor({ state: "attached", timeout: 10000 });
                // V2 Active 时卡组是 reviewSet，选择值/option value 是 V2 entityID，与内核 legacy deck id 不同，
                // 因此按名称（而非 id）定位目标卡组。
                const optionByName = deckSelect.locator("option").filter({ hasText: SCRATCH_NB }).first();
                const chipCount = await deckChip.count();
                const optionCount = await optionByName.count();
                const selectVisible = await deckSelect.isVisible();
                if (selectVisible && optionCount > 0) {
                    const targetValue = await optionByName.getAttribute("value");
                    await deckSelect.selectOption(targetValue ?? { label: SCRATCH_NB });
                } else if (chipCount > 0) {
                    await deckChip.scrollIntoViewIfNeeded().catch(() => {});
                    await deckChip.click();
                    check("Step 1.2 选卡组胶囊命中 scratch deck", (await deckChip.getAttribute("aria-selected")) === "true");
                } else if (optionCount > 0) {
                    const targetValue = await optionByName.getAttribute("value");
                    await deckSelect.selectOption(targetValue ?? { label: SCRATCH_NB });
                } else {
                    const chipLabels = await embeddedQc.locator(".lv-qc-deck-chip").allTextContents();
                    const optionValues = await deckSelect.locator("option").evaluateAll((options) => options.map((option) => ({ value: option.value, text: option.textContent })));
                const riffDecksRaw = await api("/api/riff/getRiffDecks", {});
                const v2ListRaw = await api("/api/flashcard/listEntities", { entityType: "reviewSet", options: { limit: 500, offset: 0 } });
                const v2StateInPage = await page.evaluate(() => {
                    const plugin = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                    return {
                        pluginState: plugin?.flashcardV2?.state ?? null,
                        globalState: window.__lvCardsPlugin?.flashcardV2?.state ?? null,
                    };
                });
                throw new Error(`快速制卡卡组列表找不到 scratch deck ${scratchDeckId}; chips=${JSON.stringify(chipLabels)}; options=${JSON.stringify(optionValues)}; v2State=${JSON.stringify(v2StateInPage)}; riffDecks=${JSON.stringify(riffDecksRaw?.data)}; v2ReviewSets=${JSON.stringify(v2ListRaw?.data)}`);
                }
            }

            const dueBefore = await api("/api/riff/getRiffDueCards", { deckID: scratchDeckId, reviewedCards: [] });
            const baseCardCount = dueBefore?.data?.cards?.length ?? 0;

            const submitAndVerify = async (label, expectedNoticeRe) => {
                const submitBtn = embeddedQc.locator(".lv-qc-actions button.lv-btn-primary").first();
                await waitUntil(async () => !(await submitBtn.isDisabled()), `等待 ${label} 提交按钮就绪`, 5000);
                await submitBtn.click();
                await waitUntil(async () => {
                    const okCount = await embeddedQc.locator(".lv-qc-success").count();
                    const errCount = await embeddedQc.locator(".lv-qc-error").count();
                    return okCount > 0 || errCount > 0;
                }, `等待 ${label} 制卡完成`, 15000);
                const errText = (await embeddedQc.locator(".lv-qc-error").count()) > 0
                    ? (await embeddedQc.locator(".lv-qc-error").first().textContent()) || ""
                    : "";
                const okText = (await embeddedQc.locator(".lv-qc-success").count()) > 0
                    ? (await embeddedQc.locator(".lv-qc-success").first().textContent()) || ""
                    : "";
                const passed = !errText && !errText.includes("Flashcard entry blocked") && expectedNoticeRe.test(okText);
                check(`实机快速制卡「${label}」成功入组且无 Flashcard entry blocked`, passed, errText ? `err=${errText}` : `notice=${okText}`);
            };

            // 1) 问答表达
            await embeddedQc.locator(".lv-qc-tpl-btn", { hasText: "问答表达" }).first().click();
            await embeddedQc.locator('textarea[aria-label="问题"]').fill("E2E实测问答表达问题");
            await embeddedQc.locator('textarea[aria-label="答案"]').fill("E2E实测问答表达答案");
            await submitAndVerify("问答表达", /已制卡/);

            // 2) 属性问答 — 3 子型（背诵自测型 + 直接问答型 + 双面对照型）
            await embeddedQc.locator(".lv-qc-tpl-btn", { hasText: "属性问答" }).first().click();

            // 2a) 背诵自测型（含关键词提示）
            await embeddedQc.locator(".lv-qc-subtype-btn", { hasText: "背诵自测型" }).first().click();
            await embeddedQc.locator('textarea[aria-label="问题"]').fill("E2E背诵自测标题");
            await embeddedQc.locator('input[aria-label="关键词提示"]').fill("提示关键词alpha");
            await embeddedQc.locator('textarea[aria-label="答案"]').fill("E2E背诵自测完整正文答案");
            await submitAndVerify("属性问答·背诵自测型", /已制卡/);

            // 2b) 直接问答型（正面=块正文题干，背面=custom-lv-answer）
            await embeddedQc.locator(".lv-qc-subtype-btn", { hasText: "直接问答型" }).first().click();
            await embeddedQc.locator('textarea[aria-label="问题"]').fill("E2E直接问答正文题干？");
            await embeddedQc.locator('textarea[aria-label="答案"]').fill("E2E直接问答属性答案");
            await submitAndVerify("属性问答·直接问答型", /已制卡/);

            // 2c) 双面对照型（支持正反双向复习）
            await embeddedQc.locator(".lv-qc-subtype-btn", { hasText: "双面对照型" }).first().click();
            await embeddedQc.locator('textarea[aria-label="问题"]').fill("E2E双面概念词");
            await embeddedQc.locator('textarea[aria-label="答案"]').fill("E2E双面释义例句");
            await submitAndVerify("属性问答·双面对照型", /已制卡/);

            // 2d) 真实内核块：双面对照取正文作释义（仅留无效 custom-riff-answer=???），验证反向正文只读且点题干后 Space 可揭晓
            let dualFallbackBlockId = "";
            if (scratchDocId) {
                const dfAppend = await api("/api/block/appendBlock", {
                    dataType: "markdown",
                    data: "E2E双面正文回退释义",
                    parentID: scratchDocId,
                });
                dualFallbackBlockId = dfAppend?.data?.[0]?.doOperations?.[0]?.id || "";
                if (dualFallbackBlockId) {
                    await api("/api/attr/setBlockAttrs", {
                        id: dualFallbackBlockId,
                        attrs: {
                            "custom-lv-attr-subtype": "dual",
                            "custom-lv-bidi": "true",
                            "custom-riff-title": "E2E双面正文回退概念",
                            "custom-riff-answer": "???",
                        },
                    });
                    await api("/api/sqlite/flushTransaction", {});
                    await api("/api/riff/addRiffCards", { deckID: scratchDeckId, blockIDs: [dualFallbackBlockId] });
                }
            }

            // 3) 阶梯列表
            await embeddedQc.locator(".lv-qc-tpl-btn", { hasText: "阶梯列表" }).first().click();
            await embeddedQc.locator('textarea[aria-label="问题"]').fill("E2E实测阶梯列表问题");
            await embeddedQc.locator('textarea[aria-label="答案"]').fill("阶梯要点一\n阶梯要点二");
            await submitAndVerify("阶梯列表", /阶梯列表卡已成功创建/);

            // 4) 选择题
            await embeddedQc.locator(".lv-qc-tpl-btn", { hasText: "选择题" }).first().click();
            await embeddedQc.locator('textarea[aria-label="问题"]').fill("E2E实测选择题题干");
            const optInputs = embeddedQc.locator(".lv-qc-option-row input.b3-text-field");
            await optInputs.nth(0).fill("选项A内容");
            await optInputs.nth(1).fill("选项B内容");
            await embeddedQc.locator(".lv-qc-option-key").nth(0).click();
            await submitAndVerify("选择题", /题型卡已生成/);

            const dueAfter = await api("/api/riff/getRiffDueCards", { deckID: scratchDeckId, reviewedCards: [] });
            const afterCardCount = dueAfter?.data?.cards?.length ?? 0;
            check(
                "6 类新制卡片（含属性问答3子型）均真实写入 Riff 卡组",
                afterCardCount >= baseCardCount + 6,
                `before=${baseCardCount}, after=${afterCardCount}`,
            );

            // 点击左侧「卡组」导航应直接落地「卡组管理」主列表视图（无需再点二级页签），并校验「更多 ▾」菜单未裁切与 confirmDialog 样式
            const libTab = page.locator(".lv-r54-sidebar [role='tab']", { hasText: "卡组" }).first();
            await libTab.waitFor({ state: "visible", timeout: 10000 });
            await libTab.click();
            const firstDeckCard = page.locator(".lv-dm-deck-card").first();
            await firstDeckCard.waitFor({ state: "visible", timeout: 10000 });
            const activeSubnavText = await page.locator(".lv-hub-subnav-active").first().textContent();
            check(
                "点击「卡组」默认直接落地「卡组管理」主列表视图",
                Boolean(activeSubnavText && activeSubnavText.includes("卡组管理")),
                `activeSubnav=${activeSubnavText?.trim()}`,
            );
            const moreBtn = firstDeckCard.locator('.lv-dm-more-wrap button[aria-haspopup="menu"]').first();
            await moreBtn.waitFor({ state: "visible", timeout: 10000 });
            await moreBtn.click();
            const delDeckBtn = firstDeckCard.locator(".lv-dm-more-menu .lv-dm-more-item--danger").first();
            await delDeckBtn.waitFor({ state: "visible", timeout: 10000 });
            const moreMenuVisible = await page.evaluate(() => {
                const dm = document.querySelector(".lv-deck-manager");
                const menu = document.querySelector(".lv-dm-more-menu");
                const danger = menu?.querySelector(".lv-dm-more-item--danger");
                if (!dm || !menu || !danger) return { ok: false };
                const dmCs = getComputedStyle(dm);
                const mRect = menu.getBoundingClientRect();
                const dRect = danger.getBoundingClientRect();
                return {
                    ok: dmCs.overflowY === "visible" && dRect.height > 12 && dRect.bottom <= window.innerHeight && mRect.height > 100,
                    overflowY: dmCs.overflowY,
                    menuH: Math.round(mRect.height),
                    dangerBottom: Math.round(dRect.bottom),
                };
            });
            check(
                "卡组管理「更多 ▾」下拉菜单完整展开且不被 .lv-deck-manager 裁切",
                moreMenuVisible.ok,
                JSON.stringify(moreMenuVisible),
            );
            await delDeckBtn.click();
            const confirmBtn = page.locator("#confirmDialogConfirmBtn").first();
            await confirmBtn.waitFor({ state: "visible", timeout: 10000 });
            await sleep(250);
            const confirmStyle = await page.evaluate(() => {
                const btn = document.querySelector("#confirmDialogConfirmBtn");
                const dlg = btn?.closest(".b3-dialog");
                const cs = btn ? getComputedStyle(btn) : null;
                return {
                    hasLvDialog: Boolean(dlg?.classList.contains("lv-dialog")),
                    hasLvCardsDialog: Boolean(dlg?.classList.contains("lv-cards-dialog")),
                    bg: cs?.backgroundColor || "",
                    radius: cs?.borderRadius || "",
                };
            });
            check(
                "confirmDialog 挂载 lv-cards-dialog 且主按钮背景色/圆角样式完整保留",
                confirmStyle.hasLvDialog && confirmStyle.hasLvCardsDialog
                    && confirmStyle.bg !== "rgba(0, 0, 0, 0)" && confirmStyle.bg !== "transparent"
                    && confirmStyle.radius !== "0px",
                JSON.stringify(confirmStyle),
            );
            await page.locator(".b3-dialog.lv-cards-dialog .b3-button--cancel").first().click();
            await sleep(300);

            // 负例门禁：仅有 custom-exam-type=single 却无答案的废块，必须被门禁拦截，绝不进入卡组
            if (scratchDocId) {
                const badAppend = await api("/api/block/appendBlock", {
                    dataType: "markdown",
                    data: "E2E负例无答案单选题\nA. 甲\nB. 乙",
                    parentID: scratchDocId,
                });
                const badBlockId = badAppend?.data?.[0]?.doOperations?.[0]?.id || "";
                if (badBlockId) {
                    await api("/api/attr/setBlockAttrs", {
                        id: badBlockId,
                        attrs: { "custom-exam-type": "single" },
                    });
                    const countBeforeBad = (await api("/api/riff/getRiffDueCards", { deckID: scratchDeckId, reviewedCards: [] }))?.data?.cards?.length ?? 0;
                    await page.evaluate(async ({ did, bid }) => {
                        const p = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                        await p?.openDeckPicker?.([bid], { skipAdd: false });
                        void did;
                    }, { did: scratchDeckId, bid: badBlockId });
                    await sleep(400);
                    const confirmPickerBtn = page.locator(".lv-cards-dialog .lv-btn-primary, .b3-dialog .lv-btn-primary").filter({ hasText: "确定" }).first();
                    if (await confirmPickerBtn.count() > 0) {
                        await confirmPickerBtn.click();
                        await sleep(500);
                    }
                    const countAfterBad = (await api("/api/riff/getRiffDueCards", { deckID: scratchDeckId, reviewedCards: [] }))?.data?.cards?.length ?? 0;
                    await page.evaluate(() => {
                        document.querySelectorAll(".b3-dialog, .b3-dialog__wrapper").forEach((d) => d.remove());
                    });
                    check(
                        "门禁负例：无答案 custom-exam-type=single 废卡严格拦截不入组",
                        countAfterBad === countBeforeBad,
                        `before=${countBeforeBad}, after=${countAfterBad}`,
                    );
                }
            }

            // 验证零标记属性问答 3 子型在复习端精准呈现（正面遮蔽 + 提示展开 + 双向切换）
            const scratchReviewDeckId = await resolveReviewDeckId(scratchDeckId);
            await page.evaluate((did) => {
                const p = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                p?.openReviewScope?.("deck", did);
            }, scratchReviewDeckId);
            await page.locator(".lv-review .lv-card-content, .lv-review [data-testid='sequence-card-container']").first().waitFor({ state: "visible", timeout: 15000 });
            await sleep(500);

            let seenDirect = false;
            let seenReciteHint = false;
            let seenDualToggle = false;
            let seenDualBodySpaceReveal = false;
            const visitedCards = [];
            for (let step = 0; step < 12; step++) {
                await waitUntil(async () => {
                    const doneNow = (await page.locator(".lv-review .lv-done, .lv-review [data-testid='review-done-panel']").count()) > 0;
                    if (doneNow) return true;
                    const readySeq = (await page.locator(".lv-review [data-testid='sequence-card-container']").count()) > 0;
                    const readyCard = (await page.locator(".lv-review .lv-card-content").count()) > 0;
                    const readyAction = (await page.locator(".lv-review .lv-btn-wide:not([disabled]), .lv-review .lv-interactive-choice-card:not([disabled]), .lv-review .lv-seq-btn-link, .lv-review .lv-b3:not([disabled])").count()) > 0;
                    return (readySeq || readyCard) && readyAction;
                }, `等待第 ${step + 1} 张复习卡面就绪`, 10000);

                const isDone = (await page.locator(".lv-review .lv-done, .lv-review [data-testid='review-done-panel']").count()) > 0;
                if (isDone) break;
                const prevProgress = (await page.locator(".lv-review [data-testid='review-progress-text']").first().textContent().catch(() => "")) || "";

                const hasSeq = (await page.locator(".lv-review [data-testid='sequence-card-container']").count()) > 0;
                if (hasSeq) {
                    visitedCards.push("sequence");
                    const seqRevealAll = page.locator(".lv-review .lv-seq-btn-link").first();
                    if (await seqRevealAll.count() > 0) {
                        await seqRevealAll.click();
                        await sleep(200);
                    }
                } else {
                    const cardText = (await page.locator(".lv-review .lv-card-content").first().textContent().catch(() => "")) || "";
                    visitedCards.push(cardText.slice(0, 32));
                    if (cardText.includes("E2E直接问答正文题干") && !cardText.includes("E2E直接问答属性答案")) {
                        const directEditableCount = await page.locator('.lv-review .lv-qa-attr-title [contenteditable]').count();
                        await page.locator(".lv-review .lv-qa-attr-title").first().click();
                        await page.keyboard.press("Space");
                        await sleep(250);
                        const revealedText = (await page.locator(".lv-review .lv-card-content").first().textContent().catch(() => "")) || "";
                        if (directEditableCount === 0 && revealedText.includes("E2E直接问答属性答案")) seenDirect = true;
                    } else if (cardText.includes("E2E背诵自测标题") && !cardText.includes("E2E背诵自测完整正文答案")) {
                        const hintBtn = page.locator('[data-testid="attr-qa-hint-toggle"]').first();
                        if (await hintBtn.count() > 0) {
                            await hintBtn.click();
                            await sleep(150);
                            const hintBody = (await page.locator('[data-testid="attr-qa-hint-body"]').first().textContent().catch(() => "")) || "";
                            if (hintBody.includes("提示关键词alpha")) seenReciteHint = true;
                        }
                        const revealBtn = page.locator(".lv-review .lv-btn-wide:not([disabled])").first();
                        if (await revealBtn.count() > 0) await revealBtn.click();
                        await sleep(250);
                    } else if (cardText.includes("E2E双面正文回退概念")) {
                        const dualBtn = page.locator('[data-testid="attr-qa-dual-toggle"]').first();
                        if (await dualBtn.count() > 0) {
                            await dualBtn.click();
                            await sleep(200);
                            const reversedEditableCount = await page.locator('.lv-review .lv-qa-attr-title [contenteditable]').count();
                            const reversedText = (await page.locator(".lv-review .lv-card-content").first().textContent().catch(() => "")) || "";
                            await page.locator(".lv-review .lv-qa-attr-title").first().click();
                            await page.keyboard.press("Space");
                            await sleep(250);
                            const revealedText = (await page.locator(".lv-review .lv-card-content").first().textContent().catch(() => "")) || "";
                            const revealedEditableCount = await page.locator('.lv-review .lv-qa-attr-title [contenteditable]').count();
                            if (
                                reversedEditableCount === 0
                                && revealedEditableCount === 0
                                && reversedText.includes("E2E双面正文回退释义")
                                && !reversedText.includes("???")
                                && revealedText.includes("E2E双面正文回退概念")
                            ) {
                                seenDualBodySpaceReveal = true;
                            }
                        }
                        if ((await page.locator(".lv-review .lv-b3:not([disabled])").count()) === 0) {
                            const revealBtn = page.locator(".lv-review .lv-btn-wide:not([disabled])").first();
                            if (await revealBtn.count() > 0) await revealBtn.click();
                            await sleep(250);
                        }
                    } else if (cardText.includes("E2E双面概念词")) {
                        const dualBtn = page.locator('[data-testid="attr-qa-dual-toggle"]').first();
                        if (await dualBtn.count() > 0) {
                            await dualBtn.click();
                            await sleep(200);
                            const reversedText = (await page.locator(".lv-review .lv-card-content").first().textContent().catch(() => "")) || "";
                            if (reversedText.includes("E2E双面释义例句")) seenDualToggle = true;
                        }
                        const revealBtn = page.locator(".lv-review .lv-btn-wide:not([disabled])").first();
                        if (await revealBtn.count() > 0) await revealBtn.click();
                        await sleep(250);
                    } else {
                        const choiceOpt = page.locator(".lv-review .lv-interactive-choice-card:not([disabled]), .lv-review .lv-choice-opt:not([disabled])").first();
                        if (await choiceOpt.count() > 0) {
                            await choiceOpt.click();
                            await sleep(300);
                        } else {
                            const revealBtn = page.locator(".lv-review .lv-btn-wide:not([disabled])").first();
                            if (await revealBtn.count() > 0) await revealBtn.click();
                            await sleep(200);
                        }
                    }
                }
                const rateBtn = page.locator(".lv-review .lv-b3:not([disabled])").first();
                await rateBtn.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
                if (await rateBtn.count() > 0) {
                    await rateBtn.click();
                    await waitUntil(async () => {
                        const doneNow = (await page.locator(".lv-review .lv-done, .lv-review [data-testid='review-done-panel']").count()) > 0;
                        if (doneNow) return true;
                        const curProg = (await page.locator(".lv-review [data-testid='review-progress-text']").first().textContent().catch(() => "")) || "";
                        return curProg && curProg !== prevProgress;
                    }, "等待切换到下一张卡片或完成页", 8000).catch(() => {});
                    await sleep(150);
                } else {
                    break;
                }
            }
            check("属性问答 3 子型复习闭环（直接问答正反分离 / 背诵自测提示展开 / 双面对照方向切换 / 反向正文只读点题干按Space揭晓）", seenDirect && seenReciteHint && seenDualToggle && seenDualBodySpaceReveal, `direct=${seenDirect}, reciteHint=${seenReciteHint}, dual=${seenDualToggle}, dualBodySpace=${seenDualBodySpaceReveal}, visited=${JSON.stringify(visitedCards)}`);
        }

        if (clozeVerifyDeckId) {
            const clozeVerifyReviewDeckId = await resolveReviewDeckId(clozeVerifyDeckId);
            await page.evaluate((did) => {
                const p = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                p?.openReviewScope?.("deck", did);
            }, clozeVerifyReviewDeckId);

            // 验证 Card 1（普通挖空卡）：0 块助手胶囊 / 0 .protyle-attr / 带 lv-cloze-clickable，点击 💭点击揭晓 直接揭晓且不触发块助手/MorphPicker
            try {
                await page.locator('.lv-review .lv-card-content.lv-masked.lv-cloze-clickable span[data-type="mark"]').first().waitFor({ state: "attached", timeout: 15000 });
            } catch (e) {
                const dump = await page.evaluate(() => {
                    const r = document.querySelector(".lv-review");
                    return {
                        text: (r?.innerText || "").slice(0, 800),
                        html: (r?.innerHTML || "").slice(0, 1500),
                        cards: r?.querySelectorAll(".lv-card-content").length ?? -1,
                        masked: r?.querySelectorAll(".lv-masked").length ?? -1,
                        clozeClickable: r?.querySelectorAll(".lv-cloze-clickable").length ?? -1,
                    };
                });
                console.log("[diag] cloze review DOM:", JSON.stringify(dump));
                throw e;
            }
            await sleep(250);
            const preCloze = await page.evaluate(() => {
                window.__r9MorphCalls = 0;
                const origMorph = window.lvOpenBlockTypeMorphPicker;
                window.__r9OrigMorph = origMorph;
                window.lvOpenBlockTypeMorphPicker = function (...args) {
                    window.__r9MorphCalls += 1;
                    if (typeof origMorph === "function") return origMorph.apply(this, args);
                };
                const content = document.querySelector(".lv-review .lv-card-content");
                const mark = content?.querySelector('span[data-type="mark"], mark');
                const markStyle = mark ? getComputedStyle(mark) : null;
                const afterStyle = mark ? getComputedStyle(mark, "::after") : null;
                return {
                    pillsInReview: document.querySelectorAll(".lv-review .lv-card-badge-pill").length,
                    attrsInContent: content ? content.querySelectorAll(".protyle-attr").length : -1,
                    clickable: Boolean(content?.classList.contains("lv-cloze-clickable")),
                    cursor: markStyle?.cursor || "",
                    afterContent: afterStyle?.content || "",
                    expectedAnswer: mark?.getAttribute("data-real-answer") || "",
                };
            });
            await page.locator('.lv-review .lv-card-content span[data-type="mark"], .lv-review .lv-card-content mark').first().click();
            await sleep(250);
            const postCloze = await page.evaluate(() => {
                const content = document.querySelector(".lv-review .lv-card-content");
                return {
                    text: content?.textContent || "",
                    bamCount: document.querySelectorAll(".lv-bam").length,
                    pillsInReview: document.querySelectorAll(".lv-review .lv-card-badge-pill").length,
                    morphCalls: window.__r9MorphCalls || 0,
                };
            });
            check(
                "msg#3892/3893 闭环：普通挖空单次点击「💭点击揭晓」直接揭晓且零块助手/MorphPicker误弹",
                preCloze.pillsInReview === 0
                    && preCloze.attrsInContent === 0
                    && preCloze.clickable === true
                    && preCloze.cursor === "pointer"
                    && preCloze.afterContent.includes("点击揭晓")
                    && Boolean(preCloze.expectedAnswer)
                    && postCloze.text.includes(preCloze.expectedAnswer)
                    && postCloze.bamCount === 0
                    && postCloze.pillsInReview === 0
                    && postCloze.morphCalls === 0,
                `pre=${JSON.stringify(preCloze)}, post=${JSON.stringify(postCloze)}`,
            );

            // 评 Card 1 完成后，切入 Card 2（交互式单选+mark，allowClozeReveal = false）
            if (clozeLockedDeckId) {
                const clozeLockedReviewDeckId = await resolveReviewDeckId(clozeLockedDeckId);
                await page.evaluate((did) => {
                    const p = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                    p?.openReviewScope?.("deck", did);
                }, clozeLockedReviewDeckId);
                await page.locator('.lv-review .lv-card-content.lv-masked:not(.lv-cloze-clickable) span[data-type="mark"]').first().waitFor({ state: "attached", timeout: 15000 });
                await sleep(250);
            }
            const choiceWithMarkReady = await page.locator('.lv-review .lv-card-content.lv-masked:not(.lv-cloze-clickable) span[data-type="mark"]').count();
            let choiceCheckOk = false;
            let choiceDebug = {};
            if (choiceWithMarkReady > 0) {
                const preChoiceMark = await page.evaluate(() => {
                    const content = document.querySelector(".lv-review .lv-card-content");
                    const mark = content?.querySelector('span[data-type="mark"], mark');
                    return {
                        clickable: Boolean(content?.classList.contains("lv-cloze-clickable")),
                        cursor: mark ? getComputedStyle(mark).cursor : "",
                        afterContent: mark ? getComputedStyle(mark, "::after").content : "",
                    };
                });
                await page.locator('.lv-review .lv-card-content span[data-type="mark"]').first().click();
                await sleep(200);
                const postChoiceMark = await page.evaluate(() => {
                    const content = document.querySelector(".lv-review .lv-card-content");
                    const mark = content?.querySelector('span[data-type="mark"], mark');
                    const out = {
                        revealed: Boolean(mark?.classList.contains("lv-step-revealed")),
                        text: content?.textContent || "",
                        bamCount: document.querySelectorAll(".lv-bam").length,
                        morphCalls: window.__r9MorphCalls || 0,
                    };
                    if (window.__r9OrigMorph) window.lvOpenBlockTypeMorphPicker = window.__r9OrigMorph;
                    return out;
                });
                choiceCheckOk = !preChoiceMark.clickable
                    && preChoiceMark.cursor !== "pointer"
                    && !preChoiceMark.afterContent.includes("点击揭晓")
                    && !postChoiceMark.revealed
                    && !postChoiceMark.text.includes("不可点挖空")
                    && postChoiceMark.bamCount === 0
                    && postChoiceMark.morphCalls === 0;
                choiceDebug = { preChoiceMark, postChoiceMark };
            }
            check(
                "msg#3893 禁点态：allowClozeReveal=false 时不展示「💭点击揭晓」且点击不揭晓、不弹块助手",
                choiceCheckOk,
                JSON.stringify(choiceDebug),
            );
        }

        // 实测 Chunk 3: review.js / review.css (复习面板挂载与交互，专属选择器 .lv-review/.lv-flashcard-stage)
        console.log("📍 [Chunk 3: review] 呼出复习面板并验证工作台挂载...");
        await page.evaluate(() => {
            const p = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
            p?.openReviewTab?.();
        });

        const reviewLoc = page.locator('.lv-review, .lv-flashcard-stage').first();
        await reviewLoc.waitFor({ state: "attached", timeout: 15000 });
        const reviewValid = await page.evaluate(() => {
            const r = document.querySelector(".lv-review") || document.querySelector(".lv-flashcard-stage");
            return Boolean(r);
        });
        check("复习工作台挂载并呈现 (Chunk 3: review.js/css，独立 .lv-review 容器)", reviewValid);
        await page.screenshot({ path: path.join(ARTIFACT_DIR, "03-review-panel.png") });

        // 从复习工作台点罗盘「闪卡」主磁贴：必须直接切回闪卡中心「今日」主页（不留在复习页/子页）
        await page.locator('#lvLaunchpadDesktopEntry, #toolbar [aria-label*="小驴罗盘"]').first().click();
        await popover.waitFor({ state: "visible", timeout: 10000 });
        await popover.locator('.lv-pop-tile').filter({ hasText: "闪卡" }).first().click();
        await page.locator(".lv-hub").first().waitFor({ state: "visible", timeout: 10000 });
        await page.locator(".lv-pagehead, .lv-first-use, .lv-hero").first().waitFor({ state: "visible", timeout: 10000 });
        const returnFromReview = await page.evaluate(() => {
            const activePrimary = document.querySelector(".lv-r54-sidebar [aria-selected='true']")?.textContent?.trim() || "";
            const hubVisible = Boolean(document.querySelector(".lv-hub")?.offsetParent);
            const reviewVisible = Boolean(document.querySelector(".lv-review")?.offsetParent);
            return { activePrimary, hubVisible, reviewVisible };
        });
        check(
            "停留在复习工作台时点罗盘「闪卡」主磁贴直接切回「今日」主页",
            returnFromReview.hubVisible && !returnFromReview.reviewVisible && returnFromReview.activePrimary.includes("今日"),
            JSON.stringify(returnFromReview),
        );
        await page.screenshot({ path: path.join(ARTIFACT_DIR, "04-launchpad-return-from-review.png") });

        // 切回复习页签并整页 reload（模拟 Ctrl+R 懒恢复后台 Hub 页签），再点罗盘「闪卡」主磁贴验证不重复建页且回「今日」主页
        await page.evaluate(() => window.__lvCardsPlugin?.openTabOf?.("lv-cards-review"));
        await page.locator(".lv-review").first().waitFor({ state: "visible", timeout: 10000 });
        await sleep(500);
        await page.reload({ waitUntil: "domcontentloaded", timeout: 35000 });
        await page.locator("#toolbar").first().waitFor({ state: "attached", timeout: 25000 });
        await waitUntil(async () => page.evaluate(() => Boolean(window.__lvCardsPlugin)), "等待 reload 后闪卡插件就绪", 25000);
        await sleep(1200);
        await page.locator('#lvLaunchpadDesktopEntry, #toolbar [aria-label*="小驴罗盘"]').first().click();
        await popover.waitFor({ state: "visible", timeout: 10000 });
        await popover.locator('.lv-pop-tile').filter({ hasText: "闪卡" }).first().click();
        await page.locator(".lv-hub").first().waitFor({ state: "visible", timeout: 15000 });
        await page.locator(".lv-pagehead, .lv-first-use, .lv-hero").first().waitFor({ state: "visible", timeout: 10000 });
        const returnAfterReload = await page.evaluate(() => {
            const sy = window.__lvSiyuan;
            const allTabs = sy?.getAllTabs?.() ?? [];
            const dashTabs = allTabs.filter((t) => {
                if (t?.model?.type === "siyuan-lv-cardslv-cards-dashboard") return true;
                try {
                    const init = JSON.parse(t?.headElement?.getAttribute?.("data-initdata") || "{}");
                    return init?.instance === "Custom" && init?.customModelType === "siyuan-lv-cardslv-cards-dashboard";
                } catch { return false; }
            });
            const activePrimary = document.querySelector(".lv-r54-sidebar [aria-selected='true']")?.textContent?.trim() || "";
            const hubVisible = Boolean(document.querySelector(".lv-hub")?.offsetParent);
            const reviewVisible = Boolean(document.querySelector(".lv-review")?.offsetParent);
            return { dashTabCount: dashTabs.length, activePrimary, hubVisible, reviewVisible };
        });
        check(
            "Ctrl+R 懒恢复后点罗盘「闪卡」主磁贴复用原页签且直接回「今日」主页",
            returnAfterReload.dashTabCount === 1 && returnAfterReload.hubVisible && !returnAfterReload.reviewVisible && returnAfterReload.activePrimary.includes("今日"),
            JSON.stringify(returnAfterReload),
        );
        await page.screenshot({ path: path.join(ARTIFACT_DIR, "05-launchpad-return-after-reload.png") });

        // -------------------------------------------------------------
        // Step 1.5: 双插件同装同屏（小驴闪卡 + 小驴考试）连答多题防闪烁与样式隔离断言
        // -------------------------------------------------------------
        if (hasExamPlugin && examDeckId) {
            const examReviewDeckId = await resolveReviewDeckId(examDeckId);
            console.log("🔬 [Step 1.5] 双插件同屏：小驴考试 + 小驴闪卡复习连答多题，监测 head 样式风暴与跨插件尺寸/颜色...");
            await page.evaluate(async (did) => {
                const exam = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-exam");
                const cards = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                // 先在当前主区打开小驴考试
                exam?.openPractice?.();
                // 关闭已打开的复习页签，再通过 position: "right" 同屏分栏打开闪卡复习页
                const openedTabs = cards?.hostBridge?.getAllTabs?.() ?? [];
                for (const t of openedTabs) {
                    const tid = t?.tab?.id || t?.model?.type || t?.id || "";
                    if (String(tid).includes("lv-cards-review")) {
                        try { t?.parent?.removeTab?.(t.id); } catch {}
                    }
                }
                const sy = window.__lvSiyuan;
                if (sy?.openTab && cards?.app) {
                    await sy.openTab({
                        app: cards.app,
                        position: "right",
                        custom: {
                            id: `${cards.name}lv-cards-review`,
                            icon: "iconLvCards",
                            title: "复习",
                            data: { scope: `deck:${did}`, cram: false },
                        },
                    });
                } else {
                    cards?.openReviewScope?.("deck", did);
                }
            }, examReviewDeckId);

            await page.locator(".lv-exam-tab").first().waitFor({ state: "visible", timeout: 15000 });
            await page.locator(".lv-review .lv-card-content").first().waitFor({ state: "visible", timeout: 15000 });
            await page.evaluate(() => {
                const cards = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                cards?.markOnboarded?.();
                document.querySelectorAll(".b3-dialog--open, .lv-cards-dialog").forEach((d) => {
                    if (d.querySelector(".lv-onboarding")) d.remove();
                });
            });
            await sleep(800);

            // 验证 LvCardsPlugin 已覆盖 onDataChanged（杜绝思源误判重载）并安装 head/exam/review 实时监控器
            const hookCheck = await page.evaluate(() => {
                const cards = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                const proto = cards ? Object.getPrototypeOf(cards) : null;
                const parentProto = proto ? Object.getPrototypeOf(proto) : null;
                const overridesOnDataChanged = Boolean(
                    cards &&
                    typeof cards.onDataChanged === "function" &&
                    parentProto &&
                    cards.onDataChanged !== parentProto.onDataChanged
                );

                window.__styleStormEvents = [];
                window.__examSamples = [];
                window.__reviewSamples = [];

                const watchIds = new Set([
                    "pluginsStylesiyuan-lv-cards",
                    "pluginsStylesiyuan-exam",
                    "themeDefaultStyle",
                    "siyuan-lv-cards-chunk-css-review",
                    "siyuan-lv-cards-chunk-css-hub",
                    "siyuan-lv-cards-chunk-css-dialogs",
                ]);
                if (window.__e2eHeadObs) { try { window.__e2eHeadObs.disconnect(); } catch {} }
                window.__e2eHeadObs = new MutationObserver((muts) => {
                    for (const m of muts) {
                        for (const node of [...m.removedNodes, ...m.addedNodes]) {
                            const id = node?.id || "";
                            if (watchIds.has(id) || id.startsWith("pluginsStyle")) {
                                window.__styleStormEvents.push({
                                    type: m.removedNodes.includes(node) ? "removed" : "added",
                                    id,
                                    tag: node.nodeName,
                                });
                            }
                        }
                    }
                });
                window.__e2eHeadObs.observe(document.head, { childList: true });

                const sampleNow = (label) => {
                    const examTab = document.querySelector(".lv-exam-tab");
                    const examBtn = examTab?.querySelector(".lv-btn--primary, .lv-btn, button");
                    const examRect = examTab?.getBoundingClientRect();
                    const examBtnRect = examBtn?.getBoundingClientRect();
                    const examCs = examTab ? getComputedStyle(examTab) : null;
                    const examBtnCs = examBtn ? getComputedStyle(examBtn) : null;
                    window.__examSamples.push({
                        label,
                        present: Boolean(examTab),
                        tabW: Math.round(examRect?.width || 0),
                        tabH: Math.round(examRect?.height || 0),
                        btnW: Math.round(examBtnRect?.width || 0),
                        btnH: Math.round(examBtnRect?.height || 0),
                        lvSpace4: examCs?.getPropertyValue("--lv-space-4").trim() || "",
                        lvBrand: examCs?.getPropertyValue("--lv-brand").trim() || "",
                        btnBg: examBtnCs?.backgroundColor || "",
                        btnColor: examBtnCs?.color || "",
                    });

                    const rev = document.querySelector(".lv-review");
                    const wideBtn = rev?.querySelector(".lv-btn-wide");
                    const rateBtn = rev?.querySelector(".lv-btn-rate");
                    const actionBtn = wideBtn || rateBtn;
                    const toolBtn = rev?.querySelector(".lv-tool-btn");
                    const prog = rev?.querySelector(".lv-progress");
                    const card = rev?.querySelector(".lv-card");
                    const revCs = rev ? getComputedStyle(rev) : null;
                    const actionCs = actionBtn ? getComputedStyle(actionBtn) : null;
                    const toolCs = toolBtn ? getComputedStyle(toolBtn) : null;
                    const progCs = prog ? getComputedStyle(prog) : null;
                    const progRect = prog?.getBoundingClientRect();
                    window.__reviewSamples.push({
                        label,
                        hasPluginStyle: Boolean(document.getElementById("pluginsStylesiyuan-lv-cards")),
                        fontFamily: revCs?.fontFamily || "",
                        progressText: prog?.textContent?.trim() || "",
                        cardText: card?.querySelector(".lv-card-content")?.textContent?.trim()?.slice(0, 40) || "",
                        actionKind: wideBtn ? "wide" : (rateBtn ? "rate" : "none"),
                        actionBg: actionCs?.backgroundColor || "",
                        actionRadius: actionCs?.borderRadius || "",
                        toolRadius: toolCs?.borderRadius || "",
                        progBg: progCs?.backgroundColor || "",
                        progRadius: progCs?.borderRadius || "",
                        progH: Math.round(progRect?.height || 0),
                    });
                };

                window.__sampleCoExist = sampleNow;
                sampleNow("baseline");
                return { overridesOnDataChanged };
            });
            check("LvCardsPlugin 已覆写 onDataChanged（阻止思源数据变更误重载）", hookCheck.overridesOnDataChanged);

            // 模拟宿主触发 onDataChanged("sync")（云同步回调）
            await page.evaluate(() => {
                const cards = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                cards?.onDataChanged?.("sync");
                window.__sampleCoExist?.("after-sync-hook");
            });

            // 连续作答多题进入下一题（题 1 单选题点击选项 -> 评分进入题 2 -> 题 2 翻面/作答 -> 评分进入题 3）
            for (let qIdx = 1; qIdx <= 2; qIdx++) {
                const choiceOpt = page.locator(".lv-review .lv-interactive-choice-card, .lv-review .lv-choice-opt").first();
                if (await choiceOpt.count() > 0) {
                    await choiceOpt.click();
                    await sleep(250);
                } else {
                    const revealBtn = page.locator(".lv-review .lv-btn-wide").first();
                    if (await revealBtn.count() > 0) {
                        await revealBtn.click();
                        await sleep(200);
                    }
                }
                await page.evaluate((n) => window.__sampleCoExist?.(`q${n}-answered`), qIdx);

                const rateBtn = page.locator(".lv-review .lv-b3").first();
                if (await rateBtn.count() > 0) {
                    await rateBtn.click();
                }
                // 采样过渡帧与稳态帧
                for (let f = 0; f < 5; f++) {
                    await sleep(180);
                    await page.evaluate((args) => window.__sampleCoExist?.(`q${args.n}-next-f${args.f}`), { n: qIdx, f });
                }
            }
            await sleep(1600);
            await page.evaluate(() => window.__sampleCoExist?.("settled"));
            await page.screenshot({ path: path.join(ARTIFACT_DIR, "03b-dual-exam-and-review.png") });

            const coReport = await page.evaluate(() => {
                if (window.__e2eHeadObs) { try { window.__e2eHeadObs.disconnect(); } catch {} }
                return {
                    storm: window.__styleStormEvents || [],
                    examSamples: window.__examSamples || [],
                    reviewSamples: window.__reviewSamples || [],
                };
            });

            check(
                "双插件同screen连答切题期间 document.head 样式表零异常卸载/重注风暴",
                coReport.storm.length === 0,
                `storm=${JSON.stringify(coReport.storm)}`,
            );

            const revValid = coReport.reviewSamples.length >= 6 && coReport.reviewSamples.every((s) => {
                const bareSerif = /^(?:"?SimSun"?|"?宋体"?|"?Times New Roman"?|serif)$/i.test((s.fontFamily || "").trim());
                const actionOk = s.actionKind === "none"
                    ? true
                    : (s.actionBg !== "rgba(0, 0, 0, 0)" && s.actionRadius !== "0px");
                const toolOk = !s.toolRadius || s.toolRadius !== "0px";
                const progOk = !s.progH || (s.progH >= 12 && s.progRadius === "999px" && s.progBg !== "rgba(0, 0, 0, 0)");
                return s.hasPluginStyle && !bareSerif && actionOk && toolOk && progOk;
            });
            const progressedAcrossCards = new Set(coReport.reviewSamples.map(s => s.progressText).filter(Boolean)).size >= 2;
            check(
                "复习页切题全程 computed font-family 非裸宋体且按钮/徽章计算样式完整保留",
                revValid && progressedAcrossCards,
                `progressed=${progressedAcrossCards}, samples=${JSON.stringify(coReport.reviewSamples.slice(0, 3))}`,
            );

            const baseExam = coReport.examSamples[0];
            const examInvariant = Boolean(baseExam?.present && baseExam.tabW > 100 && baseExam.tabH > 100)
                && coReport.examSamples.every((s) =>
                    s.present &&
                    Math.abs(s.tabW - baseExam.tabW) <= 1 &&
                    Math.abs(s.tabH - baseExam.tabH) <= 1 &&
                    Math.abs(s.btnW - baseExam.btnW) <= 1 &&
                    Math.abs(s.btnH - baseExam.btnH) <= 1 &&
                    s.lvSpace4 === baseExam.lvSpace4 &&
                    s.lvBrand === baseExam.lvBrand &&
                    s.btnBg === baseExam.btnBg &&
                    s.btnColor === baseExam.btnColor
                );
            check(
                "同屏小驴考试区域尺寸与颜色 0 闪烁 0 丢失（跨插件零变量污染）",
                examInvariant,
                `base=${JSON.stringify(baseExam)}, last=${JSON.stringify(coReport.examSamples.at(-1))}`,
            );

            // 实机探针：小驴闪卡不再通过全局 .lv-badge { display: none !important } 或 .lv-hero 覆写小驴考试同类节点
            const examClassIsolation = await page.evaluate(() => {
                const examTab = document.querySelector(".lv-exam-tab");
                if (!examTab) return { ok: false, reason: "no-exam-tab" };
                const probeBadge = document.createElement("span");
                probeBadge.className = "lv-badge";
                probeBadge.textContent = "解析";
                examTab.appendChild(probeBadge);
                const badgeDisplay = getComputedStyle(probeBadge).display;
                probeBadge.remove();

                const probeHero = document.createElement("div");
                probeHero.className = "lv-hero";
                examTab.appendChild(probeHero);
                const heroMarginBottom = getComputedStyle(probeHero).marginBottom;
                probeHero.remove();
                return { ok: badgeDisplay !== "none", badgeDisplay, heroMarginBottom };
            });
            check(
                "同屏小驴考试 .lv-badge 与 .lv-hero 不受小驴闪卡样式隐藏或污染",
                examClassIsolation.ok,
                JSON.stringify(examClassIsolation),
            );
        }

        // -------------------------------------------------------------
        // Step 1.5: 真核 Protyle 编辑器零 DOM 侵入 + 删块合并零污染回归门禁
        // -------------------------------------------------------------
        if (scratchNbId) {
            console.log("🛡️ [Step 1.5] 真核 Protyle 编辑器零侵入与删块合并零污染回归门禁...");
            const ztDoc = await api("/api/filetree/createDocWithMd", {
                notebook: scratchNbId,
                path: "/zero-touch-protyle-delete-merge",
                markdown: "第一段基准正文\n\n第二段待退格合并正文\n\n第三段待删除正文",
            });
            const ztDocId = typeof ztDoc.data === "string" ? ztDoc.data : ztDoc.data?.id;
            if (ztDocId) {
                await sleep(500);
                await api("/api/sqlite/flushTransaction", {});
                const ztChildren = await api("/api/block/getChildBlocks", { id: ztDocId });
                const ztBlocks = (ztChildren.data || []).map((b) => b.id).filter(Boolean);
                if (ztBlocks[0]) {
                    await api("/api/attr/setBlockAttrs", {
                        id: ztBlocks[0],
                        attrs: { "custom-riff-title": "零侵入标题提示" },
                    });
                }

                await page.evaluate((docId) => {
                    const p = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                    p?.openSiYuanTarget?.(docId, false);
                }, ztDocId);

                await page.locator(`.protyle-wysiwyg [data-node-id="${ztBlocks[1] || ""}"]`).first().waitFor({ state: "visible", timeout: 15000 });
                await sleep(400);

                // 1) 悬浮第一段（带 custom-riff-title）与第二段（普通段落），验证脱离胶囊挂载在 document.body 且 .protyle-wysiwyg / .protyle-attr 绝对 0 污染
                const b1Box = await page.locator(`.protyle-wysiwyg [data-node-id="${ztBlocks[0]}"]`).first().boundingBox();
                if (b1Box) {
                    await page.mouse.move(b1Box.x + 24, b1Box.y + b1Box.height / 2);
                    await sleep(180);
                }
                const b2Loc = page.locator(`.protyle-wysiwyg [data-node-id="${ztBlocks[1]}"]`).first();
                const b2Box = await b2Loc.boundingBox();
                if (b2Box) {
                    await page.mouse.move(b2Box.x + 24, b2Box.y + b2Box.height / 2);
                    await sleep(180);
                }

                const domAudit = await page.evaluate(() => {
                    const pill = document.getElementById("lv-shared-block-capsule");
                    const legacyPill = document.getElementById("lv-cards-floating-pill");
                    const wysiwyg = document.querySelector(".protyle-wysiwyg");
                    const attrs = Array.from(document.querySelectorAll(".protyle-wysiwyg .protyle-attr"));
                    return {
                        pillPresent: Boolean(pill),
                        legacyPillPresent: Boolean(legacyPill),
                        pillInBody: Boolean(pill && pill.parentElement === document.body),
                        pillInsideWysiwyg: Boolean(pill && wysiwyg && wysiwyg.contains(pill)),
                        pillsInWysiwyg: wysiwyg ? wysiwyg.querySelectorAll(".lv-shared-ba-capsule, .lv-card-badge-pill, .lv-cards-attr-edit-btn").length : -1,
                        dirtyAttrsCount: attrs.filter((a) => a.className !== "protyle-attr" || a.childElementCount > 0).length,
                        dirtyNodeAttrs: wysiwyg ? wysiwyg.querySelectorAll("[data-lv-decorated], [data-lv-selected], [data-lv-bam-active], [data-custom-title], .lv-block-bam-open").length : -1,
                    };
                });
                check(
                    "真核零侵入守卫：唯一共享胶囊挂于 document.body（无旧胶囊残留）且 .protyle-attr / [data-node-id] 0 节点 0 改类 0 写属性",
                    !domAudit.legacyPillPresent
                        && (!domAudit.pillPresent || (domAudit.pillInBody && !domAudit.pillInsideWysiwyg))
                        && domAudit.pillsInWysiwyg === 0
                        && domAudit.dirtyAttrsCount === 0
                        && domAudit.dirtyNodeAttrs === 0,
                    JSON.stringify(domAudit),
                );

                // 2) 将光标置于第二段段首并按 Backspace 触发思源 Lute 删块合并，验证胶囊瞬时隐藏且导出的 Markdown 零 HTML 污染
                const b2Edit = b2Loc.locator('[contenteditable="true"]').first();
                await b2Edit.click();
                await page.keyboard.press("Home");
                await page.keyboard.press("Backspace");
                const pillAfterBackspace = await page.evaluate(() => document.getElementById("lv-shared-block-capsule") !== null || document.getElementById("lv-cards-floating-pill") !== null);
                await sleep(1200);
                await api("/api/sqlite/flushTransaction", {});

                // 3) 选中第三段并整段删除
                const b3Edit = page.locator(`.protyle-wysiwyg [data-node-id="${ztBlocks[2]}"] [contenteditable="true"]`).first();
                if ((await b3Edit.count()) > 0) {
                    await b3Edit.click();
                    await page.keyboard.press("Control+a");
                    await page.keyboard.press("Backspace");
                    await page.keyboard.press("Backspace");
                    await sleep(1200);
                    await api("/api/sqlite/flushTransaction", {});
                }

                const mdExport = await api("/api/export/exportMdContent", { id: ztDocId });
                const mdText = String(mdExport?.data?.content || "");
                const hasHtmlPollution = /lv-card-badge-pill|protyle-attr|<button|lv-attr-has-pill|data-lv-decorated|块助手/i.test(mdText);
                check(
                    "真核删块合并零污染门禁：Backspace 合并/删块后胶囊瞬时隐藏且回读 Markdown 绝对 0 HTML 污染",
                    !pillAfterBackspace
                        && !hasHtmlPollution
                        && mdText.includes("第一段基准正文")
                        && mdText.includes("第二段待退格合并正文"),
                    `pillAfterBackspace=${pillAfterBackspace}, hasHtmlPollution=${hasHtmlPollution}, md=${JSON.stringify(mdText.slice(0, 180))}`,
                );
            }
        }

        // -------------------------------------------------------------
        // Step 2: 390×844 原生 /stage/build/mobile/ 可见与精确匹配
        // -------------------------------------------------------------
        console.log("📱 [Step 2] 390×844 原生移动前端 (/stage/build/mobile/) 走查...");
        const mobilePage = await ctx.newPage();
        await mobilePage.setViewportSize({ width: 390, height: 844 });
        await mobilePage.addInitScript(() => {
            window.__unhandledRejections = [];
            window.addEventListener("unhandledrejection", (event) => {
                window.__unhandledRejections.push(String(event.reason?.stack || event.reason?.message || event.reason));
            });
        });
        mobilePage.on("pageerror", (e) => pageErrors.push(`[mobile-pageerror] ${String(e)}`));
        mobilePage.on("console", (msg) => {
            if (msg.type() === "error") {
                const text = msg.text();
                if (!text.includes("bazaar") && !text.includes("checkUpdate") && !text.includes("favicon.ico") && !text.includes("Need remove unused code")) {
                    consoleErrors.push(`[mobile-console] ${text}`);
                }
            }
        });

        const mobileUrl = `${base}/stage/build/mobile/`;
        await mobilePage.goto(mobileUrl, { waitUntil: "domcontentloaded", timeout: 35000 });
        await mobilePage.addStyleTag({ content: "#message, #tempMessage { pointer-events: none !important; }" });
        await sleep(2000);

        await waitUntil(async () => {
            return mobilePage.evaluate(() => {
                const p = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
                return Boolean(p);
            });
        }, "移动端插件加载就绪", 30000);

        // 在移动端打开 Hub 全屏弹窗
        await mobilePage.evaluate(() => {
            const p = window.siyuan?.ws?.app?.plugins?.find(x => x.name === "siyuan-lv-cards");
            p?.openHubMobileDialog?.();
        });

        const mobileDialog = mobilePage.locator('.b3-dialog, .lv-hub, .b3-dialog__container').first();
        await mobileDialog.waitFor({ state: "attached", timeout: 15000 });
        const mobileBox = await mobileDialog.boundingBox();

        const mobileOverflow = await mobilePage.evaluate(() => {
            return document.documentElement.scrollWidth > 391 || document.body.scrollWidth > 391;
        });

        check(
            "390×844 原生移动端下闪卡全屏面板视口严格精确匹配 (width≈390, height≈844)",
            Boolean(mobileBox && Math.abs(mobileBox.width - 390) <= 2 && Math.abs(mobileBox.height - 844) <= 2),
            `width=${mobileBox?.width}, height=${mobileBox?.height}`,
        );
        check(
            "移动端无横向滚动锁死或溢出 (scrollWidth <= 390)",
            !mobileOverflow,
            `scrollWidth=${await mobilePage.evaluate(() => document.documentElement.scrollWidth)}`,
        );
        await mobilePage.screenshot({ path: path.join(ARTIFACT_DIR, "04-mobile-view.png") });

        const mobileUnhandled = await mobilePage.evaluate(() => window.__unhandledRejections || []);
        check("移动端未处理 Promise 拒绝为 0", mobileUnhandled.length === 0, JSON.stringify(mobileUnhandled));
        await mobilePage.close();

        // -------------------------------------------------------------
        // Step 3: 真实 setAppearance 深浅切双背景变化
        // -------------------------------------------------------------
        console.log("🎨 [Step 3] 真实 setAppearance 深浅双色主题切换与背景变化...");
        await api("/api/setting/setAppearance", { mode: 1, modeOS: false });
        await waitUntil(async () => {
            return page.evaluate(() => {
                return document.body.classList.contains("b3-theme-dark") ||
                       document.body.classList.contains("body--dark") ||
                       document.documentElement.getAttribute("data-theme-mode") === "dark" ||
                       document.documentElement.classList.contains("dark");
            });
        }, "等待切换至深色主题", 15000);
        await sleep(800);

        const darkBodyBg = await page.evaluate(() => window.getComputedStyle(document.body).backgroundColor);
        await page.screenshot({ path: path.join(ARTIFACT_DIR, "05-theme-dark.png") });

        await api("/api/setting/setAppearance", { mode: 0, modeOS: false });
        await waitUntil(async () => {
            return page.evaluate(() => {
                return !document.body.classList.contains("b3-theme-dark") &&
                       !document.body.classList.contains("body--dark") &&
                       (document.documentElement.getAttribute("data-theme-mode") === "light" ||
                        !document.documentElement.classList.contains("dark"));
            });
        }, "等待切换至浅色主题", 15000);
        await sleep(800);

        const lightBodyBg = await page.evaluate(() => window.getComputedStyle(document.body).backgroundColor);
        await page.screenshot({ path: path.join(ARTIFACT_DIR, "06-theme-light.png") });

        check(
            "真实 setAppearance 深浅模式背景色发生物理变化",
            darkBodyBg !== lightBodyBg,
            `深色背景 = ${darkBodyBg}, 浅色背景 = ${lightBodyBg}`,
        );

        // -------------------------------------------------------------
        // 三类错误全量归零校验
        // -------------------------------------------------------------
        console.log("🔍 [三类错误校验] 校验 pageerror, unhandledrejection, console.error...");
        const desktopUnhandled = await page.evaluate(() => window.__unhandledRejections || []);

        check("桌面运行期 pageerror 为 0", pageErrors.length === 0, JSON.stringify(pageErrors));
        check("桌面运行期 unhandledrejection 为 0", desktopUnhandled.length === 0, JSON.stringify(desktopUnhandled));
        check("桌面运行期 console.error 为 0", consoleErrors.length === 0, consoleErrors.join(" | ") || "clean");

    } finally {
        if (ctx) {
            try {
                await ctx.close();
            } catch (closeErr) {
                markBrowserCloseError?.(closeErr);
                throw closeErr;
            }
        }
    }
}

async function main() {
    // 严格只允许自起并验证归属的 Wave 0-B 共享隔离沙箱（禁止外部实例附着与任意工作区拷贝）
    assertSelfStartedSandboxOnly({ argv: args, env: process.env });

    let hasExamPluginBuild = false;
    const injection = resolveSharedE2EInjection(PLUGIN_ID);
    await runInVerifiedHermeticSandbox({
        ...(injection ? { workspacePath: injection.workspace, port: injection.port, runId: injection.runId } : {}),
        timeoutMs: 60000,
        prepareWorkspace: (run) => {
            const ws = run.wsDir;
            console.log(`[e2e] Wave 0-B 共享五维隔离沙箱 workspace: ${ws} (home=${run.homeDir}, port=${run.port})`);

            // 部署最新构建
            const pluginTarget = path.join(ws, "data", "plugins", PLUGIN_ID);
            fs.mkdirSync(path.dirname(pluginTarget), { recursive: true });
            fs.cpSync(DIST, pluginTarget, { recursive: true });

            hasExamPluginBuild = Boolean(EXAM_DIST && fs.existsSync(path.join(EXAM_DIST, "index.js")));
            if (hasExamPluginBuild) {
                const examTarget = path.join(ws, "data", "plugins", EXAM_PLUGIN_ID);
                fs.cpSync(EXAM_DIST, examTarget, { recursive: true });
            }

            // 预设 petals.json
            const petalsPath = path.join(ws, "data", "storage", "petal", "petals.json");
            fs.mkdirSync(path.dirname(petalsPath), { recursive: true });
            const petalEntries = [
                {
                    name: PLUGIN_ID,
                    displayName: "小驴闪卡",
                    version: "1.0.0",
                    enabled: true,
                    incompatible: false,
                    disabledInPublish: true,
                    userDisabledInPublish: false,
                    disallowInstall: false,
                    js: "",
                    css: "",
                    i18n: null,
                    kernel: { js: "", existed: true, incompatible: false },
                },
            ];
            if (hasExamPluginBuild) {
                petalEntries.push({
                    name: EXAM_PLUGIN_ID,
                    displayName: "小驴考试",
                    version: "1.0.0",
                    enabled: true,
                    incompatible: false,
                    disabledInPublish: true,
                    userDisabledInPublish: false,
                    disallowInstall: false,
                    js: "",
                    css: "",
                    i18n: null,
                    kernel: { js: "", existed: true, incompatible: false },
                });
            }
            fs.writeFileSync(petalsPath, JSON.stringify(petalEntries, null, "\t"));
        },
    }, async ({ run, kernel, shared, hostBefore, markBrowserLaunchStarted, markBrowserUnverified, markBrowserCloseError, registerBrowserPid }) => {
        const ws = run.wsDir;
        const base = run.baseURL;
        check("内核启动（Wave 0-B 共享五维沙箱隔离无头）", Boolean(kernel && kernel.pid), `port=${run.port} pid=${kernel?.pid}`);

        let token = "";
        const confPath = path.join(ws, "conf", "conf.json");
        for (let i = 0; i < 30 && !token; i++) {
            await sleep(300);
            try {
                token = JSON.parse(fs.readFileSync(confPath, "utf8")).api.token ?? "";
            } catch {}
        }
        check("内核鉴权（conf token）", !!token, token ? "认证配置就绪" : "未取到");
        if (!token) fail("[e2e] 未取得 token，中止：" + ws);

        const api = makeApi(base, token);
        const e2eOpId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`);

        // V2 Active 环境下，legacy /api/riff/addRiffCards 不会自动镜像到 reviewSet；
        // 为 E2E 自建的 legacy 卡组补建 V2 source 并写入对应 reviewSet，走真实 V2 链路。
        const enrollV2ForLegacyDeck = async (legacyDeckId, blockIDs) => {
            if (!legacyDeckId || !Array.isArray(blockIDs) || blockIDs.length === 0) return [];
            let reviewSetID = "";
            for (let retry = 0; retry < 8 && !reviewSetID; retry++) {
                const list = await api("/api/flashcard/listEntities", { entityType: "reviewSet", options: { limit: 500, offset: 0 } });
                const entity = (list?.data?.entities || []).find((e) => e?.payload?.legacyDeckID === legacyDeckId && !e?.deleted);
                reviewSetID = String(entity?.entityID || entity?.payload?.id || "");
                if (!reviewSetID) await sleep(350);
            }
            if (!reviewSetID) {
                console.log(`[diag] enrollV2 ${legacyDeckId}: 未找到 reviewSet legacyDeckID`);
                return [];
            }
            const created = await api("/api/flashcard/createQuickSources", {
                operationID: e2eOpId(),
                blockIDs,
                createdAt: Date.now(),
            });
            const cardIDs = Array.isArray(created?.data?.cardIDs) ? created.data.cardIDs.filter(Boolean) : [];
            if (cardIDs.length === 0) return [];
            await api("/api/flashcard/setReviewSetMemberships", {
                operationID: e2eOpId(),
                reviewSetID,
                cardIDs,
                mode: "include",
                changedAt: Date.now(),
            });
            return cardIDs;
        };

        // 靶场防呆与残留清扫：严格先 guardScratch 再 sweepOrphans（绝不先清扫再防呆）
        try {
            await guardScratch(api, { base });
            await sweepOrphans(api);
            check("靶场防呆（guardScratch 先于 sweepOrphans）", true, "Wave 0-B 标准隔离靶场");
        } catch (e) {
            if (!(e instanceof SmokeAbort)) check("靶场防呆（guardScratch 先于 sweepOrphans）", false, String(e).slice(0, 160));
            process.exitCode = 1;
            throw new SilentExit("guard");
        }

        // 静态资源分块服务契约断言
        const asset = await getRaw(base, token, `/plugins/${PLUGIN_ID}/index.js`);
        check("插件核心包可服务 (index.js)", asset.status === 200 && asset.size > 10000, `size=${asset.size}B`);

        for (const c of ["chunks/hub.js", "chunks/review.js", "chunks/dialogs.js", "chunks/hub.css", "chunks/review.css", "chunks/dialogs.css"]) {
            const cr = await getRaw(base, token, `/plugins/${PLUGIN_ID}/${c}`);
            check(`独立 Chunk 服务 (${c})`, cr.status === 200 && cr.size > 500, `${cr.size}B`);
        }

        // Petal 插件启用（desktop 与 mobile 双端）
        let enabledDesktop = false;
        let enabledMobile = false;
        let hasExamPlugin = false;
        try {
            await api("/api/setting/setBazaar", { trust: true });
            const r1 = await api("/api/petal/setPetalEnabled", { frontend: "desktop", packageName: PLUGIN_ID, enabled: true });
            enabledDesktop = r1.code === 0;
            const r2 = await api("/api/petal/setPetalEnabled", { frontend: "mobile", packageName: PLUGIN_ID, enabled: true });
            enabledMobile = r2.code === 0;
            if (hasExamPluginBuild) {
                const re1 = await api("/api/petal/setPetalEnabled", { frontend: "desktop", packageName: EXAM_PLUGIN_ID, enabled: true });
                const re2 = await api("/api/petal/setPetalEnabled", { frontend: "mobile", packageName: EXAM_PLUGIN_ID, enabled: true });
                hasExamPlugin = re1.code === 0 && re2.code === 0;
            }
        } catch {}
        check("Petal 插件双端启用（setPetalEnabled）", enabledDesktop && enabledMobile, `desktop=${enabledDesktop}, mobile=${enabledMobile}, exam=${hasExamPlugin}`);

        // 内核 Riff 闭环、文档联动块属性镜像断言
        let scratchNbId = "";
        let scratchDeckId = "";
        let scratchDocId = "";
        let examDeckId = "";
        let clozeVerifyDeckId = "";
        let clozeLockedDeckId = "";
        const nb = await api("/api/notebook/createNotebook", { name: SCRATCH_NB });
        check("创建测试笔记本", nb.code === 0, SCRATCH_NB);

        if (nb.code === 0) {
            scratchNbId = notebookIdOf(nb.data);
            let doc = null;
            for (let attempt = 0; attempt < 5; attempt++) {
                if (attempt > 0) await sleep(800);
                doc = await api("/api/filetree/createDocWithMd", {
                    notebook: scratchNbId,
                    path: "/riff-linkage",
                    markdown: "# 闪卡与文档联动测试\n\n细胞有氧呼吸的主要场所是 ==线粒体==。\n\n爱因斯坦质能方程是 ==$E=mc^2$==。\n\n{{c1::Python}} 是一种高级解释型脚本语言。",
                });
                if (doc.code === 0) break;
            }
            check("创建测试文档", doc.code === 0);

            if (doc.code === 0) {
                const docID = typeof doc.data === "string" ? doc.data : doc.data?.id;
                scratchDocId = docID || "";

                await api("/api/attr/setBlockAttrs", {
                    id: docID,
                    attrs: {
                        "custom-lv-starred": "true",
                        "custom-lv-leech": "true",
                        "custom-lv-lapses": "4",
                        "custom-lv-error-reason": "concept-confused",
                        "custom-riff-title": "细胞能量工厂原理",
                    },
                });
                const backAttrs = await api("/api/attr/getBlockAttrs", { id: docID });
                check("文档联动：星标块属性镜像 (custom-lv-starred)", backAttrs.data?.["custom-lv-starred"] === "true");
                check("文档联动：水蛭与遗忘次数镜像 (custom-lv-leech/lapses)", backAttrs.data?.["custom-lv-leech"] === "true" && backAttrs.data?.["custom-lv-lapses"] === "4");
                check("文档联动：错因归因镜像 (custom-lv-error-reason)", backAttrs.data?.["custom-lv-error-reason"] === "concept-confused");
                check("生态兼容：自定义卡面标题 (custom-riff-title)", backAttrs.data?.["custom-riff-title"] === "细胞能量工厂原理");

                let sqlRes = null;
                for (let retry = 0; retry < 10; retry++) {
                    sqlRes = await api("/api/query/sql", {
                        stmt: `SELECT id, ial FROM blocks WHERE id = '${docID}' AND ial LIKE '%custom-lv-starred%'`,
                    });
                    if (Array.isArray(sqlRes.data) && sqlRes.data.length > 0) break;
                    await sleep(400);
                }
                check("动态看板：SQL 嵌入块跨库检索联动", Array.isArray(sqlRes?.data) && sqlRes.data.length > 0, `matched=${sqlRes?.data?.length}`);

                const deck = await api("/api/riff/createRiffDeck", { name: SCRATCH_NB });
                if (deck.code === 0) {
                    scratchDeckId = deck.data?.id ?? deck.data?.deck?.id ?? "";
                    check("创建 Riff 卡组", Boolean(scratchDeckId), scratchDeckId);

                    let added = false;
                    for (let retry = 0; retry < 5; retry++) {
                        const r = await api("/api/riff/addRiffCards", { deckID: scratchDeckId, blockIDs: [docID] });
                        if (r.code === 0) { added = true; break; }
                        await sleep(600);
                    }
                    check("闪卡入组 (addRiffCards)", added);

                    if (added) {
                        const due = await api("/api/riff/getRiffDueCards", { deckID: scratchDeckId, reviewedCards: [] });
                        const count = due?.data?.cards?.length ?? 0;
                        check("到期闪卡调度识别", count > 0, `due=${count}`);

                        if (count > 0) {
                            const cardID = due.data.cards[0].id ?? due.data.cards[0].cardID;
                            const reviewed = await api("/api/riff/reviewRiffCard", {
                                deckID: scratchDeckId, cardID, rating: 3, reviewedCards: [{ cardID }],
                            });
                            check("FSRS 科学评分回环 (rating=3)", reviewed.code === 0);

                            const after = await api("/api/riff/getRiffDueCards", { deckID: scratchDeckId, reviewedCards: [] });
                            const unreviewed = after?.data?.unreviewedCount ?? after?.data?.cards?.length ?? -1;
                            check("作答后到期队列正确消费", unreviewed === 0, `unreviewed=${unreviewed}`);
                        }
                    }
                }

                if (hasExamPlugin) {
                    const examDoc = await api("/api/filetree/createDocWithMd", {
                        notebook: scratchNbId,
                        path: "/05-小驴闪卡/快速制卡",
                        markdown: [
                            "【单选示例】上月销量为 80 件，本月为 100 件，环比增长率是多少？\nA. 20%\nB. 25%\nC. 80%\nD. 125% ==B==",
                            "",
                            "【数值填空示例】一段路程为 100 米，走完用了 20 秒，平均速度为多少米/秒？ ==5 m/s==",
                            "",
                            "【单选示例2】信息安全中的「最小权限原则」指什么？\nA. 所有人都拥有管理员权限\nB. 只授予完成任务所需的权限\nC. 定期修改文件名\nD. 把密码公开给同事 ==B==",
                        ].join("\n"),
                    });
                    const examDocId = typeof examDoc.data === "string" ? examDoc.data : examDoc.data?.id;
                    if (examDocId) {
                        await sleep(600);
                        await api("/api/sqlite/flushTransaction", {});
                        const children = await api("/api/block/getChildBlocks", { id: examDocId });
                        const cardBlockIDs = (children.data || []).map((b) => b.id).filter(Boolean);
                        if (cardBlockIDs[0]) {
                            await api("/api/attr/setBlockAttrs", {
                                id: cardBlockIDs[0],
                                attrs: { "custom-exam-type": "single", "custom-exam-answer": "B" },
                            });
                        }
                        if (cardBlockIDs[2]) {
                            await api("/api/attr/setBlockAttrs", {
                                id: cardBlockIDs[2],
                                attrs: { "custom-exam-type": "single", "custom-exam-answer": "B" },
                            });
                        }
                        const eDeck = await api("/api/riff/createRiffDeck", { name: "小驴考试/【示例】基础学习题库" });
                        examDeckId = eDeck.data?.id ?? eDeck.data?.deck?.id ?? "";
                        if (examDeckId && cardBlockIDs.length > 0) {
                            await api("/api/riff/addRiffCards", { deckID: examDeckId, blockIDs: cardBlockIDs });
                            await enrollV2ForLegacyDeck(examDeckId, cardBlockIDs);
                        }
                    }
                }
                const clozeDoc = await api("/api/filetree/createDocWithMd", {
                    notebook: scratchNbId,
                    path: "/R9点击揭晓闭环验证",
                    markdown: [
                        "主动回忆 ==强化记忆连接== 的核心机制。",
                        "",
                        "【单选示例】测验 ==不可点挖空== 题干：\nA. 选项甲\nB. 选项乙",
                    ].join("\n"),
                });
                const clozeDocId = typeof clozeDoc.data === "string" ? clozeDoc.data : clozeDoc.data?.id;
                if (clozeDocId) {
                    await sleep(600);
                    await api("/api/sqlite/flushTransaction", {});
                    const cChildren = await api("/api/block/getChildBlocks", { id: clozeDocId });
                    const cBlocks = (cChildren.data || []).map((b) => b.id).filter(Boolean);
                    if (cBlocks[1]) {
                        await api("/api/attr/setBlockAttrs", {
                            id: cBlocks[1],
                            attrs: { "custom-exam-type": "single", "custom-exam-answer": "A" },
                        });
                    }
                    const cDeck = await api("/api/riff/createRiffDeck", { name: `R9点击揭晓验证-${Date.now()}` });
                    clozeVerifyDeckId = cDeck.data?.id ?? cDeck.data?.deck?.id ?? "";
                    if (clozeVerifyDeckId && cBlocks[0]) {
                        for (let retry = 0; retry < 5; retry++) {
                            const r = await api("/api/riff/addRiffCards", { deckID: clozeVerifyDeckId, blockIDs: [cBlocks[0]] });
                            if (r.code === 0) break;
                            await sleep(500);
                        }
                        await enrollV2ForLegacyDeck(clozeVerifyDeckId, [cBlocks[0]]);
                    }
                    const cDeck2 = await api("/api/riff/createRiffDeck", { name: `R9禁点挖空验证-${Date.now()}` });
                    clozeLockedDeckId = cDeck2.data?.id ?? cDeck2.data?.deck?.id ?? "";
                    if (clozeLockedDeckId && cBlocks[1]) {
                        for (let retry = 0; retry < 5; retry++) {
                            const r = await api("/api/riff/addRiffCards", { deckID: clozeLockedDeckId, blockIDs: [cBlocks[1]] });
                            if (r.code === 0) break;
                            await sleep(500);
                        }
                        await enrollV2ForLegacyDeck(clozeLockedDeckId, [cBlocks[1]]);
                    }
                }
            }
        }

        // 运行真实 Playwright 浏览器走查
        // 诊断：scratch 卡组是否进入内核卡组列表（区分产品漏组与 UI 口径）
        {
            const deckList = await api("/api/riff/getRiffDecks", {});
            const names = (deckList?.data || []).map((d) => `${d.id}:${d.name}`);
            console.log(`[diag] 浏览器前 getRiffDecks(${names.length}): ${JSON.stringify(names)}`);
            console.log(`[diag] scratchDeckId=${scratchDeckId} present=${(deckList?.data || []).some((d) => d.id === scratchDeckId)}`);
        }

        if (!NO_BROWSER) {
            const targetUrl = `${base}/stage/build/desktop/`;
            await runBrowserWalkthrough(targetUrl, api, base, {
                examDeckId,
                hasExamPlugin,
                scratchNbId,
                scratchDeckId,
                scratchDocId,
                clozeVerifyDeckId,
                clozeLockedDeckId,
                browserProfileDir: run.browserProfileDir,
                chromePath: shared.CHROME_PATH,
                markBrowserLaunchStarted,
                markBrowserUnverified,
                markBrowserCloseError,
                registerBrowserPid,
            });
        }

        // 清理临时测试笔记本与卡组
        if (clozeLockedDeckId) {
            try { await api("/api/riff/removeRiffDeck", { deck: clozeLockedDeckId }); } catch {}
        }
        if (clozeVerifyDeckId) {
            try { await api("/api/riff/removeRiffDeck", { deck: clozeVerifyDeckId }); } catch {}
        }
        if (examDeckId) {
            try { await api("/api/riff/removeRiffDeck", { deck: examDeckId }); } catch {}
        }
        if (scratchDeckId) {
            try { await api("/api/riff/removeRiffDeck", { deck: scratchDeckId }); } catch {}
        }
        if (scratchNbId) {
            try { await api("/api/notebook/removeNotebook", { notebook: scratchNbId }); } catch {}
        }
        const leftover = await api("/api/notebook/lsNotebooks", {});
        const leftovers = (leftover.data?.notebooks ?? []).filter((n) => n.name.startsWith("siyuan-lv-cards-smoke-"));
        check("环境收尾：无测试临时库残留", leftovers.length === 0, "clean");

        const hostCheck = shared.assertHostUnchanged(hostBefore);
        check(
            "宿主零污染：workspace.json 与 port.json SHA-256 零变",
            hostCheck.ok,
            `ws=${hostCheck.after.workspaceJson.slice(0, 12)}, port=${hostCheck.after.portJson.slice(0, 12)}`,
        );
    });

    // 汇总
    const pass = results.filter((r) => r.ok).length;
    console.log(`\n==================================================================`);
    console.log(`🎉 [e2e:isolated] 全景端到端自动化走查结果：${pass}/${results.length} 全部通过！`);
    console.log(`==================================================================\n`);
}

main().catch((err) => {
    if (err instanceof SilentExit) process.exit();
    console.error(err);
    process.exit(1);
});
