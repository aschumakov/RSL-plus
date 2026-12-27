/*
 * Вызовы удалённой процедуры, которых граф ссылок не покажет.
 *
 * Имя в них либо стоит в строке рядом с файлом — `ExecMacroFile("lib.mac",
 * "Rate")`, — либо идёт после точки у объекта. Такой вызов, оставшись без
 * объявления, никуда не ведёт, и о нём надо спрашивать сам текст.
 */

import * as fs from "fs";

import { uriToPath } from "../core/identity/filePath";
import { uriKey } from "../core/identity/uriKey";
import { decodeRslSourceText } from "../core/textDecoding";
import { findMissingMacroTargets } from "../analysis/macroFileTargets";
import { GetMacroFileCallsFromTokens } from "../execMacroDefinition";
import { cachedSignificantTokens, lexRsl, normalizeIdentifier } from "../parsing/lexer";
import type { IRslRelationContext } from "./relations";

export interface ICallPlace {
    uri: string;
    line: number;
}

/** Файлов с именем больше — имя слишком общее, чтобы читать все файлы. */
const FILES_READ = 200;

/**
 * Вызовы `ExecMacroFile("файл", "имя")`, где файл — этот, а имени в нём нет.
 *
 * missing — вызов упадёт, others — имя файлу даёт его Import.
 */
export function macroFileCalls(
    { project, graph }: IRslRelationContext,
    uri: string,
    name: string
): { missing: ICallPlace[]; others: ICallPlace[] } {
    const missing: ICallPlace[] = [];
    const others: ICallPlace[] = [];
    const own = uriKey(uri);

    for (const file of graph.filesNaming(uri)) {
        const source = readSource(file);

        if (!source?.toLowerCase().includes(name)) {
            continue;
        }

        project.index.withTransientOpenModule(file, source, module => {
            const calls = GetMacroFileCallsFromTokens(module.lex.tokens)
                .filter(call => normalizeIdentifier(call.macro.value) === name);

            if (calls.length === 0) {
                return;
            }

            const broken = new Set(
                findMissingMacroTargets(module, project.resolver)
                    .filter(call => uriKey(call.uri) === own)
                    .map(call => call.macro.token)
            );

            for (const { file: written, macro } of calls) {
                const found = project.index.resolveWorkspaceFile(written);

                if (found.kind === "resolved" && uriKey(found.value) === own) {
                    (broken.has(macro.token) ? missing : others)
                        .push({ uri: file, line: macro.token.line });
                }
            }
        });
    }

    return { missing, others };
}

/**
 * Обращения `.имя`, которые не достались ни одному известному классу.
 *
 * Тип объекта по коду виден не всегда, поэтому это места для проверки, а не
 * ошибки. undefined — имя слишком общее.
 */
export function looseMemberCalls(
    { graph }: IRslRelationContext,
    uri: string,
    name: string,
    isVisible: (call: { uri: string }) => boolean
): ICallPlace[] | undefined {
    const files = [uri, ...graph.filesMentioning(uri, name)
        .filter(file => isVisible({ uri: file }))];
    const result: ICallPlace[] = [];

    if (files.length > FILES_READ) {
        return undefined;
    }

    for (const file of files) {
        const source = readSource(file);

        /* Имя могло стоять и не после точки: тогда разбирать нечего. */
        if (!source?.toLowerCase().includes(name)) {
            continue;
        }

        const tokens = cachedSignificantTokens(lexRsl(source).tokens);
        let known: Set<string> | undefined;

        tokens.forEach((token, at) => {
            if (
                token.kind !== "identifier" || tokens[at - 1]?.raw !== "." ||
                normalizeIdentifier(token.value) !== name
            ) {
                return;
            }

            known ??= new Set(graph.linksFrom(file)
                .map(link => link.line + ":" + link.character));

            if (!known.has(token.line + ":" + token.character)) {
                result.push({ uri: file, line: token.line });
            }
        });
    }

    return result;
}

/** undefined — файл исчез, пока шёл ответ. */
function readSource(uri: string): string | undefined {
    try {
        return decodeRslSourceText(fs.readFileSync(uriToPath(uri)));
    } catch (_error) {
        return undefined;
    }
}
