/**
 * Модули, которые грузятся, только когда нужны.
 */

/*
 * Анализ, поиск ссылок и каталог платформы грузятся, только когда нужны.
 *
 * Вместе с движком диагностики они стоили каждому запуску около полусекунды
 * — больше, чем сам ответ на def по готовому индексу.
 */
/* eslint-disable @typescript-eslint/no-require-imports */
export const lazy = {
    analysis: () => require("../analysis/projectAnalysis") as
        typeof import("../analysis/projectAnalysis"),
    referenceIndex: () => require("../analysis/referenceIndex") as
        typeof import("../analysis/referenceIndex"),
    referenceGraph: () => require("../analysis/referenceGraph") as
        typeof import("../analysis/referenceGraph"),
    relations: () => require("./relations") as typeof import("./relations"),
    graphBuilder: () => require("../analysis/referenceGraphBuilder") as
        typeof import("../analysis/referenceGraphBuilder"),
    referenceShards: () => require("../analysis/referenceShards") as
        typeof import("../analysis/referenceShards"),
    platform: () => require("../builtins/platformModuleCatalog") as
        typeof import("../builtins/platformModuleCatalog"),
    projectCheck: () => require("./projectCheck") as
        typeof import("./projectCheck"),
    qualityReport: () => require("../quality/qualityReport") as
        typeof import("../quality/qualityReport"),
    codeUnits: () => require("../analysis/codeUnits") as
        typeof import("../analysis/codeUnits"),
    qualityTypes: () => require("../quality/qualityTypes") as
        typeof import("../quality/qualityTypes"),
    fingerprint: () => require("../quality/fingerprint") as
        typeof import("../quality/fingerprint"),
    qualityText: () => require("../quality/qualityText") as
        typeof import("../quality/qualityText")
};
