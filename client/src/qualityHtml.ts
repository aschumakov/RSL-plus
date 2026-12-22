/**
 * Страница отчёта о качестве кода.
 *
 * Здесь только сборка HTML, без vscode: её проверяют тесты. Всё, что пришло из
 * файла, экранируется, а код страницы запускается лишь с одноразовой меткой.
 */

export interface IQualityPosition {
    line: number;
    character: number;
}

export interface IQualityRange {
    start: IQualityPosition;
    end: IQualityPosition;
}

type QualityLevel = "high" | "medium" | "low";

export interface IQualityFinding {
    rule: string;
    level: QualityLevel;
    unit?: number;
    range: IQualityRange;
    message: string;
    advice: string;
    details?: Array<{ range: IQualityRange; text: string }>;
    fix?: Array<{ range: IQualityRange; text: string }>;
    compare?: [IQualityRange, IQualityRange];
    extract?: IQualityRange;
}

interface IQualityUnit {
    name: string;
    kind: "macro" | "body";
    range: IQualityRange;
    codeLines: number;
    sqlLines: number;
    complexity: number;
    nesting: number;
    parameters: number;
    sqlCalls: number;
    findings: number;
    level?: QualityLevel;
}

export interface IQualityReport {
    scope: "file" | "macro" | "class";
    uri: string;
    title: string;
    range: IQualityRange;
    limits: {
        maxComplexity: number;
        maxNesting: number;
        maxLines: number;
        maxParameters: number;
        hideStrings: boolean;
    };
    units: IQualityUnit[];
    findings: IQualityFinding[];
    problemsPending?: boolean;
    complexity?: Array<{
        range: IQualityRange;
        depth: number;
        text: string;
        cost: number;
    }>;
}

const LEVELS: Array<[QualityLevel, string]> = [
    ["high", "Важно"],
    ["medium", "Стоит поправить"],
    ["low", "На заметку"]
];
const CATEGORIES: Array<[string, string, string[]]> = [
    ["structure", "Структура", [
        "complexity", "nesting", "length", "parameters", "condition",
        "constant"
    ]],
    ["sql", "Запросы", ["sql-value", "sql-loop"]],
    ["problem", "Problems", ["problem"]],
    ["logic", "Возможные ошибки", [
        "same-branches", "onerror", "transaction-wait"
    ]],
    ["repeat", "Повторы", ["repeat"]],
    ["comment", "Закомментированный код", ["commented-code"]]
];
/** Больше мест сразу не раскрываем. */
const OPEN_DETAILS = 5;

/** Показатели отчёта, по которым видно, помогла ли правка. */
export type IQualityMetrics = ReadonlyArray<readonly [string, number]>;

export function measureQuality(report: IQualityReport): IQualityMetrics {
    const { units, findings } = report;
    const max = (value: (unit: IQualityUnit) => number): number =>
        units.reduce((most, unit) => Math.max(most, value(unit)), 0);
    const count = (rule: string): number =>
        findings.filter(item => item.rule === rule).length;

    return [
        ["Наибольшая сложность макроса", max(unit => unit.complexity)],
        ["Сложность всех макросов", units.reduce((total, unit) =>
            total + unit.complexity, 0)],
        ["Наибольшая вложенность", max(unit => unit.nesting)],
        ["Повторы кода", count("repeat")],
        ["Замечания о склейке SQL", count("sql-value")],
        ["Важные замечания", findings.filter(item =>
            item.level === "high").length],
        ["Всего замечаний", findings.length]
    ];
}

export function renderQualityHtml(
    report: IQualityReport,
    options: {
        nonce: string;
        fileLink: boolean;
        /** Показатели, с которыми сравнить; нет — сравнивать не с чем. */
        baseline?: IQualityMetrics;
    }
): string {
    return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${options.nonce}'; script-src 'nonce-${options.nonce}'">
<title>${escapeHtml(report.title)}</title>
<style nonce="${options.nonce}">${STYLE}</style>
</head>
<body>
<header>
<h1>${escapeHtml(report.title)}</h1>
<div class="actions">
${options.fileLink ? button("file", "Весь файл") : ""}
${button("refresh", "Обновить")}
${button("copy", "Скопировать отчёт")}
</div>
</header>
<p id="stale" role="status" hidden>Код изменился после анализа: номера строк могли сдвинуться. Обновите отчёт.</p>
${report.problemsPending
        ? "<p class=\"advice\">Проверка файла ещё идёт: сообщений Problems в " +
            "отчёте нет. Обновите его чуть позже.</p>"
        : ""}
${report.limits.hideStrings
        ? "<p class=\"advice\">Значения строк и комментарии скрыты " +
            "настройкой rslPlus.quality.hideStrings.</p>"
        : ""}
${changes(report, options.baseline)}
${report.scope === "macro" ? macroFacts(report) : unitTable(report)}
${complexityTree(report)}
${findingsList(report)}
<script nonce="${options.nonce}">${SCRIPT}</script>
</body>
</html>`;
}

/** Что изменилось с запомненного отчёта; ничего — раздела нет. */
function changes(
    report: IQualityReport,
    baseline: IQualityMetrics | undefined
): string {
    const now = measureQuality(report);

    if (
        !baseline || report.problemsPending ||
        now.every(([, value], at) => value === baseline[at][1])
    ) {
        return "";
    }

    return `<h2>Было и стало</h2><table class="facts"><thead><tr>` +
        ["Показатель", "Было", "Стало", "Изменение"].map(title =>
            `<th scope="col">${title}</th>`).join("") +
        "</tr></thead><tbody>" +
        now.map(([title, value], at) => {
            const before = baseline[at][1];
            const change = value - before;

            return `<tr><th scope="row">${title}</th>${number(before, 0)}` +
                number(value, 0) +
                `<td class="number${change < 0
                    ? " better"
                    : change > 0 ? " over" : ""}">` +
                `${change < 0
                    ? "−" + -change
                    : change > 0 ? "+" + change : "—"}</td></tr>`;
        }).join("") +
        "</tbody></table>" +
        button("remember", "Запомнить текущий результат");
}

function macroFacts(report: IQualityReport): string {
    const [unit] = report.units;

    if (!unit) {
        return "";
    }

    const { limits } = report;
    const rows: Array<[string, number, number]> = [
        ["Сложность", unit.complexity, limits.maxComplexity],
        ["Вложенность", unit.nesting, limits.maxNesting],
        ["Строк кода", unit.codeLines, limits.maxLines],
        ["Параметров", unit.parameters, limits.maxParameters],
        ["Строк с текстом SQL", unit.sqlLines, 0],
        ["Запросов", unit.sqlCalls, 0]
    ];

    return `<table class="facts"><thead><tr><th scope="col">Показатель</th>` +
        `<th scope="col">Значение</th><th scope="col">Порог</th></tr></thead>` +
        "<tbody>" +
        rows.map(([title, value, limit]) =>
            `<tr><th scope="row">${title}</th>${number(value, limit)}` +
            `<td class="number">${limit > 0 ? limit : "—"}</td></tr>`
        ).join("") +
        "</tbody></table>" +
        (report.units.length > 1 ? unitTable(report) : "");
}

function unitTable(report: IQualityReport): string {
    const { limits, units } = report;
    const clean = units.filter(unit => unit.findings === 0).length;
    const columns = [
        "Макрос", "Сложность", "Вложенность", "Строк кода", "Параметров",
        "Запросов", "Замечаний"
    ];
    const rows = [...units]
        .sort((left, right) => right.complexity - left.complexity ||
            right.codeLines - left.codeLines)
        .map(unit =>
            `<tr${unit.findings === 0 ? " class=\"clean\"" : ""}>` +
            `<th scope="row">${unit.kind === "macro"
                ? `<button class="link" data-block="${at(unit.range)}">` +
                    escapeHtml(unit.name) + "</button>"
                : escapeHtml(unit.name)} ${place(unit.range)}</th>` +
            number(unit.complexity, limits.maxComplexity) +
            number(unit.nesting, limits.maxNesting) +
            number(unit.codeLines, limits.maxLines) +
            number(unit.parameters, limits.maxParameters) +
            number(unit.sqlCalls, 0) +
            number(unit.findings, 0) +
            "</tr>")
        .join("");

    if (units.length === 0) {
        return "<p>Макросов нет.</p>";
    }

    return `<h2>Макросы</h2>` +
        (clean > 0
            ? `<label><input type="checkbox" id="clean"` +
                `${clean === units.length ? " checked" : ""}> ` +
                `Показать макросы без замечаний (${clean})</label>`
            : "") +
        `<table id="units"><thead><tr>` +
        columns.map((title, column) =>
            `<th scope="col"${column === 1
                ? " aria-sort=\"descending\""
                : ""}><button class="sort" data-column="${column}">${title}` +
            "</button></th>").join("") +
        `</tr></thead><tbody>${rows}</tbody></table>`;
}

function complexityTree(report: IQualityReport): string {
    const rows = report.complexity || [];

    if (rows.length === 0) {
        return "";
    }

    return `<h2>Из чего складывается сложность</h2><ul class="tree">` +
        rows.map(row =>
            `<li class="depth${Math.min(row.depth, 8)}">` +
            `<span class="cost">${row.cost}</span> ` +
            `${place(row.range, true)} <code>${escapeHtml(row.text)}</code></li>`
        ).join("") +
        "</ul>";
}

function findingsList(report: IQualityReport): string {
    if (report.findings.length === 0) {
        return "<h2>Замечаний нет</h2>";
    }

    const present = CATEGORIES
        .map(([id, title, rules]) => ({
            id,
            title,
            count: report.findings.filter(item =>
                rules.includes(item.rule)).length
        }))
        .filter(item => item.count > 0);
    const filters = present.length > 1
        ? `<div class="filters" role="group" aria-label="Показывать замечания">` +
            `<button data-filter="" aria-pressed="true">Все ` +
            `(${report.findings.length})</button>` +
            present.map(item =>
                `<button data-filter="${item.id}" aria-pressed="false">` +
                `${item.title} (${item.count})</button>`).join("") +
            "</div>"
        : "";

    return `<h2>Что можно улучшить</h2>${filters}` +
        LEVELS.map(([level, title]) => {
            const items = report.findings
                .map((finding, index) => ({ finding, index }))
                .filter(item => item.finding.level === level);

            return items.length === 0
                ? ""
                : `<section class="${level}"><h3>${title}</h3><ul>` +
                    items.map(item =>
                        findingItem(report, item.finding, item.index)
                    ).join("") +
                    "</ul></section>";
        }).join("");
}

function findingItem(
    report: IQualityReport,
    finding: IQualityFinding,
    index: number
): string {
    const unit = finding.unit === undefined
        ? undefined
        : report.units[finding.unit];
    const category = CATEGORIES.find(([, , rules]) =>
        rules.includes(finding.rule))?.[0] || "";
    const details = finding.details || [];
    const list = details.length === 0
        ? ""
        : "<ul class=\"places\">" + details.map(detail =>
            `<li>${place(detail.range, true)} ` +
            `<code>${escapeHtml(detail.text)}</code></li>`).join("") + "</ul>";

    return `<li data-category="${category}">` +
        `<p>${place(finding.range)} ` +
        (unit && report.scope !== "macro"
            ? `<span class="owner">${escapeHtml(unit.name)}</span> `
            : "") +
        `<strong>${escapeHtml(finding.message)}</strong></p>` +
        (finding.advice
            ? `<p class="advice">${escapeHtml(finding.advice)}</p>`
            : "") +
        (details.length > OPEN_DETAILS
            ? `<details><summary>Места (${details.length})</summary>` +
                `${list}</details>`
            : list) +
        (finding.fix || []).map(fix =>
            `<p class="advice">Готовый вариант, ${place(fix.range)}</p>` +
            `<pre>${escapeHtml(fix.text)}</pre>`).join("") +
        (finding.extract
            ? `<button data-extract="${index}">Вынести первый блок в ` +
                "процедуру</button>"
            : "") +
        (finding.compare
            ? `<button data-compare="${index}">Сравнить</button>`
            : "") +
        "</li>";
}

function number(value: number, limit: number): string {
    return `<td class="number${limit > 0 && value > limit ? " over" : ""}">` +
        `${value}</td>`;
}

function button(command: string, title: string): string {
    return `<button data-command="${command}">${title}</button>`;
}

function place(range: IQualityRange, whole = false): string {
    const first = range.start.line + 1;
    const last = range.end.line + 1;

    return `<button class="link line" data-go="${at(range)}">` +
        (whole && last > first ? `${first}–${last}` : `стр. ${first}`) +
        "</button>";
}

function at(range: IQualityRange): string {
    return [
        range.start.line, range.start.character,
        range.end.line, range.end.character
    ].map(Number).join(",");
}

export function escapeHtml(value: string): string {
    return String(value).replace(/[&<>"']/gu, char => `&#${char.charCodeAt(0)};`);
}

const STYLE = `
body { color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); line-height: 1.5; padding: 0 20px 32px; max-width: 1000px; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; padding: 16px 0 8px; }
h1 { font-size: 1.5em; font-weight: 600; margin: 0; overflow-wrap: anywhere; flex: 1 1 200px; }
h2 { font-size: 1.15em; font-weight: 600; margin: 28px 0 8px; }
h3 { font-size: 1em; font-weight: 600; margin: 20px 0 6px; }
p { margin: 0; }
button { font: inherit; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px; padding: 3px 10px; cursor: pointer; }
button:hover { background: var(--vscode-button-secondaryHoverBackground); }
button:focus-visible, summary:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
button.link { color: var(--vscode-textLink-foreground); background: none; border: 0; padding: 0; text-align: left; overflow-wrap: anywhere; }
button.link:hover { text-decoration: underline; }
button.line { white-space: nowrap; font-variant-numeric: tabular-nums; }
.actions, .filters { display: flex; flex-wrap: wrap; gap: 6px; }
.filters button[aria-pressed="true"] { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
#stale { padding: 8px 12px; border: 1px solid var(--vscode-inputValidation-warningBorder); background: var(--vscode-inputValidation-warningBackground); color: var(--vscode-inputValidation-warningForeground, inherit); }
table { border-collapse: collapse; margin-top: 8px; width: 100%; }
table.facts { width: auto; }
th, td { padding: 4px 12px 4px 0; text-align: left; font-weight: 400; border-bottom: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); vertical-align: top; }
thead th { color: var(--vscode-descriptionForeground); }
button.sort { background: none; border: 0; padding: 0; color: inherit; text-align: left; }
th[aria-sort="descending"] button::after { content: " ↓"; }
th[aria-sort="ascending"] button::after { content: " ↑"; }
.number { font-variant-numeric: tabular-nums; }
.better { color: var(--vscode-charts-green); font-weight: 600; }
table + button { margin-top: 8px; }
pre { font-family: var(--vscode-editor-font-family); font-size: .95em; margin: 4px 0 0 12px; padding: 6px 10px; overflow-x: auto; background: var(--vscode-textCodeBlock-background); }
.over { color: var(--vscode-editorWarning-foreground); font-weight: 600; }
#units:not(.all) .clean { display: none; }
code { font-family: var(--vscode-editor-font-family); font-size: .95em; overflow-wrap: anywhere; background: none; color: inherit; }
ul { list-style: none; margin: 0; padding: 0; }
section li[data-category] { padding: 8px 0 8px 12px; margin-bottom: 8px; border-left: 3px solid var(--vscode-descriptionForeground); }
section.high li[data-category] { border-left-color: var(--vscode-editorError-foreground); }
section.medium li[data-category] { border-left-color: var(--vscode-editorWarning-foreground); }
section li button:not(.link) { margin-top: 6px; }
.owner, .advice { color: var(--vscode-descriptionForeground); }
.places { margin: 4px 0 0 12px; }
.tree .cost { display: inline-block; min-width: 3.5ch; text-align: right; margin-right: 6px; font-weight: 600; font-variant-numeric: tabular-nums; }
${Array.from({ length: 8 }, (_, depth) =>
        `.tree .depth${depth + 1} { padding-left: ${(depth + 1) * 18}px; }`
    ).join("\n")}
[hidden] { display: none !important; }
`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
const units = document.getElementById("units");
const clean = document.getElementById("clean");
const showClean = () => units && units.classList.toggle("all", !clean || clean.checked);
if (clean) clean.addEventListener("change", showClean);
showClean();
const range = value => {
    const [line, character, endLine, endCharacter] = value.split(",").map(Number);
    return { start: { line, character }, end: { line: endLine, character: endCharacter } };
};
document.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    const data = button.dataset;
    if (data.command) vscode.postMessage({ type: data.command });
    else if (data.go) vscode.postMessage({ type: "go", range: range(data.go) });
    else if (data.block) vscode.postMessage({ type: "block", range: range(data.block) });
    else if (data.extract) vscode.postMessage({ type: "extract", index: Number(data.extract) });
    else if (data.compare) vscode.postMessage({ type: "compare", index: Number(data.compare) });
    else if (data.column) sortUnits(button.parentElement, Number(data.column));
    else if ("filter" in data) filter(data.filter);
});
function sortUnits(head, column) {
    const down = head.getAttribute("aria-sort") !== "descending" && (column > 0 || head.getAttribute("aria-sort") === "ascending");
    for (const other of units.querySelectorAll("th[aria-sort]")) other.removeAttribute("aria-sort");
    head.setAttribute("aria-sort", down ? "descending" : "ascending");
    const body = units.tBodies[0];
    const value = row => row.cells[column].textContent.trim();
    [...body.rows].sort((a, b) => (down ? -1 : 1) * (column > 0
        ? Number(value(a)) - Number(value(b))
        : value(a).localeCompare(value(b), "ru"))).forEach(row => body.append(row));
}
function filter(category) {
    for (const button of document.querySelectorAll("[data-filter]")) button.setAttribute("aria-pressed", String(button.dataset.filter === category));
    for (const section of document.querySelectorAll("section")) {
        let shown = 0;
        for (const item of section.querySelectorAll("li[data-category]")) {
            item.hidden = category !== "" && item.dataset.category !== category;
            if (!item.hidden) shown++;
        }
        section.hidden = shown === 0;
    }
}
window.addEventListener("message", event => {
    if (event.data.type === "stale") document.getElementById("stale").hidden = false;
});
`;
