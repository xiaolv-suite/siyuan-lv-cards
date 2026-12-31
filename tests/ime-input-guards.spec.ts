import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isImeComposing } from '../src/libs/core/lv-ime';
import { resolveModalKeydownAction } from '../src/core/review-shortcuts';

/**
 * IME 合成期守卫契约（R18 全生态专项 / R19 固化为回归保护 / T-W2-16 统一共享 helper）：
 * 输入框挂载的 Enter/Escape/Arrow 键盘流必须在 IME 合成期整体让路给输入法；
 * 各 View/核心键盘服务统一复用 sync-kit 投影的 src/libs/core/lv-ime.ts 共享 isImeComposing，
 * 同时覆盖 isComposing、keyCode 229、which 229 与 key === "Process"。
 */
describe('IME Input Guard Contracts (R18/R19/T-W2-16)', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');
  const guard = /(?:e|event)\.isComposing\s*\|\|\s*(?:e|event)\.keyCode === 229/g;
  const count = (src: string) => (src.match(guard) || []).length;
  const sharedCount = (src: string) => (src.match(/isImeComposing\(/g) || []).length;

  it('共享 isImeComposing 覆盖 isComposing / keyCode 229 / which 229 / Process 且放行正常事件', () => {
    expect(isImeComposing(null)).toBe(false);
    expect(isImeComposing(undefined)).toBe(false);
    expect(isImeComposing({ key: 'Enter', isComposing: false, keyCode: 13, which: 13 })).toBe(false);
    expect(isImeComposing({ key: 'Enter', isComposing: true, keyCode: 13, which: 13 })).toBe(true);
    expect(isImeComposing({ key: 'Enter', isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposing({ key: 'Enter', isComposing: false, which: 229 })).toBe(true);
    expect(isImeComposing({ key: 'Process', isComposing: false, keyCode: 13 })).toBe(true);
  });

  it('Enter 键：合成期（isComposing / keyCode 229 / which 229 / Process）让路输入法，非合成期正常响应', () => {
    const composing = [
      { key: 'Enter', isComposing: true },
      { key: 'Enter', keyCode: 229 },
      { key: 'Enter', which: 229 },
      { key: 'Process', keyCode: 13 },
    ];
    for (const event of composing) {
      expect(resolveModalKeydownAction({ key: 'Enter', ...event } as any, true, false), JSON.stringify(event)).toBeNull();
    }
    expect(resolveModalKeydownAction({ key: 'Enter', isComposing: false, keyCode: 13 } as any, true, false)).toEqual({
      shouldIntercept: true,
      shouldClose: false,
      isBusy: false,
    });
  });

  it('视图统一引用共享 isImeComposing 且不再内联旧守卫', () => {
    const files = [
      'src/ui/deck-manager.svelte',
      'src/ui/deck-picker.svelte',
      'src/ui/kit/DeckTreeList.svelte',
      'src/ui/goals-page.svelte',
      'src/ui/manager.svelte',
      'src/ui/relations-panel.svelte',
      'src/ui/review/ReviewAnswerSection.svelte',
      'src/ui/review/ReviewInteractiveQuiz.svelte',
      'src/ui/ai-wizard.svelte',
      'src/ui/cloze-mark-dialog.svelte',
      'src/ui/review.svelte',
      'src/ui/kit/LvPalette.svelte',
      'src/core/review-shortcuts.ts',
      'src/core/quiz-interactive.ts',
      'src/libs/focus-trap.ts',
      'src/ui/kit/lvPrompt.ts',
    ];
    for (const file of files) {
      const src = read(file);
      expect(sharedCount(src), `${file} must use shared isImeComposing`).toBeGreaterThan(0);
      expect(count(src), `${file} must not inline old IME guard`).toBe(0);
      expect(src, `${file} imports shared helper`).toMatch(/from ["'][^"']*lv-ime["']/);
    }
  });
});
