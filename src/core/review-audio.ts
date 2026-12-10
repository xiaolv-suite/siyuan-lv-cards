/**
 * 专注复习音频与语音朗读服务（Web Audio 评分音效合成 + Web Speech TTS，纯逻辑，带防御式降级）
 */

export type Rating = 1 | 2 | 3 | 4;
export type SfxStyle = "chime" | "wood" | "bell";

export interface SfxConfig {
    sfxEnabled: boolean;
    sfxStyle?: SfxStyle;
}

export interface TtsConfig {
    ttsEnabled: boolean;
    ttsRate?: number;
    ttsVoice?: string;
}

/**
 * 评分音效合成参数
 */
export interface SfxTonePlan {
    style: SfxStyle;
    type: OscillatorType;
    frequencies: { freq: number; timeOffset: number }[];
    gainPeak: number;
    decayDuration: number;
}

/**
 * 计算音效频率与波形计划（纯函数，支持无 AudioContext 单测）
 */
export function planSfxTone(rating: Rating, style: SfxStyle = "chime"): SfxTonePlan {
    if (style === "wood") {
        return {
            style: "wood",
            type: "triangle",
            frequencies: [{ freq: 600 + rating * 45, timeOffset: 0 }],
            gainPeak: 0.2,
            decayDuration: 0.1,
        };
    }

    const freqs: Record<number, number[]> = {
        1: [220],
        2: [330, 392],
        3: [440, 554],
        4: [523, 659],
    };

    const notes = (freqs[rating] ?? [440]).map(f => (style === "bell" ? f * 2 : f));
    const step = 0.08;
    const tail = style === "bell" ? 0.45 : 0.1;

    return {
        style,
        type: "sine",
        frequencies: notes.map((freq, i) => ({ freq, timeOffset: i * step })),
        gainPeak: 0.15,
        decayDuration: notes.length * step + tail,
    };
}

/**
 * 播放评分音效（Web Audio API）
 */
export function playReviewSfx(
    rating: Rating,
    config: SfxConfig,
    existingCtx: AudioContext | null = null,
    AudioContextClass: typeof AudioContext | undefined = typeof window !== "undefined" ? (window.AudioContext || (window as any).webkitAudioContext) : undefined,
): AudioContext | null {
    if (!config.sfxEnabled || (!existingCtx && !AudioContextClass)) {
        return existingCtx;
    }

    let ctx = existingCtx;
    if (!ctx && AudioContextClass) {
        try {
            ctx = new AudioContextClass();
        } catch {
            return null;
        }
    }
    if (!ctx) return null;

    try {
        const plan = planSfxTone(rating, config.sfxStyle || "chime");
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);

        const now = ctx.currentTime;
        osc.type = plan.type;

        for (const note of plan.frequencies) {
            osc.frequency.setValueAtTime(note.freq, now + note.timeOffset);
        }

        gain.gain.setValueAtTime(plan.gainPeak, now);
        gain.gain.exponentialRampToValueAtTime(0.005, now + plan.decayDuration);

        osc.start(now);
        osc.stop(now + plan.decayDuration);
    } catch {
        // 音频上下文受浏览器自动播放策略限制时防御式旁路
    }

    return ctx;
}

/**
 * 语言自适应识别（中文使用 zh-CN，其余回退 en-US）
 */
export function detectLanguage(text: string): "zh-CN" | "en-US" {
    return /[\u4e00-\u9fa5]/.test(text) ? "zh-CN" : "en-US";
}

/**
 * 净化待朗读文本：剥离 KaTeX MathML 隐藏层、HTML 标签、LaTeX 公式源码与 Markdown 符号，
 * 防止 TTS 朗读公式源码（如 dollar backslash frac）或重复朗读公式。
 */
export function sanitizeTextForSpeech(raw: string): string {
    let s = String(raw ?? "");
    if (!s.trim()) return "";

    // 1. 先移除 KaTeX / MathJax / 原生 <math> 隐藏语义层，避免与可视化层混读或重复朗读
    s = s.replace(/<span\b[^>]*class\s*=\s*["'][^"']*katex-mathml[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, " ");
    s = s.replace(/<math\b[\s\S]*?<\/math>/gi, " ");
    s = s.replace(/<annotation\b[\s\S]*?<\/annotation>/gi, " ");
    s = s.replace(/<mjx-assistive-mml\b[\s\S]*?<\/mjx-assistive-mml>/gi, " ");

    // 2. 剥离剩余 HTML 标签并解码常用实体
    s = s
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'");

    // 3. 剥离 LaTeX 数学公式源码（块级 $$...$$ / \[...\] / \begin{...}...\end{...} 与行内 $...$ / \(...\)）
    s = s
        .replace(/\\begin\{[a-zA-Z*]+\}[\s\S]*?\\end\{[a-zA-Z*]+\}/g, " ")
        .replace(/\$\$[\s\S]*?\$\$/g, " ")
        .replace(/\\\[[\s\S]*?\\\]/g, " ")
        .replace(/\\\([\s\S]*?\\\)/g, " ")
        .replace(/(?<!\\)\$(?!\s)([^$\n]*?)(?<!\s|\\)\$/g, " ")
        .replace(/\$[^$\n]+\$/g, " ")
        .replace(/\\[a-zA-Z]+\*?(?:\[[^\]]*\])?(?:\{[^{}]*\})*/g, " ");

    // 4. 剥离 Markdown 符号与思源块引语法
    s = s
        .replace(/```[\w-]*\s*([\s\S]*?)```/g, " $1 ")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\(\(\s*[^\s"')]+\s+["']([^"']+)["']\s*\)\)/g, "$1")
        .replace(/\(\(\s*[^\s)]+\s*\)\)/g, " ")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/==([^=]+)==/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/\*([^*\n]+)\*/g, "$1")
        .replace(/~~([^~]+)~~/g, "$1")
        .replace(/^\s{0,3}#{1,6}\s+/gm, "")
        .replace(/^\s{0,3}(?:>+|[-*+]|\d+\.)\s+/gm, "")
        .replace(/[|*_~`>#]/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    return s;
}

/**
 * TTS 语音朗读文本
 */
export function speakReviewText(
    text: string,
    config: Partial<TtsConfig> = {},
    synth: SpeechSynthesis | undefined = typeof window !== "undefined" ? window.speechSynthesis : undefined,
    UtteranceClass: any = typeof SpeechSynthesisUtterance !== "undefined" ? SpeechSynthesisUtterance : undefined,
): SpeechSynthesisUtterance | null {
    const cleanText = sanitizeTextForSpeech(text);
    if (!synth || !cleanText || !UtteranceClass) {
        return null;
    }

    try {
        const u = new UtteranceClass(cleanText);
        u.lang = detectLanguage(cleanText);
        if (config.ttsRate) {
            u.rate = config.ttsRate;
        }
        if (config.ttsVoice && typeof synth.getVoices === "function") {
            const voice = synth.getVoices().find(v => v.name === config.ttsVoice);
            if (voice) {
                u.voice = voice;
            }
        }
        synth.cancel();
        synth.speak(u);
        return u;
    } catch {
        return null;
    }
}

/**
 * 清洗 HTML 并朗读答案文本
 */
export function speakAnswerText(
    expectedText: string,
    cardHtml: string,
    config: TtsConfig,
    synth?: SpeechSynthesis,
    UtteranceClass?: any,
): SpeechSynthesisUtterance | null {
    if (!config.ttsEnabled) {
        return null;
    }
    const raw = expectedText || cardHtml || "";
    const text = sanitizeTextForSpeech(raw);
    if (!text) {
        return null;
    }
    return speakReviewText(text, config, synth, UtteranceClass);
}

/**
 * 安全销毁 AudioContext
 */
export function closeReviewAudio(ctx: AudioContext | null): void {
    if (!ctx) return;
    try {
        if (ctx.state !== "closed" && typeof ctx.close === "function") {
            void ctx.close();
        }
    } catch {
        // 旁路
    }
}

/**
 * 判定听写模式下是否应当自动朗读答案
 */
export function shouldAutoSpeakDictation(
    typingEnabled: boolean,
    dictationEnabled: boolean,
    expectedText: string
): boolean {
    return Boolean(typingEnabled && dictationEnabled && expectedText?.trim());
}
