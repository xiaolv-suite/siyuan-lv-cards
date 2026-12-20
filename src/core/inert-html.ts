/**
 * topic#150 LV-A-03：用惰性 `<template>` 解析内核返回的块 DOM（不加载图片、不执行脚本/事件处理器），
 * 替代游离 `div.innerHTML = html` 的解析方式。
 */
export function parseInertHtmlFragment(html: string): DocumentFragment {
    const template = document.createElement("template");
    template.innerHTML = html == null ? "" : String(html);
    return template.content;
}

/** 从 HTML 提取纯文本（惰性解析 + 去除 script/style/template 文本节点）。 */
export function extractPlainTextFromHtml(html: string): string {
    const fragment = parseInertHtmlFragment(html);
    fragment.querySelectorAll("script, style, template").forEach((el) => el.remove());
    return (fragment.textContent ?? "").trim();
}
