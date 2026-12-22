import { rslModuleItemName } from "../core/language/moduleName";
import {
    FILE_RECORD_SPECIFIERS as FILE_RECORD_SPECIFIERS_LIST
} from "../language/rslLanguageReference";
import { IRslToken, normalizeIdentifier } from "../lexer";
import { RslExpressionReader } from "./expressionReader";
import {
    BLOCK_BOUNDARIES,
    RESERVED,
    STATEMENT_KEYWORDS,
    appendAll
} from "./parserWords";
import { IRslSyntaxNode, RslSyntaxKind } from "./syntaxTree";

const FILE_RECORD_SPECIFIERS = new Set(FILE_RECORD_SPECIFIERS_LIST);

interface IParameterListResult {
    nodes: IRslSyntaxNode[];
    start?: number;
    end?: number;
}

/** Разобранный список имён: см. parseDeclaratorList. */
interface IRslDeclaratorList {
    keyword: IRslToken;
    used: IRslToken[];
    children: IRslSyntaxNode[];
    reportedNameError: boolean;
}

/**
 * Объявления: Import, Var, Array, File и Record, параметры процедур.
 */
export abstract class RslDeclarationParser extends RslExpressionReader {
    /* Внутри класса `this` — сам объект: см. parseParameterList. */
    protected classDepth = 0;

    protected parseImport(modifier?: IRslToken): IRslSyntaxNode {
        const start = modifier ? modifier.start : this.current().start;
        const items: IRslSyntaxNode[] = [];
        const used: IRslToken[] = modifier ? [modifier] : [];
        let reportedItemError = false;
        used.push(this.take());

        while (
            !this.atEnd() &&
            !this.isSymbol(";") &&
            !BLOCK_BOUNDARIES.has(this.word())
        ) {
            const itemTokens = this.consumeImportItem();

            if (itemTokens.length === 0) {
                const token = this.current();
                this.error(
                    "expected-import-name",
                    "Ожидается имя импортируемого модуля",
                    token
                );
                reportedItemError = true;
                this.take();
                continue;
            }

            const name = this.importItemName(itemTokens);
            appendAll(used, itemTokens);
            items.push(this.node(
                "ImportItem",
                itemTokens[0].start,
                itemTokens[itemTokens.length - 1].end,
                [],
                itemTokens,
                name
            ));

            if (this.isSymbol(",")) {
                const comma = this.take();
                used.push(comma);
                if (
                    this.isSymbol(";") ||
                    BLOCK_BOUNDARIES.has(this.word()) ||
                    this.atEnd()
                ) {
                    this.error(
                        "trailing-comma",
                        "После ',' ожидается имя импортируемого модуля",
                        comma
                    );
                    break;
                }
                continue;
            }

            /*
             * IMPORT допускает относительные пути без кавычек:
             *
             *     Import lib\\common;
             *
             * Поэтому обратная косая черта, /, точка и прочие части пути
             * входят в один ImportItem. Два самостоятельных имени,
             * разделённых только пробелом, означают пропущенную запятую.
             */
            if (this.canStartImportItem(this.current())) {
                if (STATEMENT_KEYWORDS.has(this.word())) {
                    break;
                }

                this.missing(
                    "missing-comma",
                    "Между импортируемыми модулями пропущена \",\"",
                    this.current().start
                );
                continue;
            }

            break;
        }

        if (items.length === 0 && !reportedItemError) {
            this.error(
                "expected-import-name",
                "Ожидается имя импортируемого модуля",
                used[0]
            );
        }

        const node = this.node(
            "ImportDeclaration",
            start,
            used.length > 0 ? used[used.length - 1].end : start,
            items,
            used
        );
        node.modifier = this.modifierOf(modifier);
        return node;
    }

    /** Читает одно имя модуля, включая относительный путь и расширение. */
    protected consumeImportItem(): IRslToken[] {
        const result: IRslToken[] = [];
        const first = this.current();

        if (first.kind === "string") {
            result.push(this.take());
            return result;
        }

        if (first.kind !== "identifier") {
            return result;
        }

        result.push(this.take());

        while (
            !this.atEnd() &&
            !this.isSymbol(",") &&
            !this.isSymbol(";") &&
            !BLOCK_BOUNDARIES.has(this.word())
        ) {
            const token = this.current();
            const previous = result[result.length - 1];

            if (
                this.canStartImportItem(token) &&
                this.hasWhitespaceBetween(previous, token) &&
                !this.isImportPathConnector(previous)
            ) {
                break;
            }

            result.push(this.take());
        }

        return result;
    }

    protected importItemName(tokens: IRslToken[]): string {
        /* Разбор написания общий на всех: см. core/language/moduleName. */
        return rslModuleItemName(tokens);
    }

    protected canStartImportItem(token: IRslToken): boolean {
        return token.kind === "identifier" || token.kind === "string";
    }

    protected isImportPathConnector(token: IRslToken): boolean {
        return token.kind === "symbol" &&
            (token.raw === "\\" || token.raw === "/" ||
                token.raw === "." || token.raw === ":");
    }

    protected parseVariables(
        modifier: IRslToken | undefined,
        isConst: boolean
    ): IRslSyntaxNode {
        const list = this.parseDeclaratorList(modifier, {
            nameCode: "expected-variable-name",
            nameMessage: "Ожидается имя переменной",
            commaMessage: "Между объявлениями переменных пропущена ','"
        }, (declarator, used) =>
            this.parseVariableValue(declarator, used, isConst));

        if (list.children.length === 0 && !list.reportedNameError) {
            /*
             * `var;` интерпретатор принимает: объявление ничего не объявляет
             * (проверено, встречается в рабочем проекте). `const;` не
             * проверялся и остаётся ошибкой.
             */
            if (isConst) {
                this.error(
                    "expected-variable-name",
                    "Ожидается имя константы",
                    list.keyword
                );
            } else {
                /* Свой код: исправление «удалить ','» здесь неуместно. */
                this.warning(
                    "empty-declaration",
                    "Пустое объявление: VAR без имён ничего не объявляет",
                    list.keyword
                );
            }
        }

        return this.declarationNode(
            "VariableDeclaration", modifier, list, isConst ? "const" : "var"
        );
    }

    protected parseArray(modifier?: IRslToken): IRslSyntaxNode {
        const list = this.parseDeclaratorList(modifier, {
            nameCode: "expected-array-name",
            nameMessage: "Ожидается имя массива",
            commaMessage: "Между объявлениями массивов пропущена ','"
        }, declarator => {
            /* Тип в ARRAY — это тип элемента. */
            declarator.elementTypeName = declarator.typeName;
            declarator.typeName = "array";
        });

        if (list.children.length === 0 && !list.reportedNameError) {
            this.error(
                "expected-array-name",
                "Ожидается имя массива",
                list.keyword
            );
        }

        return this.declarationNode("ArrayDeclaration", modifier, list, "array");
    }

    /** `= выражение` у VAR и CONST. */
    protected parseVariableValue(
        declarator: IRslSyntaxNode,
        used: IRslToken[],
        isConst: boolean
    ): void {
        if (this.isSymbol("=")) {
            used.push(this.take());
            const expression = this.consumeExpression(
                new Set([",", ";"]),
                BLOCK_BOUNDARIES
            );
            appendAll(used, expression);

            if (expression.length > 0) {
                declarator.valueStart = expression[0].start;
                declarator.valueEnd = expression[expression.length - 1].end;
                const initializer = this.parseExpression(expression);

                if (initializer) {
                    declarator.children.push(initializer);
                }
            } else {
                this.error(
                    "expected-initializer-expression",
                    "После '=' ожидается выражение",
                    this.current()
                );
            }
        } else if (isConst) {
            this.error(
                "missing-const-initializer",
                `Для константы ${used[0].raw} обязательно значение`,
                used[0]
            );
        }
    }

    /** Список имён через запятую: общий у VAR, CONST и ARRAY. */
    protected parseDeclaratorList(
        modifier: IRslToken | undefined,
        text: { nameCode: string; nameMessage: string; commaMessage: string },
        /** Разобрать остаток объявления; токены дописываются в used. */
        complete: (declarator: IRslSyntaxNode, used: IRslToken[]) => void
    ): IRslDeclaratorList {
        const keyword = this.take();
        const isConst = normalizeIdentifier(keyword.value) === "const";
        const used: IRslToken[] = modifier ? [modifier, keyword] : [keyword];
        const children: IRslSyntaxNode[] = [];
        let reportedNameError = false;

        while (
            !this.atEnd() &&
            !this.isSymbol(";") &&
            !BLOCK_BOUNDARIES.has(this.word())
        ) {
            const name = this.current();

            /*
             * Пустой элемент в списке: `var , b;`, `var a,, b;`, `ARRAY , a;`.
             * Интерпретатор такое принимает и работает (проверено для var,
             * array и для `const k1 = 1, k2 = 2, ;`), поэтому это
             * предупреждение с исправлением, а не ошибка разбора.
             */
            if (this.isSymbol(",")) {
                this.emptyDeclarator(name);
                used.push(this.take());
                continue;
            }

            if (
                name.kind !== "identifier" ||
                RESERVED.has(normalizeIdentifier(name.value))
            ) {
                this.error(text.nameCode, text.nameMessage, name);
                reportedNameError = true;
                break;
            }

            this.take();
            const declTokens: IRslToken[] = [name];
            const typeName = this.parseTypeClause(
                declTokens,
                "После ':' ожидается имя типа"
            );
            const declarator = this.node(
                "VariableDeclarator",
                name.start,
                name.end,
                [],
                declTokens,
                name.value
            );

            declarator.typeName = typeName;
            declarator.variableRole = "variable";
            complete(declarator, declTokens);
            declarator.end = declTokens[declTokens.length - 1].end;
            children.push(declarator);
            appendAll(used, declTokens);

            if (this.isSymbol(",")) {
                const comma = this.take();
                used.push(comma);
                if (
                    this.isSymbol(";") ||
                    BLOCK_BOUNDARIES.has(this.word()) ||
                    this.atEnd()
                ) {
                    /* `var a, b, ;` и `const k = 1, ;` работают: см. выше. */
                    this.emptyDeclarator(comma);
                    break;
                }
                continue;
            }

            if (this.isVariableDeclaratorStart()) {
                if (this.startsNextStatement(used, children, isConst)) {
                    /* О пропущенной ';' скажет consumeStatementSeparator. */
                    break;
                }

                this.missing(
                    "missing-comma",
                    text.commaMessage,
                    this.current().start
                );
                continue;
            }

            break;
        }

        return { keyword, used, children, reportedNameError };
    }

    /**
     * Список кончился, просто без ';': `var a, b` и на новой строке `b = 1;`.
     *
     * Читать такую строку как ещё одно объявление значило сообщать о
     * повторном имени и неиспользуемой переменной там, где не хватает
     * одного знака. Сомнения решаются в пользу списка.
     */
    protected startsNextStatement(
        used: readonly IRslToken[],
        declared: readonly IRslSyntaxNode[],
        isConst: boolean
    ): boolean {
        const name = this.current();
        const next = this.tokens[this.index + 1];
        const isNewLine = (left: IRslToken, right: IRslToken): boolean =>
            this.source.slice(left.end, right.start).includes("\n");

        if (
            next?.kind !== "symbol" ||
            !isNewLine(used[used.length - 1], name)
        ) {
            return false;
        }

        if (next.raw === "(" || next.raw === ".") {
            return true;
        }

        if (next.raw !== "=") {
            return false;
        }

        const repeated = normalizeIdentifier(name.value);

        if (declared.some(({ name: known }) =>
            normalizeIdentifier(known || "") === repeated)) {
            return true;
        }

        /* `const a = 1` ⏎ `b = 2` и список по одному имени на строке. */
        if (isConst || used.some((token, at) =>
            token.kind === "symbol" && token.raw === "," &&
            at + 1 < used.length && isNewLine(token, used[at + 1]))) {
            return false;
        }

        /* Дальше через запятую идут другие имена: это всё ещё список. */
        for (let at = this.index + 2, depth = 0; at < this.tokens.length; at++) {
            const { kind, raw } = this.tokens[at];

            if (kind !== "symbol") {
                continue;
            }

            if (raw === "(") {
                depth++;
            } else if (raw === ")") {
                depth--;
            } else if (raw === ";" || (raw === "," && depth === 0)) {
                return raw === ";";
            }
        }

        return true;
    }

    protected emptyDeclarator(comma: IRslToken): void {
        this.warning(
            "empty-declarator",
            "Пустой элемент в списке объявлений: лишняя ','",
            comma
        );
    }

    /**
     * `: Тип` после имени, если он есть; токены дописываются в used.
     *
     * `:@Type` встречается в реальных макросах и остаётся совместимым
     * расширением поверх документированного tpdecl.
     */
    protected parseTypeClause(
        used: IRslToken[],
        missingMessage: string
    ): string | undefined {
        if (!this.isSymbol(":")) {
            return undefined;
        }

        used.push(this.take());

        if (this.isSymbol("@")) {
            used.push(this.take());
        }

        if (this.current().kind !== "identifier") {
            this.error("expected-type", missingMessage, this.current());

            return undefined;
        }

        const type = this.take();

        used.push(type);

        return type.value;
    }

    protected declarationNode(
        kind: RslSyntaxKind,
        modifier: IRslToken | undefined,
        list: IRslDeclaratorList,
        name: string
    ): IRslSyntaxNode {
        const node = this.node(
            kind,
            list.used[0].start,
            list.used[list.used.length - 1].end,
            list.children,
            list.used,
            name
        );
        node.modifier = this.modifierOf(modifier);
        return node;
    }

    protected parseFileRecord(
        modifier: IRslToken | undefined,
        isRecord: boolean
    ): IRslSyntaxNode {
        const start = modifier ? modifier.start : this.current().start;
        const used: IRslToken[] = modifier ? [modifier] : [];
        const keyword = this.take();
        used.push(keyword);
        const name = this.expectIdentifier(
            isRecord ? "Ожидается имя RECORD" : "Ожидается имя FILE"
        );

        if (name) {
            used.push(name);
        }

        let objectName: string | undefined;
        let dictionaryName: string | undefined;
        /*
         * Пустая строка вместо имени: допустимо ли, решают спецификаторы,
         * а они идут после скобок. См. ниже.
         */
        let emptyNameToken: IRslToken | undefined;

        if (this.isSymbol("(")) {
            const clause = this.consumeBalanced("(", ")", used);
            const inner = clause.slice(
                1,
                clause.length > 1 ? clause.length - 1 : 1
            );
            const parts = this.splitTopLevelList(inner);
            objectName = this.tokensText(parts[0]);
            dictionaryName = this.tokensText(parts[1]);

            /*
             * Пустые скобки — документированный вариант без имени объекта
             * (пример руководства: "file aa () txt 2048"), а не ошибка.
             * Вся проверка имени/словаря применима только когда внутри
             * скобок действительно что-то есть.
             */
            if (parts.length > 0) {
                if (
                    parts[0].length === 1 &&
                    parts[0][0].kind === "string" &&
                    !parts[0][0].value
                ) {
                    emptyNameToken = parts[0][0];
                } else if (!objectName) {
                    this.error(
                        "expected-file-name",
                        `В ${isRecord ? "RECORD" : "FILE"} ожидается имя файла`,
                        clause[0] || this.current()
                    );
                } else if (
                    !this.isFileName(parts[0]) &&
                    !this.hasWhitespaceSeparatedNames(parts[0])
                ) {
                    this.error(
                        "invalid-file-name",
                        "Имя файла должно быть идентификатором или строкой",
                        parts[0][0]
                    );
                }

                if (parts.length > 1 && !dictionaryName) {
                    this.error(
                        "expected-dictionary-name",
                        "После ',' ожидается имя файла словаря",
                        parts[1][0] || clause[clause.length - 1] || this.current()
                    );
                } else if (
                    dictionaryName &&
                    !this.isFileName(parts[1])
                ) {
                    this.error(
                        "invalid-dictionary-name",
                        "Имя файла словаря должно быть идентификатором или строкой",
                        parts[1][0]
                    );
                }

                if (parts.length > 2) {
                    this.error(
                        "too-many-object-arguments",
                        `${isRecord ? "RECORD" : "FILE"} допускает не более двух параметров объекта`,
                        parts[2][0]
                    );
                }

                if (
                    parts.length === 1 &&
                    this.hasWhitespaceSeparatedNames(parts[0])
                ) {
                    this.missing(
                        "missing-comma",
                        "Между именем объекта и именем словаря пропущена ','",
                        parts[0][1].start
                    );
                }
            }
        } else {
            this.missing(
                "missing-opening-parenthesis",
                `После имени ${isRecord ? "RECORD" : "FILE"} пропущена '('`,
                this.current().start
            );
        }

        const specifiers: string[] = [];

        while (
            !this.atEnd() &&
            !this.isSymbol(";") &&
            this.current().kind === "identifier" &&
            FILE_RECORD_SPECIFIERS.has(this.word())
        ) {
            const specifier = this.take();
            const specifierName = normalizeIdentifier(specifier.value);
            used.push(specifier);
            specifiers.push(specifierName);

            if (specifierName === "sort" || specifierName === "key") {
                if (this.isSymbol("+") || this.isSymbol("-")) {
                    used.push(this.take());
                }

                const number = this.current();

                if (number.kind === "number") {
                    used.push(this.take());
                } else {
                    this.error(
                        "expected-key-number",
                        `После ${specifierName.toUpperCase()} ожидается номер ключа`,
                        number
                    );
                }
            } else if (
                specifierName === "txt" &&
                this.current().kind === "number"
            ) {
                used.push(this.take());
            }
        }

        const typeName = this.fileRecordType(isRecord, specifiers);

        /*
         * `file F("") txt;` — по справке RSL у TXTFILE и DBFFILE физическое
         * имя можно не указывать, тогда файл открывают явным Open
         * (cb/bicdirin.mac). У файла словаря имя — таблица, без неё
         * объявление бессмысленно.
         */
        if (
            emptyNameToken &&
            typeName !== "txtfile" &&
            typeName !== "dbffile"
        ) {
            this.error(
                "expected-file-name",
                `В ${isRecord ? "RECORD" : "FILE"} ожидается имя файла`,
                emptyNameToken
            );
        }

        const node = this.node(
            isRecord ? "RecordDeclaration" : "FileDeclaration",
            start,
            used[used.length - 1].end,
            [],
            used,
            name && name.value
        );
        node.modifier = this.modifierOf(modifier);
        node.typeName = typeName;
        node.objectName = objectName;
        node.dictionaryName = dictionaryName;
        node.specifiers = specifiers;
        return node;
    }

    protected fileRecordType(
        isRecord: boolean,
        specifiers: string[]
    ): string {
        if (specifiers.indexOf("txt") >= 0) {
            return "txtfile";
        }

        if (specifiers.indexOf("dbf") >= 0) {
            return "dbffile";
        }

        if (
            specifiers.indexOf("mem") >= 0 ||
            specifiers.indexOf("dialog") >= 0
        ) {
            return "record";
        }

        if (specifiers.indexOf("btr") >= 0) {
            return "file";
        }

        return isRecord ? "record" : "file";
    }

    protected hasWhitespaceSeparatedNames(tokens: IRslToken[]): boolean {
        for (let index = 1; index < tokens.length; index++) {
            const left = tokens[index - 1];
            const right = tokens[index];
            const leftIsName = left.kind === "identifier" || left.kind === "string";
            const rightIsName = right.kind === "identifier" || right.kind === "string";

            if (
                leftIsName &&
                rightIsName &&
                this.hasWhitespaceBetween(left, right)
            ) {
                return true;
            }
        }

        return false;
    }

    protected isFileName(tokens?: IRslToken[]): boolean {
        return !!tokens &&
            tokens.length === 1 &&
            (
                tokens[0].kind === "identifier" ||
                tokens[0].kind === "string"
            );
    }

    protected tokensText(tokens?: IRslToken[]): string | undefined {
        if (!tokens || tokens.length === 0) {
            return undefined;
        }

        if (tokens.length === 1 && tokens[0].kind === "string") {
            return tokens[0].value;
        }

        return tokens.map(token => token.raw).join("").trim() || undefined;
    }

    protected parseParameterList(): IParameterListResult {
        if (!this.isSymbol("(")) {
            return { nodes: [] };
        }

        const startToken = this.take();
        const result: IRslSyntaxNode[] = [];

        while (!this.atEnd() && !this.isSymbol(")")) {
            const name = this.current();
            const word = this.word();
            /*
             * `null` — глобальная переменная со специальным значением, а
             * `this` вне класса — обычное имя: интерпретатор принимает
             * параметры с такими именами (15 случаев в рабочем проекте).
             * Скрывать их некрасиво, но это не ошибка разбора.
             */
            const specialName = name.kind === "identifier" &&
                (word === "null" || word === "this");

            if (specialName && (word === "null" || this.classDepth > 0)) {
                this.warning(
                    "special-name-parameter",
                    word === "null"
                        ? "Параметр null скрывает глобальное значение null"
                        : "Параметр this скрывает сам объект класса",
                    name
                );
            }

            if (
                name.kind !== "identifier" ||
                (RESERVED.has(word) && !specialName)
            ) {
                this.error(
                    "expected-parameter",
                    "Ожидается имя параметра",
                    name
                );
                this.take();
                continue;
            }

            this.take();
            const used = [name];
            const typeName = this.parseTypeClause(
                used,
                "Ожидается тип параметра"
            );

            const parameter = this.node(
                "Parameter",
                name.start,
                used[used.length - 1].end,
                [],
                used,
                name.value
            );
            parameter.typeName = typeName;
            parameter.variableRole = "parameter";
            result.push(parameter);

            if (this.isSymbol(",")) {
                const comma = this.take();
                if (this.isSymbol(")") || this.atEnd()) {
                    this.error(
                        "trailing-comma",
                        "После ',' ожидается имя параметра",
                        comma
                    );
                    break;
                }
                continue;
            }

            if (this.isVariableDeclaratorStart()) {
                this.missing(
                    "missing-comma",
                    "Между параметрами пропущена ','",
                    this.current().start
                );
                continue;
            }

            break;
        }

        let end = this.current().start;

        if (this.isSymbol(")")) {
            end = this.take().end;
        } else {
            this.missing(
                "missing-closing-parenthesis",
                "В списке параметров пропущена ')'",
                this.current().start
            );
        }

        return {
            nodes: result,
            start: startToken.start,
            end
        };
    }

    protected isVariableDeclaratorStart(): boolean {
        return this.current().kind === "identifier" &&
            !RESERVED.has(this.word());
    }
}
