<script lang="ts">
    /** 步骤指示器（Kit，339）：向导/引导的进度条——圆点 + 连接线 + 标签 */
    import LvIcon from "./LvIcon.svelte";

    let { steps, current, onclick }: {
        steps: string[];
        /** 当前步骤（0 起） */
        current: number;
        /** 可选：点按步骤回跳（不给则只展示） */
        onclick?: (i: number) => void;
    } = $props();
</script>

<div class="lv-steps">
    {#each steps as label, i (label)}
        <button
            class="lv-step"
            class:lv-step--on={i === current}
            class:lv-step--done={i < current}
            disabled={!onclick}
            aria-current={i === current ? "step" : undefined}
            onclick={() => onclick?.(i)}
        >
            <span class="lv-step-dot">
                {#if i < current}
                    <LvIcon name="check" size={12} />
                {:else}
                    {i + 1}
                {/if}
            </span>
            <span class="lv-step-label">{label}</span>
        </button>
        {#if i < steps.length - 1}
            <span class="lv-step-line" class:lv-step-line--done={i < current}></span>
        {/if}
    {/each}
</div>

<style>
    .lv-steps {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-1, calc(var(--lv-space-unit) * 2));
    }
    .lv-step {
        display: flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 3);
        border: none;
        background: transparent;
        padding: calc(var(--lv-space-unit) * 2) calc(var(--lv-space-unit) * 3);
        cursor: default;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-control-size);
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        border-radius: var(--lv-r-pill);
        transition: color var(--lv-dur-1) var(--lv-ease);

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-step:not(:disabled) { cursor: pointer; }
    .lv-step-dot {
        width: 20px;
        height: 20px;
        border-radius: var(--lv-r-circle);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        text-align: center;
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-semibold);
        font-variant-numeric: tabular-nums;
        background: color-mix(in srgb, var(--lv-color-text) 8%, transparent);
        flex-shrink: 0;
    }
    .lv-step--on .lv-step-dot {
        background: var(--lv-color-brand);
        color: var(--lv-color-on-brand);
    }
    .lv-step--done .lv-step-dot {
        background: var(--lv-primary-soft, transparent);
        color: var(--lv-color-brand);
    }
    .lv-step--on { color: var(--lv-color-text); font-weight: 600; }
    .lv-step-line {
        width: 18px;
        height: 1px;
        background: var(--lv-border, rgba(128, 128, 128, 0.2));
        flex-shrink: 0;
    }
    .lv-step-line--done { background: var(--lv-color-brand); opacity: 0.5; }
    /* 闪卡-22：向导步骤可回跳按钮在窄屏/粗指针下 ≥44×44 命中区 */
    @media (max-width: 680px), (pointer: coarse) {
        .lv-step {
            min-height: 44px;
            min-width: 44px;
        }
    }
</style>
