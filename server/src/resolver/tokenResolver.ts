import { type IRslHotStamp, sameRslHotStamp } from "../analysis/semanticState";
import {
    type IRslToken,
    isAfterDot,
    normalizeReferenceIdentifier,
    tokenAtOffset
} from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule, IIndexedSymbol } from "../workspaceIndex";
import type { IResolvedSymbol } from "./resolvedSymbol";
import { RslResolverPart } from "./resolverPart";
import { findTokenIndex } from "./tokenLookup";

interface IResolutionCache {
    /* Горячий набор состояний вместо строкового ключа: см. resolveAt. */
    stamp: IRslHotStamp;
    byTokenStart: Map<number, IResolvedSymbol | null>;
}

/**
 * Что означает имя в этом месте файла: вход для перехода и подсветки.
 */
export class RslTokenResolver extends RslResolverPart {
    private readonly importRanges = new WeakMap<
        object, readonly { start: number; end: number }[]
    >();
    private resolutionByModule = new WeakMap<IIndexedModule, IResolutionCache>();

    /**
     * Слово внутри Import — имя модуля, а не символ.
     *
     * Имена областей разные: `Import late;` не вызывает макрос late, а
     * переименование макроса не должно менять имя подключаемого файла.
     */
    private isImportName(module: IIndexedModule, offset: number): boolean {
        let ranges = this.importRanges.get(module.syntax);

        if (!ranges) {
            ranges = module.syntax.root.children
                .filter(node => node.kind === "ImportDeclaration");
            this.importRanges.set(module.syntax, ranges);
        }

        return ranges.length > 0 && offset < ranges[ranges.length - 1].end &&
            ranges.some(item => item.start <= offset && offset < item.end);
    }

    resolveAt(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): IResolvedSymbol | undefined {
        const module = this.index.getModule(uri);

        if (!module) {
            return undefined;
        }

        const tokens = this.parts.getTokens(module);
        let token = tokenAtOffset(tokens, offset, true);

        /*
         * По грамматике @ — отдельный унарный оператор, а не часть NAME.
         * При переходе с самого символа @ всё равно разрешаем следующий
         * идентификатор, чтобы навигация по ссылочному аргументу не ухудшилась.
         */
        if (token?.kind === "symbol" && token.raw === "@") {
            const operatorIndex = findTokenIndex(tokens, token);
            const operand = tokens[operatorIndex + 1];

            if (operand?.kind === "identifier") {
                token = operand;
            }
        }

        if (
            !token || token.kind !== "identifier" ||
            this.isImportName(module, token.start)
        ) {
            return undefined;
        }

        /*
         * Актуальность — по ревизиям, а не по ключу Import-контекста: ключ
         * собирает Import-замыкание в строку, а вызывался он здесь на каждый
         * идентификатор файла. На файле 379 КБ это 37 627 сборок ключа.
         *
         * Ревизия берётся документа, а не всего индекса. Общая росла от любого
         * модуля проекта, и фоновая индексация постороннего файла обнуляла этот
         * кэш — тысячи раз подряд в режимах workspaceIdle и full.
         */
        const stamp = this.state.hotStamp(module.uri);
        let cache = this.resolutionByModule.get(module);

        if (!cache || !sameRslHotStamp(cache.stamp, stamp)) {
            cache = {
                stamp,
                byTokenStart: new Map<number, IResolvedSymbol | null>()
            };
            this.resolutionByModule.set(module, cache);
        }

        if (cache.byTokenStart.has(token.start)) {
            this.parts.names.resolutionCacheHits++;
            return cache.byTokenStart.get(token.start) || undefined;
        }

        this.parts.names.resolutionCacheMisses++;
        const resolved = this.resolveTokenAt(
            uri,
            tree,
            offset,
            token,
            tokens
        );
        cache.byTokenStart.set(token.start, resolved || null);
        return resolved;
    }

    private resolveTokenAt(
        uri: string,
        tree: RslSymbol,
        offset: number,
        token: IRslToken,
        tokens: IRslToken[]
    ): IResolvedSymbol | undefined {
        const tokenIndex = findTokenIndex(tokens, token);
        const referenceName = normalizeReferenceIdentifier(token.value);

        /* После точки имя — только член: общих имён там не бывает. */
        if (isAfterDot(tokens, tokenIndex)) {
            const member = this.parts.members.resolveMember(
                uri,
                tree,
                tokens,
                tokenIndex - 1,
                token.value
            );

            return member
                ? {
                    uri: member.uri,
                    symbol: member.symbol,
                    token
                }
                : undefined;
        }

        const module = this.index.getModule(uri);
        const resolved: IIndexedSymbol | undefined =
            this.parts.names.resolveName(uri, tree, referenceName, offset) ||
            /* `With (panel) Width = 800; End;` — член panel. */
            module && this.parts.withs
                .membersAt(module, tree, token.start, token.value, true)
                ?.members[0];

        if (!resolved) {
            return undefined;
        }

        return {
            uri: resolved.uri,
            symbol: resolved.symbol,
            token,
            platformModuleName: resolved.platformModule
                ? this.platformModules?.moduleDisplayName(
                    resolved.platformModule
                ) || resolved.platformModule
                : undefined
        };
    }
}
