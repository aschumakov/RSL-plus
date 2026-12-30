import type {
    IRslDependencyAnswer,
    IRslDependencyPathAnswer,
    IRslDependencyPathRequest,
    IRslDependencyRequest,
    IRslImportRangeAnswer,
    IRslImportRangeRequest
} from "./dependencies";
import type { IRslLibraryPageRequest } from "./libraryPage";
import type {
    IRslCurrentBlockRangeParams,
    IRslStubAnswer,
    IRslStubRequest
} from "./navigation";
import type { IRslRange } from "./position";
import type { IRslQualityAnswer, IRslQualityParams } from "./quality";
import type {
    IRslIndexDirectoryAnswer,
    IRslInspectorAnswer,
    IRslInspectorRequest,
    IRslServerStatusAnswer
} from "./serverStatus";
import type {
    IRslAppliedReplacement,
    IRslPreparedReplacement,
    IRslStructuralReplaceRequest,
    IRslStructuralSearchAnswer,
    IRslStructuralSearchRequest
} from "./structuralSearch";

/**
 * Свои запросы расширения к серверу: параметры и ответ.
 *
 * Обе стороны берут типы отсюда, поэтому расхождение в имени поля или
 * запроса — ошибка сборки, а не пустое место в интерфейсе.
 */
export interface IRslRequests {
    "getMacros": { params: void; answer: string[] };
    "rsl/currentBlockRange": {
        params: IRslCurrentBlockRangeParams;
        answer: IRslRange | null;
    };
    "rsl/dependencies": {
        params: IRslDependencyRequest;
        answer: IRslDependencyAnswer;
    };
    "rsl/dependencyPath": {
        params: IRslDependencyPathRequest;
        answer: IRslDependencyPathAnswer;
    };
    "rsl/generateStub": { params: IRslStubRequest; answer: IRslStubAnswer };
    "rsl/importRange": {
        params: IRslImportRangeRequest;
        answer: IRslImportRangeAnswer;
    };
    "rsl/indexDirectory": { params: void; answer: IRslIndexDirectoryAnswer };
    "rsl/inspect": {
        params: IRslInspectorRequest;
        answer: IRslInspectorAnswer;
    };
    "rsl/libraryPage": {
        params: IRslLibraryPageRequest;
        answer: string | null;
    };
    "rsl/quality": {
        params: IRslQualityParams;
        answer: IRslQualityAnswer | null;
    };
    "rsl/serverStatus": { params: void; answer: IRslServerStatusAnswer };
    "rsl/structuralReplace": {
        params: IRslStructuralReplaceRequest;
        answer: IRslPreparedReplacement;
    };
    "rsl/structuralReplaceApply": {
        params: { replaceId?: string };
        answer: IRslAppliedReplacement;
    };
    "rsl/structuralSearch": {
        params: IRslStructuralSearchRequest;
        answer: IRslStructuralSearchAnswer;
    };
}
