"use strict";

/**
 * Вычислитель малой части RSL: чтобы сравнить программу до и после правки.
 *
 * Нарочно не пользуется разбором плагина: общая ошибка в приоритете операций
 * осталась бы незамеченной. Знает Var, присваивание, IF, WHILE, RETURN,
 * вызовы — и без скобок, — SetParm и параметры по ссылке.
 */

/** Как в Pascal: AND наравне с умножением, OR — со сложением. */
const PRIORITY = {
    "==": 1, "!=": 1, "<": 1, ">": 1,
    "+": 2, "-": 2, or: 2,
    "*": 3, "/": 3, and: 3
};
const STEPS = 20000;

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

        return {
            kind: "name", name: word.toLowerCase(),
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

                if (peek() !== "=") {
                    take(";");

                    return { kind: "call", value: target };
                }

                take("=");

                const value = expression();

                take(";");

                return { kind: "set", name: target.name, value };
            }
        }
    }

    const macros = new Map();
    const variables = [];

    while (at < tokens.length) {
        if (peek() === "macro") {
            take();

            const name = take().toLowerCase();
            const parameters = peek() === "(" ? list(() => {
                const parameter = { name: take().toLowerCase(), byRef: false };

                if (peek() === ":") {
                    take();
                    parameter.byRef = peek() === "@" && Boolean(take());
                    take();
                }

                return parameter;
            }) : [];
            const body = block();

            take("end");
            take(";");
            macros.set(name, { parameters, body });
        } else {
            variables.push(statement());
        }
    }

    return { macros, variables };
}

/**
 * Выполняет макрос; ответ — результат, порядок вызовов и общие переменные.
 *
 * lazy — пропускать ли правую часть and и or, когда ответ уже ясен.
 */
function run(source, macro, args, lazy = true) {
    const { macros, variables } = parse(source);
    const shared = new Map();
    const calls = [];
    let steps = 0;

    const cellOf = (scope, name) => scope.get(name) || shared.get(name);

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
            throw new RangeError("деление на ноль");
        }

        return a / b;
    }

    function call(name, nodes, scope) {
        const cells = nodes.map(node => node.kind === "name" && !node.args &&
            cellOf(scope, node.name) || { value: evaluate(node, scope) });
        /* Значение аргумента берётся сразу, а не после соседних. */
        const values = cells.map(cell => cell.value);

        if (name === "setparm") {
            const target = scope.arguments[values[0]];

            if (target) {
                target.value = values[1];
            }

            return 0;
        }

        if (name === "abs") {
            return Math.abs(values[0]);
        }

        if (name === "mod") {
            divide(1, values[1]);

            return values[0] % values[1];
        }

        const { parameters, body } = macros.get(name) || {};

        if (!body) {
            throw new ReferenceError("нет процедуры " + name);
        }

        calls.push(name + "(" + values.join(",") + ")");

        const inner = new Map(parameters.map((parameter, at) => [
            parameter.name,
            parameter.byRef && cells[at] || { value: values[at] ?? 0 }
        ]));

        inner.arguments = cells;

        return execute(body, inner)?.value ?? 0;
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
            case "var":
                for (const { name, value } of node.items) {
                    scope.set(name, {
                        value: value ? evaluate(value, scope) : 0
                    });
                }

                return undefined;
            case "set": {
                const value = evaluate(node.value, scope);
                const cell = cellOf(scope, node.name);

                if (cell) {
                    cell.value = value;
                } else {
                    scope.set(node.name, { value });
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

    execute(variables, shared);

    const result = call(macro, args.map(value => ({ kind: "number", value })),
        new Map());

    return {
        result, calls, shared: [...shared].map(([name, { value }]) =>
            name + "=" + value)
    };
}

module.exports = { run };
