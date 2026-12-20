// const fs = require('fs');
// const path = require('path');
// const readline = require('readline');
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

// Utility to read JSON file
function readJsonFile(filePath) {
    return new Promise((resolve, reject) => {
        fs.readFile(filePath, 'utf8', (err, data) => {
            if (err) return reject(err);
            try {
                const jsonData = JSON.parse(data);
                resolve(jsonData);
            } catch (e) {
                reject(e);
            }
        });
    });
}

// Utility to write JSON file
function writeJsonFile(filePath, jsonData) {
    return new Promise((resolve, reject) => {
        fs.writeFile(filePath, JSON.stringify(jsonData, null, 2), 'utf8', (err) => {
            if (err) return reject(err);
            resolve();
        });
    });
}

// Utility to prompt the user for input
function promptUser(query) {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
    return new Promise((resolve) => rl.question(query, (answer) => {
        rl.close();
        resolve(answer);
    }));
}

// 家族日期式 CalVer：YYYY.M.N（三段）或 YYYY.M.N.P（四段单仓补丁）；月份 1-12 且无前导零。
const CALVER_RE = /^(\d{4})\.([1-9]|1[0-2])\.(\d+)(?:\.(\d+))?$/;

export function isValidVersion(version) {
    return typeof version === 'string' && CALVER_RE.test(version.trim());
}

// Function to parse the version string (supports 3-part and 4-part CalVer)
export function parseVersion(version) {
    const raw = String(version ?? '').trim();
    const match = raw.match(CALVER_RE);
    if (!match) {
        throw new Error(`Invalid CalVer version "${raw}" (expected YYYY.M.N or YYYY.M.N.P, month 1-12)`);
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const patch = Number(match[3]);
    const revision = match[4] !== undefined ? Number(match[4]) : undefined;
    if (![year, month, patch, revision].every((n) => n === undefined || Number.isSafeInteger(n) && n >= 0)) {
        throw new Error(`Invalid numeric CalVer version "${raw}"`);
    }
    return { year, month, patch, revision };
}

export function formatVersion({ year, month, patch, revision }) {
    return revision !== undefined ? `${year}.${month}.${patch}.${revision}` : `${year}.${month}.${patch}`;
}

// Function to auto-increment version parts under the family CalVer rules
export function incrementVersion(version, type) {
    const v = parseVersion(version);

    switch (type) {
        case 'major':
            // 年份递增：回到 1 月、序号归零（如 2026.12.31 → 2027.1.0）
            return `${v.year + 1}.1.0`;
        case 'minor':
            // 月份递增：12 月滚动到下一年 1 月，绝不产生 2026.13.0 这类非法月份
            return v.month >= 12 ? `${v.year + 1}.1.0` : `${v.year}.${v.month + 1}.0`;
        case 'patch':
            // 四段补丁递增第 4 段（2026.12.29.1 → 2026.12.29.2）；三段递增第 3 段（2026.12.29 → 2026.12.30）
            return v.revision !== undefined
                ? formatVersion({ ...v, revision: v.revision + 1 })
                : formatVersion({ ...v, patch: v.patch + 1 });
        default:
            return formatVersion(v);
    }
}

// Main script (only when executed directly; importing this file for tests must not prompt)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    (async function () {
        try {
            const pluginJsonPath = path.join(process.cwd(), 'plugin.json');
            const packageJsonPath = path.join(process.cwd(), 'package.json');

            // Read both JSON files
            const pluginData = await readJsonFile(pluginJsonPath);
            const packageData = await readJsonFile(packageJsonPath);

            // Get the current version from both files (assuming both have the same version)
            const currentVersion = pluginData.version || packageData.version;
            console.log(`\n🌟  Current version: \x1b[36m${currentVersion}\x1b[0m\n`);

            // Calculate potential new versions for auto-update
            const newPatchVersion = incrementVersion(currentVersion, 'patch');
            const newMinorVersion = incrementVersion(currentVersion, 'minor');
            const newMajorVersion = incrementVersion(currentVersion, 'major');

            // Prompt the user with formatted options
            console.log('🔄  How would you like to update the version?\n');
            console.log(`   1️⃣  Auto update \x1b[33mpatch\x1b[0m version   (new version: \x1b[32m${newPatchVersion}\x1b[0m)`);
            console.log(`   2️⃣  Auto update \x1b[33mminor\x1b[0m version   (new version: \x1b[32m${newMinorVersion}\x1b[0m)`);
            console.log(`   3️⃣  Auto update \x1b[33mmajor\x1b[0m version   (new version: \x1b[32m${newMajorVersion}\x1b[0m)`);
            console.log(`   4️⃣  Input version \x1b[33mmanually\x1b[0m`);
            // Press 0 to skip version update
            console.log('   0️⃣  Quit without updating\n');

            const updateChoice = await promptUser('👉  Please choose (1/2/3/4): ');

            let newVersion;

            switch (updateChoice.trim()) {
                case '1':
                    newVersion = newPatchVersion;
                    break;
                case '2':
                    newVersion = newMinorVersion;
                    break;
                case '3':
                    newVersion = newMajorVersion;
                    break;
                case '4': {
                    const manual = (await promptUser('✍️  Please enter the new version (CalVer YYYY.M.N or YYYY.M.N.P): ')).trim();
                    if (!isValidVersion(manual)) {
                        console.log(`\n❌  Invalid CalVer version: ${manual} (expected YYYY.M.N or YYYY.M.N.P, month 1-12). No version update.`);
                        return;
                    }
                    newVersion = manual;
                    break;
                }
                case '0':
                    console.log('\n🛑  Skipping version update.');
                    return;
                default:
                    console.log('\n❌  Invalid option, no version update.');
                    return;
            }

            // Update the version in both plugin.json and package.json
            pluginData.version = newVersion;
            packageData.version = newVersion;

            // Write the updated JSON back to files
            await writeJsonFile(pluginJsonPath, pluginData);
            await writeJsonFile(packageJsonPath, packageData);

            console.log(`\n✅  Version successfully updated to: \x1b[32m${newVersion}\x1b[0m\n`);

        } catch (error) {
            console.error('❌  Error:', error);
        }
    })();
}
