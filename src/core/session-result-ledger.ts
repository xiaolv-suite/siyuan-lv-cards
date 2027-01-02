/**
 * 会话结果台账（T-P2-01 / T-NC-01）：只读桥 getSessionResult 与 lv-cards:session-ended 的纯内存事实源。
 * 按 sessionID 记录开始/评分/结束时刻与四档计数；容量有界，不写磁盘、不参与排期。
 */

export interface SessionResultSnapshot {
    sessionID: string;
    reviewed: number;
    again: number;
    hard: number;
    good: number;
    easy: number;
    durationMs: number;
}

interface SessionResultEntry extends SessionResultSnapshot {
    startedAt: number;
}

const MAX_SESSIONS = 64;

function cleanSessionID(value: unknown): string {
    return typeof value === "string" ? value.trim().slice(0, 128) : "";
}

export class SessionResultLedger {
    private readonly entries = new Map<string, SessionResultEntry>();

    public recordStart(sessionID: string, ts = Date.now()): void {
        const id = cleanSessionID(sessionID);
        if (!id || this.entries.has(id)) return;
        const at = Number.isFinite(ts) && ts > 0 ? ts : Date.now();
        this.entries.set(id, {
            sessionID: id,
            reviewed: 0,
            again: 0,
            hard: 0,
            good: 0,
            easy: 0,
            durationMs: 0,
            startedAt: at,
        });
        while (this.entries.size > MAX_SESSIONS) {
            const oldest = this.entries.keys().next().value;
            if (!oldest) break;
            this.entries.delete(oldest);
        }
    }

    public recordRating(sessionID: string, rating: number, ts = Date.now()): void {
        const id = cleanSessionID(sessionID);
        if (!id || !Number.isInteger(rating) || rating < 1 || rating > 4) return;
        const at = Number.isFinite(ts) && ts > 0 ? ts : Date.now();
        let entry = this.entries.get(id);
        if (!entry) {
            this.recordStart(id, at);
            entry = this.entries.get(id);
        }
        if (!entry) return;
        entry.reviewed += 1;
        if (rating === 1) entry.again += 1;
        else if (rating === 2) entry.hard += 1;
        else if (rating === 3) entry.good += 1;
        else entry.easy += 1;
        entry.durationMs = Math.max(entry.durationMs, Math.max(0, Math.round(at - entry.startedAt)));
    }

    public recordEnd(sessionID: string, ts = Date.now()): SessionResultSnapshot | null {
        const id = cleanSessionID(sessionID);
        if (!id) return null;
        const at = Number.isFinite(ts) && ts > 0 ? ts : Date.now();
        let entry = this.entries.get(id);
        if (!entry) {
            this.recordStart(id, at);
            entry = this.entries.get(id);
        }
        if (!entry) return null;
        entry.durationMs = Math.max(0, Math.round(at - entry.startedAt));
        return this.snapshot(entry);
    }

    public get(sessionID: string): SessionResultSnapshot | null {
        const entry = this.entries.get(cleanSessionID(sessionID));
        return entry ? this.snapshot(entry) : null;
    }

    public recent(limit = MAX_SESSIONS): SessionResultSnapshot[] {
        const max = Math.max(0, Math.trunc(limit));
        return [...this.entries.values()].slice(-max).map((entry) => this.snapshot(entry));
    }

    public reset(): void {
        this.entries.clear();
    }

    private snapshot(entry: SessionResultEntry): SessionResultSnapshot {
        return {
            sessionID: entry.sessionID,
            reviewed: entry.reviewed,
            again: entry.again,
            hard: entry.hard,
            good: entry.good,
            easy: entry.easy,
            durationMs: entry.durationMs,
        };
    }
}
