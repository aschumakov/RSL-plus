import type { IRslAnalyzedFile } from "../../application/projectAnalysis";
import { rangeInModule } from "../../core/documentPosition";
import { errorMessage } from "../../core/errorText";
import type { IRslProjectSettings } from "../../config/projectSettingsFile";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import { RSL_CHECK_EXIT } from "../cliOutput";
import { lazy } from "../lazyModules";
import type { RslCliCatalog } from "../../indexing/projectCatalog";
import {
    type IRslQueryArguments,
    QueryError,
    requireFiles
} from "../queryArguments";
import type { IQueryAnswer } from "../queryOutput";

/**
 * Команда quality: отчёт о качестве файлов или одного макроса.
 */

/** Отчёт о качестве кода: тот же, что показывает редактор. */
export async function quality(
    args: IRslQueryArguments,
    catalog: RslCliCatalog
): Promise<IQueryAnswer> {
    const files = [...new Set(requireFiles(args, catalog))];

    if (args.macro && files.length > 1) {
        throw new QueryError("--macro: только с одним файлом");
    }

    /* Та же проверка, что у check: её сообщения входят в отчёт. */
    const { analysis, settings } = lazy.projectCheck()
        .openProjectCheck(args.contextRoot, args.libraryPaths, catalog);
    const answers: IQueryAnswer[] = [];

    for (const file of files) {
        let checked: IRslAnalyzedFile;

        try {
            [checked] = analysis.analyze([file]);
        } catch (error) {
            throw new QueryError(
                errorMessage(error), RSL_CHECK_EXIT.unreadableFile
            );
        }

        answers.push(await qualityOfFile(
            args,
            catalog.relative(file),
            analysis.module(file),
            settings,
            checked,
            analysis.index
        ));
        analysis.release(file);
    }

    const problems = settings?.problems || [];

    if (answers.length === 1) {
        const [{ summary, lines }] = answers;

        return { summary: [...summary, ...problems], lines };
    }

    return {
        summary: ["файлов " + files.length, ...problems],
        lines: answers.flatMap(({ summary, lines }) => args.format === "text"
            ? [
                { file: "", line: 0, text: "" },
                ...summary.map(line => ({ file: "", line: 0, text: "# " + line })),
                ...lines
            ]
            : lines)
    };
}

function placeOf(
    { range, text }: { range: { start: { line: number } }; text: string }
): { line: number; text: string } {
    return { line: range.start.line + 1, text };
}

async function qualityOfFile(
    args: IRslQueryArguments,
    relative: string,
    module: IIndexedModule | undefined,
    settings: IRslProjectSettings | undefined,
    checked: IRslAnalyzedFile,
    index: WorkspaceIndex
): Promise<IQueryAnswer> {
    const same = module && args.macro
        ? lazy.codeUnits().unitsNamed(module.syntax.root, args.macro)
        : [];

    if (module && same.length > 1) {
        const lineOf = (offset: number): number =>
            rangeInModule(module, offset, offset).start.line + 1;

        throw new QueryError(
            `в ${relative} несколько «${args.macro}»: ` +
            same.map(({ name, node }) =>
                `${name} (строка ${lineOf(node.start)})`).join(", ") +
            ". Укажите полное имя"
        );
    }

    const report = module && await lazy.qualityReport().buildRslQualityReport(
        module,
        {
            index,
            unitName: args.macro,
            settings: args.hideStrings
                ? {
                    ...lazy.qualityTypes().DEFAULT_QUALITY_SETTINGS,
                    ...settings?.quality,
                    hideStrings: true
                }
                : settings?.quality,
            problems: checked.diagnostics
        }
    );

    if (!report) {
        throw new QueryError("в " + relative + " нет макроса или класса " + args.macro);
    }

    const { units, findings } = report;
    const {
        codeOfFinding, describeRslQuality, describeRslQualityUnit,
        reportSource, ruleOf, sentence
    } = lazy.qualityText();
    const count = (level: string): number =>
        findings.filter(item => !item.defect && item.level === level).length;
    const defects = findings.filter(item => item.defect).length;
    const [only] = units;
    const source = reportSource(module, report);
    const fingerprints = args.format === "text"
        ? []
        : lazy.fingerprint().fingerprintFindings(
            relative,
            module,
            findings.map(item => ({ rule: ruleOf(item), range: item.range })),
            report.limits.hideStrings
        );

    return {
        summary: [
            relative + (args.macro ? ", " + report.title : "") + ": " +
            (report.scope === "macro" && only
                ? describeRslQualityUnit(only)
                : "макросов " + units.filter(unit => unit.kind === "macro").length) +
            "; замечаний " + findings.length + (findings.length > 0
                ? ": " + (defects > 0
                    ? "ошибок и возможных ошибок " + defects + ", " : "") +
                    "важных " + count("high") + ", стоит поправить " +
                    count("medium") + ", на заметку " + count("low")
                : "")
        ],
        lines: args.format === "text"
            ? describeRslQuality(report, source)
                .map(text => ({ file: "", line: 0, text }))
            : [
                ...units.map(unit => ({
                    file: relative,
                    line: unit.range.start.line + 1,
                    endLine: unit.range.end.line + 1,
                    kind: "unit",
                    name: unit.name,
                    text: describeRslQualityUnit(unit),
                    complexity: unit.complexity,
                    nesting: unit.nesting,
                    codeLines: unit.codeLines,
                    parameters: unit.parameters
                })),
                ...findings.map((item, at) => ({
                    file: relative,
                    line: item.range.start.line + 1,
                    character: item.range.start.character + 1,
                    endLine: item.range.end.line + 1,
                    kind: "finding",
                    rule: ruleOf(item),
                    level: item.level,
                    defect: item.defect,
                    fingerprint: fingerprints[at],
                    name: item.unit === undefined
                        ? undefined
                        : units[item.unit].name,
                    text: sentence(item),
                    source: codeOfFinding(item, source),
                    details: item.details?.map(placeOf),
                    fix: item.fix?.map(placeOf)
                }))
            ]
    };
}
