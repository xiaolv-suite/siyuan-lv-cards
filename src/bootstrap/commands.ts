/**
 * 插件快捷命令集中注册模块（CommandRegistry）
 * 统筹思源命令面板、快捷键（如 Ctrl+K 命令面板直达）以及动作入口，
 * 与具体的 Plugin 实例生命周期解耦，便于单测与跨端环境复核。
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
}

export const REGISTERED_COMMAND_KEYS = [
    "setCardQuestion",
    "blockActionCenter",
    "openDashboard",
    "openManager",
    "startReview",
    "quickCard",
    "openAIWizard",
    "drill",
    "palette",
    "openExam",
    "cramNew",
    "diagnostics",
    "challenge",
    "markerCards",
    "pairing",
    "openHelp",
    "sampleWorkspace",
    "dynamicBoard",
    "microReviewCurrentDoc",
] as const;

export type RegisteredCommandKey = typeof REGISTERED_COMMAND_KEYS[number];

/**
 * 注册小驴闪卡所有命令面板入口与快捷键
 */
export function registerPluginCommands(host: CommandHost): void {
    // 快捷设题与制卡（Alt+Q 极速直达）
    host.addCommand({
        langKey: "setCardQuestion",
        langText: host.i18n.cmdSetCardQuestion,
        hotkey: "⌥Q",
        callback: () => host.openCurrentBlockQuestionDialog?.(),
    });
    // 块助手操作中心命令：Alt+B 由全生态块助手底座统一接管，这里不再重复绑定快捷键，
    // 避免与 kit 全局 keydown 双触发（关闭态也绝不呼出菜单）。
    if (typeof host.openBlockActionCenter === "function") {
        host.addCommand({
            langKey: "blockActionCenter",
            langText: host.i18n.cmdBlockActionCenter,
            hotkey: "",
            callback: () => {
                if (host.isBlockAssistantEnabled && !host.isBlockAssistantEnabled()) {
                    return;
                }
                host.openBlockActionCenter!();
            },
        });
    }
    host.addCommand({
        langKey: "openDashboard",
        langText: host.i18n.cmdOpenDashboard ?? host.i18n.menuDashboard,
        hotkey: "",
        callback: () => host.openDashboard(),
    });
    host.addCommand({
        langKey: "openManager",
        langText: host.i18n.cmdOpenManager ?? host.i18n.menuManager,
        hotkey: "",
        callback: () => (host.openManager ? host.openManager() : host.openDashboard("manage")),
    });
    host.addCommand({
        langKey: "startReview",
        langText: host.i18n.cmdStartReview ?? host.i18n.menuReview,
        hotkey: "",
        callback: () => host.openReview(),
    });
    host.addCommand({
        langKey: "quickCard",
        langText: host.i18n.cmdQuickCard ?? host.i18n.menuQuickCard,
        hotkey: "",
        callback: () => host.openQuickCard(),
    });
    host.addCommand({
        langKey: "openAIWizard",
        langText: host.i18n.cmdOpenAIWizard ?? host.i18n.menuAICard,
        hotkey: "",
        callback: () => (host.openAIWizard ? host.openAIWizard() : host.openDashboard("authoring")),
    });
    // T10 修卡演练（docs/13 §12）：独立样例入口
    host.addCommand({
        langKey: "drill",
        langText: host.i18n.cmdDrill,
        hotkey: "",
        callback: () => host.openRepairDrill(),
    });
    // T13 命令面板：动作+导航键盘直达（思源标准 ⌥K，规避思源富文本插入超链接冲突）
    host.addCommand({
        langKey: "palette",
        langText: host.i18n.cmdPalette,
        hotkey: "⌥K",
        callback: () => host.openPalette(),
    });
    host.addCommand({
        langKey: "openExam",
        langText: host.i18n.cmdOpenExam,
        hotkey: "",
        callback: () => host.openDashboard("exam"),
    });
    host.addCommand({
        langKey: "cramNew",
        langText: host.i18n.cmdCramNew,
        hotkey: "",
        callback: () => host.openReview({ scope: "new" }),
    });
    host.addCommand({
        langKey: "diagnostics",
        langText: host.i18n.cmdDiagnostics,
        hotkey: "",
        callback: () => host.copyDiagnostics(),
    });
    host.addCommand({
        langKey: "challenge",
        langText: host.i18n.cmdChallenge,
        hotkey: "",
        callback: () => host.openChallenge(),
    });
    host.addCommand({
        langKey: "markerCards",
        langText: host.i18n.cmdMarkerCards,
        hotkey: "",
        callback: () => host.openMarkerCards(),
    });
    host.addCommand({
        langKey: "pairing",
        langText: host.i18n.cmdPairing,
        hotkey: "",
        callback: () => host.openPairing(),
    });
    host.addCommand({
        langKey: "openHelp",
        langText: host.i18n.cmdOpenHelp,
        hotkey: "",
        callback: () => host.openHelpDoc(),
    });
    host.addCommand({
        langKey: "sampleWorkspace",
        langText: host.i18n.cmdSampleWorkspace,
        hotkey: "",
        callback: () => host.createSampleWorkspace(),
    });
    if (typeof host.openDynamicBoard === "function") {
        host.addCommand({
            langKey: "dynamicBoard",
            langText: host.i18n.cmdDynamicBoard,
            hotkey: "",
            callback: () => host.openDynamicBoard!(),
        });
    }

    // WO-13 双向导出 / 模板设计器 / 外部导入：按宿主能力注册（老宿主无这些方法时不出现，
    // 也不写进 REGISTERED_COMMAND_KEYS 这个「核心必备集」，避免把可选能力变成启动硬依赖）。
    if (typeof host.openAnkiExport === "function") {
        host.addCommand({
            langKey: "ankiExport",
            langText: host.i18n.cmdAnkiExport,
            hotkey: "",
            callback: () => host.openAnkiExport!(),
        });
    }
    if (typeof host.openPrintSheet === "function") {
        host.addCommand({
            langKey: "printSheet",
            langText: host.i18n.cmdPrintSheet,
            hotkey: "",
            callback: () => host.openPrintSheet!(),
        });
    }
    if (typeof host.openTemplateEditor === "function") {
        host.addCommand({
            langKey: "templateEditor",
            langText: host.i18n.cmdTemplateEditor,
            hotkey: "",
            callback: () => host.openTemplateEditor!(),
        });
    }
    if (typeof host.openExternalImport === "function") {
        host.addCommand({
            langKey: "externalImport",
            langText: host.i18n.cmdExternalImport,
            hotkey: "",
            callback: () => host.openExternalImport!(),
        });
    }

    if (typeof host.togglePresentationPrivacy === "function") {
        host.addCommand({
            langKey: "presentationPrivacy",
            langText: host.i18n.menuPresentationPrivacy,
            hotkey: "",
            callback: () => host.togglePresentationPrivacy!(),
        });
    }

    if (host.repairLegacyExamCards) host.addCommand({ langKey: "repairLegacyExamCards", langText: host.i18n.cmdRepairLegacyExamCards, hotkey: "", callback: () => host.repairLegacyExamCards!() });

    if (typeof host.openDocMicroReview === "function") {
        host.addCommand({
            langKey: "microReviewCurrentDoc",
            langText: host.i18n.cmdDocMicroReview ?? "文档内微复习：打开当前文档微复习浮窗",
            hotkey: "",
            callback: () => host.openDocMicroReview!(),
        });
    }
}
