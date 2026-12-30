#!/usr/bin/env node
"use strict";

/*
 * Хук PreToolUse: не дать обычной правке испортить кодировку макроса.
 *
 * Правило репозитория RS-Bank: BOM UTF-8 — файл в UTF-8, BOM UTF-16 — в
 * UTF-16, без BOM — в CP866. Edit и Write Claude Code читают и пишут UTF-8:
 * кириллица CP866 превращается в знаки замены и уходит на диск уже
 * испорченной, а кириллица, вписанная в файл без BOM, ложится байтами UTF-8,
 * которые платформа прочтёт как CP866. rsl_edit пишет в кодировке файла.
 *
 * Хук смотрит только на .mac и .inc и решает по байтам файла и по вставляемому
 * тексту; любой сбой самого хука пропускает правку — он защита, а не помеха.
 */

const fs = require("fs");
const path = require("path");

const RSL_EDIT = "mcp__plugin_rsl-plus_rsl__rsl_edit";

function readInput() {
    try {
        return JSON.parse(fs.readFileSync(0, "utf8") || "{}");
    } catch (_error) {
        return {};
    }
}

/** Текст, который правка впишет в файл. */
function insertedText(tool, input) {
    if (tool === "Write") {
        return String(input.content ?? "");
    }

    if (tool === "MultiEdit") {
        return (Array.isArray(input.edits) ? input.edits : [])
            .map(edit => String(edit?.new_string ?? ""))
            .join("\n");
    }

    return String(input.new_string ?? "");
}

const nonAscii = text => /[^\x00-\x7F]/u.test(text);

function hasHighBytes(buffer) {
    for (const byte of buffer) {
        if (byte >= 0x80) {
            return true;
        }
    }

    return false;
}

/** Почему правку нельзя пропустить; undefined — можно. */
function verdict(tool, input, cwd) {
    const target = String(input.file_path ?? "");

    if (!/\.(?:mac|inc)$/iu.test(target)) {
        return undefined;
    }

    const file = path.resolve(cwd || process.cwd(), target);
    const name = path.basename(file);
    const inserted = insertedText(tool, input);
    let bytes;

    try {
        bytes = fs.readFileSync(file);
    } catch (_error) {
        return nonAscii(inserted)
            ? `${name} создаётся с кириллицей: Write запишет UTF-8 без BOM, а файл без BOM ` +
              `платформа читает как CP866. Создайте файл через ${RSL_EDIT} ` +
              `(file, new — без old), он запишет CP866.`
            : undefined;
    }

    if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
        return undefined;
    }

    const encoding = (bytes[0] === 0xFF && bytes[1] === 0xFE) ||
        (bytes[0] === 0xFE && bytes[1] === 0xFF)
        ? "UTF-16"
        : hasHighBytes(bytes) ? "CP866" : undefined;

    if (encoding) {
        return `${name} в ${encoding}: ${tool} перепишет его в UTF-8 и испортит кириллицу. ` +
            `Сделайте ту же правку через ${RSL_EDIT} (old и new — тот же текст), ` +
            `он сохранит кодировку и концы строк; без MCP — \`rsl mac replace\` из ` +
            `навыка rsl-code. Читайте файл через rsl_file.`;
    }

    return nonAscii(inserted)
        ? `${name} без BOM, то есть в CP866, а вставляемый текст с кириллицей ` +
          `ляжет байтами UTF-8 и прочитается как мусор. Сделайте правку через ${RSL_EDIT}.`
        : undefined;
}

function main() {
    const event = readInput();
    let reason;

    try {
        reason = verdict(String(event.tool_name ?? ""), event.tool_input || {}, event.cwd);
    } catch (_error) {
        reason = undefined;
    }

    if (reason) {
        process.stdout.write(JSON.stringify({
            hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: reason
            }
        }));
    }
}

if (require.main === module) {
    main();
}

module.exports = { verdict };
