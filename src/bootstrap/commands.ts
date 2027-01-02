/**
 * 插件快捷命令集中注册模块（CommandRegistry）
 * T-P0-06：顶层命令收敛为 8 个高频入口（命令面板 / 快捷键列表 −68%）；
 * 其余 17 个功能收进 ⌥K 命令面板，并在检测到旧用户自配过快捷键时动态注册兼容命令，
 * 保证老用户的自定义键位继续生效，而新用户不再被低频命令淹没。
 */

export interface CommandHost {
    addCommand(options: {
        langKey: string;
        langText: string;
        hotkey: string;
        callback: () => void | Promise<void>;
    }): void;
    i18n: Record<string, any>;
    openDashboard: (tab?: string) => void;
    openReview: (options?: { scope?: string }) => void;
    openManager?: () => void;
    openQuickCard: () => void;
    openAIWizard?: () => void;
    openRepairDrill: () => void;
    openPalette: () => void;
    openDocMicroReview?: () => void | Promise<void>;
    copyDiagnostics: () => Promise<void>;
    openChallenge: () => Promise<void>;
    openMarkerCards: () => void;
    openPairing: () => Promise<void>;
    openHelpDoc: () => void;
    createSampleWorkspace: () => Promise<void>;
    openDynamicBoard?: () => void;
    togglePresentationPrivacy?: () => void;
    openCurrentBlockQuestionDialog?: () => void;
    /** 键盘直达：光标所在块展开块助手操作中心（无鼠标依赖） */
    openBlockActionCenter?: () => void;
    /** 块助手总开关状态校验（关闭态 Alt+B 绝不呼出菜单） */
    isBlockAssistantEnabled?: () => boolean;
    /** WO-13：Anki .apkg 导出（含媒体/标签，只读导出，不改原文） */
    openAnkiExport?: () => void | Promise<void>;
    /** WO-13：Markdown 打印复习卷导出 */
    openPrintSheet?: () => void | Promise<void>;
    /** WO-13：可视化 CardSchema / Template 设计器 */
    openTemplateEditor?: () => void | Promise<void>;
    /** WO-13：RemNote / Readwise 导入（逐条报错，不吞） */
    openExternalImport?: () => void | Promise<void>;
    /** 旧版考试联动卡修复：预览→备份→确认应用 */
    repairLegacyExamCards?: () => void | Promise<void>;
    /**
     * 动态兼容旧自配键：返回传入 langKey 中在思源快捷键设置里存在自定义绑定的键。
     * 宿主从 window.siyuan.config.keymap.plugin[pluginName] 读取；单测可不传。
     */
    listLegacyHotkeyBindings?: (langKeys: readonly string[]) => readonly string[];
}

/** 顶层保留的 8 个高频命令（顺序即思源设置中的展示顺序）。 */
export const TOP_LEVEL_COMMAND_KEYS = [
    "setCardQuestion",
    "palette",
    "startReview",
    "quickCard",
    "microReviewCurrentDoc",
    "openDashboard",
    "openManager",
    "openAIWizard",
] as const;

/** 收进 ⌥K 命令面板的 17 个低频命令（旧 langKey 保留用于动态兼容旧自配键）。 */
export const PALETTE_COMMAND_KEYS = [
    "blockActionCenter",
    "drill",
    "openExam",
    "cramNew",
    "challenge",
    "markerCards",
    "pairing",
    "dynamicBoard",
    "ankiExport",
    "printSheet",
    "templateEditor",
    "externalImport",
    "presentationPrivacy",
    "sampleWorkspace",
    "openHelp",
    "diagnostics",
    "repairLegacyExamCards",
] as const;

/** 向后兼容导出：现在只包含顶层 8 个命令键。 */
export const REGISTERED_COMMAND_KEYS = TOP_LEVEL_COMMAND_KEYS;

export type RegisteredCommandKey = typeof TOP_LEVEL_COMMAND_KEYS[number];
export type PaletteCommandKey = typeof PALETTE_COMMAND_KEYS[number];

/**
 * 从思源配置中读取插件旧命令键里存在用户自定义绑定（custom 或 bindings 热键）的键。
 * 纯函数便于单测；handle 可为 window.siyuan.config.keymap.plugin[pluginName]。
 */
export function collectLegacyBoundCommandKeys(
    pluginKeymap: Record<string, any> | null | undefined,
    langKeys: readonly string[] = PALETTE_COMMAND_KEYS,
): string[] {
    if (!pluginKeymap || typeof pluginKeymap !== "object") return [];
    const out: string[] = [];
    for (const key of langKeys) {
        const entry = pluginKeymap[key];
        if (!entry || typeof entry !== "object") continue;
        const custom = typeof entry.custom === "string" ? entry.custom.trim() : "";
        const bindings = Array.isArray(entry.bindings) ? entry.bindings : [];
        if (custom || bindings.length > 0) out.push(key);
    }
    return out;
}

interface CommandSpec {
    langKey: string;
    langText: string;
    callback: () => void | Promise<void>;
}

/**
 * 注册小驴闪卡命令：顶层 8 个 + 仅为旧自配键用户动态补回被收起的 17 个命令。
 */
export function registerPluginCommands(host: CommandHost): void {
    const topLevel: CommandSpec[] = [
        {
            langKey: "setCardQuestion",
            langText: host.i18n.cmdSetCardQuestion,
            callback: () => host.openCurrentBlockQuestionDialog?.(),
        },
        {
            // T13 命令面板：动作+导航键盘直达（思源标准 ⌥K，规避思源富文本插入超链接冲突）
            langKey: "palette",
            langText: host.i18n.cmdPalette,
            callback: () => host.openPalette(),
        },
        {
            langKey: "startReview",
            langText: host.i18n.cmdStartReview ?? host.i18n.menuReview,
            callback: () => host.openReview(),
        },
        {
            langKey: "quickCard",
            langText: host.i18n.cmdQuickCard ?? host.i18n.menuQuickCard,
            callback: () => host.openQuickCard(),
        },
        {
            langKey: "microReviewCurrentDoc",
            langText: host.i18n.cmdDocMicroReview ?? "文档内微复习：打开当前文档微复习浮窗",
            callback: () => host.openDocMicroReview!(),
        },
        {
            langKey: "openDashboard",
            langText: host.i18n.cmdOpenDashboard ?? host.i18n.menuDashboard,
            callback: () => host.openDashboard(),
        },
        {
            langKey: "openManager",
            langText: host.i18n.cmdOpenManager ?? host.i18n.menuManager,
            callback: () => (host.openManager ? host.openManager() : host.openDashboard("manage")),
        },
        {
            langKey: "openAIWizard",
            langText: host.i18n.cmdOpenAIWizard ?? host.i18n.menuAICard,
            callback: () => (host.openAIWizard ? host.openAIWizard() : host.openDashboard("authoring")),
        },
    ];

    // microReviewCurrentDoc 依赖宿主提供文档微复习能力；老宿主缺失时保持旧行为（不注册）。
    for (const spec of topLevel) {
        if (spec.langKey === "microReviewCurrentDoc" && typeof host.openDocMicroReview !== "function") continue;
        host.addCommand({ langKey: spec.langKey, langText: spec.langText, hotkey: commandHotkey(spec.langKey), callback: spec.callback });
    }

    // 17 个低频命令统一走 ⌥K 命令面板；仅当旧用户曾在思源里给它们自配过快捷键时，
    // 才动态注册同名命令（hotkey 传空串，思源 addCommand 会沿用 keymap 中已有 custom 绑定）。
    const legacySpecs = paletteCommandSpecs(host);
    const legacyAvailable = legacySpecs.filter((spec) => spec.available);
    const candidateKeys = legacyAvailable.map((spec) => spec.langKey);
    const boundKeys = host.listLegacyHotkeyBindings
        ? host.listLegacyHotkeyBindings(candidateKeys)
        : [];
    const boundSet = new Set(Array.isArray(boundKeys) ? boundKeys : []);
    for (const spec of legacyAvailable) {
        if (!boundSet.has(spec.langKey)) continue;
        host.addCommand({ langKey: spec.langKey, langText: spec.langText, hotkey: "", callback: spec.callback });
    }
}

function commandHotkey(langKey: string): string {
    if (langKey === "setCardQuestion") return "⌥Q";
    if (langKey === "palette") return "⌥K";
    return "";
}

/**
 * 17 个已收进 ⌥K 面板的命令定义（同时供旧自配键动态兼容与命令面板 runner 对齐）。
 */
export function paletteCommandSpecs(host: CommandHost): Array<CommandSpec & { langKey: PaletteCommandKey; available: boolean }> {
    const i18n = host.i18n ?? {};
    const hasBlockActionCenter = typeof host.openBlockActionCenter === "function";
    return [
        {
            langKey: "blockActionCenter",
            langText: i18n.cmdBlockActionCenter,
            available: hasBlockActionCenter,
            callback: () => {
                if (host.isBlockAssistantEnabled && !host.isBlockAssistantEnabled()) return;
                host.openBlockActionCenter!();
            },
        },
        {
            langKey: "drill",
            langText: i18n.cmdDrill,
            available: typeof host.openRepairDrill === "function",
            callback: () => host.openRepairDrill(),
        },
        {
            langKey: "openExam",
            langText: i18n.cmdOpenExam,
            available: typeof host.openDashboard === "function",
            callback: () => host.openDashboard("exam"),
        },
        {
            langKey: "cramNew",
            langText: i18n.cmdCramNew,
            available: typeof host.openReview === "function",
            callback: () => host.openReview({ scope: "new" }),
        },
        {
            langKey: "challenge",
            langText: i18n.cmdChallenge,
            available: typeof host.openChallenge === "function",
            callback: () => host.openChallenge(),
        },
        {
            langKey: "markerCards",
            langText: i18n.cmdMarkerCards,
            available: typeof host.openMarkerCards === "function",
            callback: () => host.openMarkerCards(),
        },
        {
            langKey: "pairing",
            langText: i18n.cmdPairing,
            available: typeof host.openPairing === "function",
            callback: () => host.openPairing(),
        },
        {
            langKey: "dynamicBoard",
            langText: i18n.cmdDynamicBoard,
            available: typeof host.openDynamicBoard === "function",
            callback: () => host.openDynamicBoard!(),
        },
        {
            langKey: "ankiExport",
            langText: i18n.cmdAnkiExport,
            available: typeof host.openAnkiExport === "function",
            callback: () => host.openAnkiExport!(),
        },
        {
            langKey: "printSheet",
            langText: i18n.cmdPrintSheet,
            available: typeof host.openPrintSheet === "function",
            callback: () => host.openPrintSheet!(),
        },
        {
            langKey: "templateEditor",
            langText: i18n.cmdTemplateEditor,
            available: typeof host.openTemplateEditor === "function",
            callback: () => host.openTemplateEditor!(),
        },
        {
            langKey: "externalImport",
            langText: i18n.cmdExternalImport,
            available: typeof host.openExternalImport === "function",
            callback: () => host.openExternalImport!(),
        },
        {
            langKey: "presentationPrivacy",
            langText: i18n.menuPresentationPrivacy,
            available: typeof host.togglePresentationPrivacy === "function",
            callback: () => host.togglePresentationPrivacy!(),
        },
        {
            langKey: "sampleWorkspace",
            langText: i18n.cmdSampleWorkspace,
            available: typeof host.createSampleWorkspace === "function",
            callback: () => host.createSampleWorkspace(),
        },
        {
            langKey: "openHelp",
            langText: i18n.cmdOpenHelp,
            available: typeof host.openHelpDoc === "function",
            callback: () => host.openHelpDoc(),
        },
        {
            langKey: "diagnostics",
            langText: i18n.cmdDiagnostics,
            available: typeof host.copyDiagnostics === "function",
            callback: () => host.copyDiagnostics(),
        },
        {
            langKey: "repairLegacyExamCards",
            langText: i18n.cmdRepairLegacyExamCards,
            available: typeof host.repairLegacyExamCards === "function",
            callback: () => host.repairLegacyExamCards!(),
        },
    ];
}
