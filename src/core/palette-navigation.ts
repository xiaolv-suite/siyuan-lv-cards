/**
 * ⌘K 命令面板指令集与复习入口回源导航引擎（Palette & Navigation Routing）
 * 集中管理命令面板的动态可用项过滤（根据模块开关与简易/高级模式）、
 * 复习范围键值生成与上下文返回点（doc/hub）解析路由。
 */

import type { PaletteCommand } from "./palette";

export interface PaletteCommandConfig {
    modules: {
        inbox?: boolean;
        exam?: boolean;
    };
    uiMode?: "simple" | "advanced";
    i18n: Record<string, any>;
    /**
     * 旧版顶层命令收进命令面板后的宿主能力表（键为面板命令 id）。
     * 缺省视为可用；宿主可在 openPluginPalette 中按实际方法存在性传入 false 隐藏。
     */
    available?: Record<string, boolean>;
}

/** 旧版 17 个顶层命令 → 命令面板 id 映射（T-P0-06）。 */
export const PALETTE_LEGACY_COMMAND_IDS = {
    blockActionCenter: "block-action-center",
    drill: "drill",
    openExam: "open-exam",
    cramNew: "cram-new",
    challenge: "challenge",
    markerCards: "marker-cards",
    pairing: "pairing",
    dynamicBoard: "dynamic-board",
    ankiExport: "anki-export",
    printSheet: "print-sheet",
    templateEditor: "template-editor",
    externalImport: "external-import",
    presentationPrivacy: "presentation-privacy",
    sampleWorkspace: "sample-workspace",
    openHelp: "open-help",
    diagnostics: "diagnostics",
    repairLegacyExamCards: "repair-legacy-exam-cards",
} as const;

/**
 * 计算当前环境下命令面板应呈现的动作与导航项
 */
export function computePaletteCommands(config: PaletteCommandConfig): PaletteCommand[] {
    const { modules, uiMode, i18n, available } = config;
    const isAdvanced = uiMode !== "simple";
    const allowed = (id: string) => available?.[id] !== false;

    const commands: PaletteCommand[] = [
        { id: "review", group: "actions", label: (i18n as any).dashboard?.openReview ?? i18n.menuReview },
        // T-P0-06：顶栏取消常驻突击按钮后，⌥K 命令面板始终保留一键进入 Cram 突击快刷
        { id: "cram-session", group: "actions", label: i18n.review?.tbCramTitle ?? i18n.review?.startCram ?? "考前突击快刷", keywords: "cram 突击 快刷 冲刺 考前" },
        { id: "wizard", group: "actions", label: i18n.aiWizardTitle },
        { id: "quick", group: "actions", label: i18n.cmdQuickCard },
        { id: "pairing", group: "actions", label: i18n.cmdPairing },
        { id: "drill", group: "actions", label: i18n.drillTitle },
        { id: "dynamic-board", group: "actions", label: (i18n as any).cmdDynamicBoard ?? "动态看板与错题本" },
        { id: "settings", group: "actions", label: i18n.settingsTitle },
        { id: "imports", group: "actions", label: i18n.settings?.importsTitle ?? "导入与迁移", keywords: "Anki Obsidian .apkg .colpkg .lvcards Markdown JSON CSV log import migrate backup 导入 迁移 日志 备份 恢复" },
        { id: "overview", group: "nav", label: i18n.hubTabOverview ?? "总览" },
        { id: "manage", group: "nav", label: i18n.hubTabManage },
        { id: "authoring", group: "nav", label: i18n.hubTabAuthoring },
        { id: "goals", group: "nav", label: i18n.hubTabGoals },
    ];

    if (modules.inbox) {
        commands.push({ id: "inbox", group: "nav", label: i18n.hubTabInbox });
    }

    if (modules.exam && isAdvanced) {
        commands.push({ id: "cram", group: "actions", label: (i18n as any).exam?.cramOn ?? i18n.cmdCramNew ?? "考前冲刺" });
        commands.push({ id: "exam", group: "nav", label: i18n.hubTabExam });
    }

    if (isAdvanced) {
        commands.push({ id: "maintenance", group: "nav", label: i18n.hubTabMaintenance });
    }

    // T-P0-06：原顶层 17 个低频命令收进 ⌥K 命令面板（pairing/drill/dynamic-board 已在上方）。
    // 新用户不再在思源快捷键列表看到它们，但随时可在面板里搜索并执行。
    const legacyCommands: Array<{ id: string; label: string; keywords?: string }> = [
        { id: PALETTE_LEGACY_COMMAND_IDS.blockActionCenter, label: i18n.cmdBlockActionCenter ?? "打开块助手操作中心（当前块）", keywords: "block assistant action 块助手 操作中心" },
        { id: PALETTE_LEGACY_COMMAND_IDS.openExam, label: i18n.cmdOpenExam ?? "打开考试中心", keywords: "exam 考试" },
        { id: PALETTE_LEGACY_COMMAND_IDS.cramNew, label: i18n.cmdCramNew ?? "睡前巩固（只学新卡）", keywords: "new cards cram 新卡 睡前" },
        { id: PALETTE_LEGACY_COMMAND_IDS.challenge, label: i18n.cmdChallenge ?? "限时挑战（3 分钟快答）", keywords: "challenge timed 挑战" },
        { id: PALETTE_LEGACY_COMMAND_IDS.markerCards, label: i18n.cmdMarkerCards ?? "扫描本文档标记符制卡", keywords: "marker scan doc 标记 制卡" },
        { id: PALETTE_LEGACY_COMMAND_IDS.ankiExport, label: i18n.cmdAnkiExport ?? "导出 Anki 卡包", keywords: "anki apkg export 导出" },
        { id: PALETTE_LEGACY_COMMAND_IDS.printSheet, label: i18n.cmdPrintSheet ?? "导出 Markdown 打印复习卷", keywords: "print sheet markdown 打印 复习卷" },
        { id: PALETTE_LEGACY_COMMAND_IDS.templateEditor, label: i18n.cmdTemplateEditor ?? "打开卡模板设计器", keywords: "template schema editor 模板 设计器" },
        { id: PALETTE_LEGACY_COMMAND_IDS.externalImport, label: i18n.cmdExternalImport ?? "导入 RemNote / Readwise 导出文件", keywords: "remnote readwise import 导入" },
        { id: PALETTE_LEGACY_COMMAND_IDS.presentationPrivacy, label: i18n.menuPresentationPrivacy ?? "演示私密模式", keywords: "privacy presentation 私密 演示 投屏" },
        { id: PALETTE_LEGACY_COMMAND_IDS.sampleWorkspace, label: i18n.cmdSampleWorkspace ?? "生成示例工作区", keywords: "sample workspace demo 示例 工作区" },
        { id: PALETTE_LEGACY_COMMAND_IDS.openHelp, label: i18n.cmdOpenHelp ?? "打开使用帮助", keywords: "help docs 帮助" },
        { id: PALETTE_LEGACY_COMMAND_IDS.diagnostics, label: i18n.cmdDiagnostics ?? "复制诊断信息到剪贴板", keywords: "diagnostics debug 诊断" },
        { id: PALETTE_LEGACY_COMMAND_IDS.repairLegacyExamCards, label: i18n.cmdRepairLegacyExamCards ?? "修复旧版考试联动卡", keywords: "repair legacy exam 修复 考试" },
    ];
    for (const item of legacyCommands) {
        if (!allowed(item.id)) continue;
        commands.push({ id: item.id, group: "actions", label: item.label, keywords: item.keywords });
    }

    return commands;
}

/**
 * 组装复习范围键名
 */
export function buildReviewScopeKey(scopeKind: "all" | "deck" | "notebook", scopeId: string): string {
    return scopeKind === "all" ? "all" : `${scopeKind}:${scopeId}`;
}

export type ReturnTarget =
    | { type: "doc"; docId: string }
    | { type: "hub"; tab: string }
    | { type: "unknown"; raw: string };

/**
 * 解析会话入口返回点字符串（形如 doc:<id> 或 hub:<tab>）
 */
export function parseReturnPoint(returnPoint: string): ReturnTarget {
    if (typeof returnPoint !== "string") {
        return { type: "unknown", raw: "" };
    }
    if (returnPoint.startsWith("doc:")) {
        return { type: "doc", docId: returnPoint.slice(4) };
    }
    if (returnPoint.startsWith("hub:")) {
        return { type: "hub", tab: returnPoint.slice(4) };
    }
    return { type: "unknown", raw: returnPoint };
}
