// ESLint flat config：仓库原先未配置 lint（与考试仓相同的补齐方式）。
// 说明：types 由 tsc/svelte-check 把关，这里只补代码卫生；当前接入 MCP POC 改动文件，
// 不一次性扫描历史遗留文件（避免无关的大规模格式/规则改造）。
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";
import prettier from "eslint-config-prettier";

export default tseslint.config(
    {
        ignores: [
            "dist/",
            "node_modules/",
            "build/",
            "tmp/",
            ".tmp/",
            ".tmp-*/",
            "archive/",
            "coverage/",
            "public/lv-kit-*.js",
            "src/libs/lv-*.ts",
            "src/libs/ecosystem-bridge-kit.ts",
            "src/libs/core/",
            "src/libs/ui/",
        ],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        files: ["**/*.ts"],
        rules: {
            "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
            "@typescript-eslint/no-explicit-any": "off",
            "@typescript-eslint/no-empty-object-type": "off",
            "@typescript-eslint/no-require-imports": "off",
            "@typescript-eslint/no-unused-expressions": "off",
            "@typescript-eslint/no-this-alias": "off",
            "no-empty": ["error", { allowEmptyCatch: true }],
            "no-useless-escape": "off",
            "no-control-regex": "off",
        },
    },
    {
        files: ["tests/**/*.ts"],
        rules: {
            "no-console": "off",
        },
    },
    {
        files: ["scripts/**/*.mjs"],
        languageOptions: { globals: { ...globals.node } },
        rules: {
            "no-console": "off",
        },
    },
    prettier,
);
