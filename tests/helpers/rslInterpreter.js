"use strict";

/**
 * Вычислитель малой части RSL: чтобы сравнить программу до и после правки.
 *
 * Нарочно не пользуется разбором плагина: общая ошибка в приоритете операций
 * осталась бы незамеченной. Знает Var, присваивание, IF, WHILE, RETURN,
 * вызовы — и без скобок, — SetParm, параметры по ссылке, вложенные
 * процедуры, поля класса, объекты с методами, запись по индексу и MsgBox.
 *
 * Деление на ноль — ответ программы, он возвращается в поле error. Любая
 * другая ошибка — самого вычислителя: она летит наружу, иначе тест молча
 * перестал бы что-либо сравнивать.
 */

/** Как в Pascal: AND наравне с умножением, OR — со сложением. */
const PRIORITY = {
    "==": 1, "!=": 1, "<": 1, ">": 1,
    "+": 2, "-": 2, or: 2,
    "*": 3, "/": 3, and: 3
};
const STEPS = 20000;

/** Ошибка, с которой остановилась бы и настоящая программа. */
class RslRunError extends Error {}

function parse(source) {
    const tokens = source.match(/\w+|==|!=|[^\s\w]/gu) || [];
    let at = 0;
    const peek = () => (tokens[at] || "").toLowerCase();
    const take = expected => {
        const token = tokens[at++];

        if (token === undefined ||
            expected && token.toLowerCase() !== expected) {
            throw new SyntaxError(
                `ждали ${expected}, а стоит ${token} (${tokens.slice(at - 6, at + 4)
                    .join(" ")})`
            );
        }

        return token;
    };
    const list = item => {
        const items = [];

        take("(");

        while (peek() !== ")") {
            items.push(item());

            if (peek() !== ")") {
                take(",");
            }
        }

        take(")");

        return items;
    };

    function expression(priority = 1) {
        let left = unary();

        while (PRIORITY[peek()] >= priority) {
            const operator = take().toLowerCase();

            left = {
                kind: "binary", operator, left,
                right: expression(PRIORITY[operator] + 1)
            };
        }

        return left;
    }

    function unary() {
        if (peek() === "-" || peek() === "not") {
            return { kind: "unary", operator: take().toLowerCase(), value: unary() };
        }

        if (peek() === "(") {
            take("(");

            const inner = expression();

            take(")");

            return inner;
        }

        const word = take();

        if (/^\d+$/u.test(word)) {
            return { kind: "number", value: Number(word) };
        }

        if (!/^[a-z_]\w*$/iu.test(word)) {
            throw new SyntaxError("не выражение: " + word);
        }

        const name = word.toLowerCase();
        const args = peek() === "(" ? list(expression) : undefined;

        if (peek() !== ".") {
            return { kind: "name", name, args };
        }

        take();

        return {
            kind: "member", object: { kind: "name", name, args },
            name: take().toLowerCase(),
            args: peek() === "(" ? list(expression) : undefined
        };
    }

    function block() {
        const body = [];

        while (!["end", "else"].includes(peek())) {
            body.push(statement());
        }

        return body;
    }

    function statement() {
        switch (peek()) {
            case "import":
                while (take() !== ";") { /* Имена модулей не нужны. */ }

                return { kind: "import" };
            case "private":
                /* Видимость на выполнение внутри файла не влияет. */
                take();

                return statement();
            case "macro": {
                take();

                const name = take().toLowerCase();
                const parameters = peek() === "(" ? list(parameter) : [];

                return { kind: "macro", name, parameters, body: closed() };
            }
            case "class": {
                take();

                /* `Class (Base) Doc()` */
                const [base] = peek() === "(" ? list(parameter) : [];
                const name = take().toLowerCase();

                list(parameter);

                return { kind: "class", name, base: base?.name, body: closed() };
            }
            case "var": {
                const items = [];

                do {
                    take();

                    const name = take().toLowerCase();
                    const value = peek() === "=" ? (take(), expression()) : undefined;

                    items.push({ name, value });
                } while (peek() === ",");

                take(";");

                return { kind: "var", items };
            }
            case "if": {
                take();
                take("(");

                const test = expression();

                take(")");

                const body = block();
                const other = peek() === "else" ? (take(), block()) : [];

                take("end");
                take(";");

                return { kind: "if", test, body, other };
            }
            case "while": {
                take();
                take("(");

                const test = expression();

                take(")");

                const body = block();

                take("end");
                take(";");

                return { kind: "while", test, body };
            }
            case "return": {
                take();

                const value = expression();

                take(";");

                return { kind: "return", value };
            }
            default: {
                const target = expression(PRIORITY["+"]);
                let place;

                if (peek() === "[") {
                    take();
                    place = expression();
                    take("]");
                }

                if (peek() !== "=") {
                    take(";");

                    return { kind: "call", value: target };
                }

                take("=");

                const value = expression();

                take(";");

                return { kind: "set", name: target.name, place, value };
            }
        }
    }

    function closed() {
        const body = block();

        take("end");
        take(";");

        return body;
    }

    function parameter() {
        const result = { name: take().toLowerCase(), byRef: false };

        if (peek() === ":") {
            take();
            result.byRef = peek() === "@" && Boolean(take());
            take();
        }

        return result;
    }

    const program = [];

    while (at < tokens.length) {
        program.push(statement());
    }

    return program;
}

/**
 * Выполняет макрос файла или метод его класса.
 *
 * Ответ — результат или ошибка, порядок вызовов и переменные снаружи макроса.
 *
 * lazy — пропускать ли правую часть and и or, когда ответ уже ясен;
 * imported — текст подключённого модуля.
 */
function run(source, macro, args, { lazy = true, imported = "" } = {}) {
    const program = [...parse(imported), ...parse(source)];
    const classes = new Map(program.filter(({ kind }) => kind === "class")
        .map(item => [item.name, item]));
    const shared = scopeOf(program);
    const calls = [];
    let steps = 0;

    function scopeOf(body, parent) {
        const scope = {
            cells: new Map(), macros: new Map(), parent, arguments: []
        };

        for (const item of body) {
            if (item.kind === "macro") {
                scope.macros.set(item.name, { ...item, scope });
            }
        }

        return scope;
    }

    /** Члены класса после унаследованных: одноимённый заменяет прежний. */
    const membersOf = ({ base, body }) => base
        ? [...membersOf(classes.get(base)), ...body] : body;

    function find(scope, kind, name) {
        for (let at = scope; at; at = at.parent) {
            if (at[kind].has(name)) {
                return at[kind].get(name);
            }
        }

        return undefined;
    }

    const cellOf = (scope, name) => find(scope, "cells", name);

    function evaluate(node, scope) {
        if (++steps > STEPS) {
            throw new RangeError("слишком долго");
        }

        switch (node.kind) {
            case "number": return node.value;
            case "unary": {
                const value = evaluate(node.value, scope);

                return node.operator === "not" ? Number(!value) : -value;
            }
            case "binary": return binary(node, scope);
            case "member": {
                const object = evaluate(node.object, scope);
                const field = object.cells.get(node.name);

                return field && !node.args
                    ? field.value
                    : call(node.name, node.args || [], scope, object);
            }
            default: {
                const cell = cellOf(scope, node.name);

                return cell && !node.args
                    ? cell.value
                    : call(node.name, node.args || [], scope);
            }
        }
    }

    function binary({ operator, left, right }, scope) {
        const a = evaluate(left, scope);

        if (lazy && (operator === "and" && !a || operator === "or" && a)) {
            return Number(Boolean(a));
        }

        const b = evaluate(right, scope);

        switch (operator) {
            case "+": return a + b;
            case "-": return a - b;
            case "*": return a * b;
            case "/": return divide(a, b);
            case "==": return Number(a === b);
            case "!=": return Number(a !== b);
            case "<": return Number(a < b);
            case ">": return Number(a > b);
            case "and": return Number(Boolean(a && b));
            default: return Number(Boolean(a || b));
        }
    }

    function divide(a, b) {
        if (b === 0) {
            throw new RslRunError("деление на ноль");
        }

        return a / b;
    }

    function call(name, nodes, scope, object) {
        const cells = nodes.map(node => node.kind === "name" && !node.args &&
            cellOf(scope, node.name) || { value: evaluate(node, scope) });
        /* Переменная читается после соседних аргументов: худший случай. */
        const values = cells.map(cell => cell.value);

        if (object) {
            return invoke(object.macros.get(name), name, cells, values);
        }

        if (name === "msgbox") {
            calls.push("msgbox(" + values.join(",") + ")");

            return 0;
        }

        if (name === "setparm") {
            const target = scope.arguments[values[0]];

            if (target) {
                target.value = values[1];
            }

            return 0;
        }

        if (find(scope, "macros", name)) {
            return invoke(find(scope, "macros", name), name, cells, values);
        }

        if (classes.has(name)) {
            const members = membersOf(classes.get(name));
            const made = scopeOf(members, shared);

            execute(members, made);

            return made;
        }

        if (name === "abs") {
            return Math.abs(values[0]);
        }

        if (name === "mod") {
            divide(1, values[1]);

            return values[0] % values[1];
        }

        throw new ReferenceError("нет процедуры " + name);
    }

    function invoke(target, name, cells, values) {
        if (!target) {
            throw new ReferenceError("нет метода " + name);
        }

        calls.push(name + "(" + values.join(",") + ")");

        const inner = scopeOf(target.body, target.scope);

        target.parameters.forEach((parameter, at) => inner.cells.set(
            parameter.name,
            parameter.byRef && cells[at] || { value: values[at] ?? 0 }
        ));
        inner.arguments = cells;

        return execute(target.body, inner)?.value ?? 0;
    }

    function execute(body, scope) {
        for (const statement of body) {
            const result = step(statement, scope);

            if (result) {
                return result;
            }
        }

        return undefined;
    }

    function step(node, scope) {
        switch (node.kind) {
            case "import":
            case "macro":
            case "class":
                return undefined;
            case "var":
                for (const { name, value } of node.items) {
                    scope.cells.set(name, {
                        value: value ? evaluate(value, scope) : 0
                    });
                }

                return undefined;
            case "set": {
                const value = evaluate(node.value, scope);
                const cell = cellOf(scope, node.name);

                if (node.place) {
                    /* Индекс — после значения: так считает и сам RSL. */
                    calls.push(node.name + "[" + evaluate(node.place, scope) +
                        "]=" + value);
                } else if (cell) {
                    cell.value = value;
                } else {
                    scope.cells.set(node.name, { value });
                }

                return undefined;
            }
            case "if":
                return execute(
                    evaluate(node.test, scope) ? node.body : node.other, scope
                );
            case "while":
                while (evaluate(node.test, scope)) {
                    const result = execute(node.body, scope);

                    if (result) {
                        return result;
                    }
                }

                return undefined;
            case "return": return { value: evaluate(node.value, scope) };
            default:
                evaluate(node.value, scope);

                return undefined;
        }
    }

    const name = macro.toLowerCase();
    const owner = program.find(({ kind, body }) => kind === "class" &&
        body.some(item => item.kind === "macro" && item.name === name));
    const outer = owner ? scopeOf(membersOf(owner), shared) : shared;
    const answer = {};

    try {
        execute(program, shared);

        if (owner) {
            execute(membersOf(owner), outer);
        }

        answer.result = call(
            name, args.map(value => ({ kind: "number", value })), outer
        );
    } catch (error) {
        if (!(error instanceof RslRunError)) {
            throw error;
        }

        answer.error = error.message;
    }

    return {
        ...answer, calls, shared: [...shared.cells, ...owner ? outer.cells : []]
            .map(([cell, { value }]) => cell + "=" + value)
    };
}

module.exports = { run };
