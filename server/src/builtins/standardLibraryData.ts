/*
 * Встроенные процедуры, классы и константы RSL: данные.
 *
 * Готовые символы из этих данных строит defaults. Прикладные модули платформы
 * описаны отдельно: platformModuleCatalog.
 */

import { CompletionItemKind } from "vscode-languageserver";

export interface IRslBuiltinDefinition {
    name: string;
    kind: CompletionItemKind;
    typeName: string;
    signature?: string;
    summary?: string;
    insertText?: string;
    /**
     * Значение константы.
     *
     * Отдельно от signature: подпись — текст для Signature Help, а значение
     * читают Hover и Completion. Раньше значение существовало только внутри
     * подписи, и в RslSymbol не доходило вообще.
     */
    value?: string;
    /**
     * Имя базового класса — только для классов.
     *
     * Члены базового класса здесь не дублируются: цепочку обходит
     * scopeResolver, тот же самый, что и для Class (Base) пользователя.
     * Копирование состава в производный класс означало бы, что правка
     * базового класса требует правки всех производных.
     */
    base?: string;
    /** Базы, если их несколько: см. RslSymbol.baseClassNames. */
    bases?: readonly string[];
    children?: readonly IRslBuiltinDefinition[];
}

/*
 * Возвращаемый тип берётся из конца сигнатуры.
 *
 * Именно из конца, а не из первого двоеточия после закрывающей скобки:
 * двоеточия внутри сигнатуры принадлежат типам параметров, а необязательный
 * параметр может закрываться скобкой (`Date [ (day, mon, year) ]: Date`).
 *
 * Объявление стоит до каталога намеренно: const не поднимается, а массивы
 * ниже вызывают procedure() и method() уже при инициализации модуля.
 */
const TRAILING_TYPE = /:\s*(@?[\wА-Яа-яЁё]+)\s*$/u;

/**
 * Тип результата из конца готовой подписи.
 *
 * Нужен там, где подпись приходит одной строкой и разделить её при объявлении
 * нельзя: это встроенные процедуры и сгенерированные данные прикладных модулей.
 * У методов стандартных классов тип объявляется явно (см. method), и разбирать
 * его строкой не приходится.
 */
export function trailingReturnType(
    signature: string | undefined
): string | undefined {
    return signature ? TRAILING_TYPE.exec(signature)?.[1] : undefined;
}

/*
 * Каталог хранит только факты, необходимые IDE: имена, сигнатуры, типы и
 * короткие собственные описания. Текст руководства и ссылки на него сюда не
 * копируются. Массив создаётся один раз при загрузке language server.
 *
 * Одно объявление на элемент — и для процедуры, и для члена класса. Раньше
 * сигнатуры, возвращаемые типы и описания процедур лежали в трёх отдельных
 * структурах, связанных по имени в нижнем регистре: опечатка в ключе не была
 * ошибкой компиляции, а просто молча оставляла процедуру без описания или с
 * типом Variant. Возвращаемый тип теперь объявляется один раз — в конце
 * сигнатуры, где он к тому же виден в Signature Help.
 *
 * Описания — своя формулировка по существу, а не цитата руководства: одно
 * предложение о том, что элемент делает. Подробности (диапазоны, значения
 * флагов, поведение в трёхзвенной архитектуре) не переносятся — в Hover и
 * Completion они не читаются, а место занимают. Порядок и группировка
 * повторяют разделы руководства, чтобы сверка с его следующей редакцией была
 * механической.
 */
const PROCEDURE_DEFINITIONS: readonly IRslBuiltinDefinition[] = [
    /* Ввод данных с клавиатуры. */
    procedure(
        "GetInt (id [, prompt, len [, hide] ]): Bool",
        "Вводит значение Integer."
    ),
    procedure(
        "GetDouble (id [, prompt, len [, hide [, pos ] ] ]): Bool",
        "Вводит значение Double."
    ),
    procedure(
        "GetMoney (id [, prompt, len [, hide] [, pos]]): Bool",
        "Вводит значение Money."
    ),
    procedure(
        "GetNumeric (id [, prompt, len [, hide [, pos] ] ]): Bool",
        "Вводит значение Numeric."
    ),
    procedure(
        "GetString (id [, prompt, len [, hide] ]): Bool",
        "Вводит строковое значение."
    ),
    procedure(
        "GetStringR (id [, prompt, len [, hide] ]): Bool",
        "Вводит числовую строку с выравниванием вправо."
    ),
    procedure(
        "GetTime(id [, prompt [, hide ] ]): Bool",
        "Вводит значение Time."
    ),
    procedure(
        "GetDate (id [, prompt [, hide] ]): Bool",
        "Вводит значение Date."
    ),
    procedure(
        "GetTRUE (id [, prompt ]): Bool",
        "Запрашивает подтверждение и вводит Bool."
    ),

    /* Вывод и отладочная печать. */
    procedure("Print (...)", "Выводит переданные значения."),
    procedure("PrintGlobs (...)", "Выводит все глобальные переменные."),
    procedure("PrintFiles (...)", "Выводит имя, тип и файл каждого модуля."),
    procedure("PrintLn", "Выводит значения и перевод строки."),
    procedure(
        "PrintLocs (...)",
        "Выводит локальные переменные текущей процедуры."
    ),
    procedure("PrintModule (modName:String)", "Выводит тип и файл модуля."),
    procedure("PrintProps (object)", "Выводит свойства объекта."),
    procedure(
        "PrintRefs (ob: Object)",
        "Выводит объекты, ссылающиеся на заданный."
    ),
    procedure("PrintStack (...)", "Выводит стек вызова процедур."),
    procedure(
        "PrintSymModule (symbolName:String)",
        "Выводит сведения о символе и его модуле."
    ),
    procedure("Message", "Выводит строку в нижнюю строку экрана."),
    procedure("SetOutput ([ string ] [, bool ])", "Задаёт файл вывода."),
    procedure("SetColumn (integer)", "Задаёт колонку вывода отчёта."),
    procedure("FlushColumn", "Выводит буфер колонок в файл."),
    procedure("ClearColumn", "Очищает буфер печати."),
    procedure("SetDefPrec (integer)", "Задаёт число знаков после точки."),
    procedure(
        "SetOutHandler (NameMacro)",
        "Задаёт обработчик стандартного вывода."
    ),
    procedure(
        "GetPRNInfo ([escSeq:String, banner:String, " +
            "frmFeed:Bool]) : String",
        "Возвращает имя устройства печати."
    ),
    procedure(
        "SetPRNInfo (prnName: String [, escSeq: String, banner: String, " +
            "frmFeed:Bool ])",
        "Задаёт принтер и параметры печати."
    ),

    /* Преобразование типов и значений. */
    procedure("ValType (val): Integer", "Возвращает код типа значения."),
    procedure("Double (val): Double", "Преобразует значение в Double."),
    procedure("DoubleL (val): DoubleL", "Преобразует значение в DoubleL."),
    procedure("Int (val): Integer", "Преобразует значение в Integer."),
    procedure(
        "String (val {, val}): String",
        "Формирует отформатированную строку из параметров."
    ),
    procedure("Money (val): Money", "Преобразует значение в Money."),
    /* Тип в справке не описан — см. SCALAR_TYPES про BigInt. */
    procedure("BigInt (val): BigInt", "Преобразует значение в BigInt."),
    procedure(
        "MkStr (val1, val2): String",
        "Возвращает строку из символа-заполнителя."
    ),
    procedure("Floor (val): Integer", "Возвращает целую часть числа."),
    procedure(
        "Asize (val [, newsize]): Integer",
        "Возвращает размер массива или создаёт новый."
    ),
    procedure(
        "Date [ (day, mon, year) ]: Date",
        "Возвращает дату, заменяя её части."
    ),
    procedure(
        "DateSplit (date, day, mon, year)",
        "Разбирает дату на день, месяц, год."
    ),
    procedure(
        "Time [ (hour, min, sec, msec) ]: Time",
        "Возвращает время, заменяя его части."
    ),
    procedure(
        "TimeSplit (time, hour, min, sec)",
        "Разбирает время на часы, минуты, секунды."
    ),
    procedure(
        "DtTm (date, time): DateTime",
        "Собирает Dttm из даты и времени."
    ),
    procedure("DtTmSplit (d, dt, tm)", "Разбирает Dttm на дату и время."),
    procedure(
        "RubToStr (money [, rub, kop [, full ]], kol): String",
        "Записывает сумму в рублях прописью."
    ),
    procedure(
        "RubToStrAlt (money, [rub, kop, ] kol): String",
        "Записывает сумму прописью, альтернативный формат."
    ),
    procedure(
        "CurToStrAlt (money [, rub, kop ], ISO, kol): String",
        "Записывает сумму прописью по ISO-коду валюты."
    ),
    procedure(
        "MonName (mon): String",
        "Возвращает название месяца по номеру."
    ),
    procedure(
        "NumToStr (val, n1:String, n2:String, n3:String, isMan:Bool, " +
            "prec:Integer) : String",
        "Записывает число прописью с единицами измерения."
    ),
    procedure(
        "SetAutoMoneyFloor (auto:Bool):bool",
        "Управляет отбрасыванием долей копеек."
    ),
    procedure(
        "Round (val:Variant [, pos:Integer] , [round:Integer]):Money",
        "Округляет значение до заданной точности."
    ),
    procedure(
        "MakeDouble (p1:Integer, p2:Integer, p3:Integer):Double",
        "Собирает Double из трёх полей."
    ),
    procedure(
        "MakeMoney (p1:Integer, p2:Integer, p3:Integer):Money",
        "Собирает Money из трёх полей."
    ),
    procedure(
        "SplitMoney (mn:Money, p1:@Integer, p2:@Integer, p3:@Integer)",
        "Разбирает Money на три целых числа."
    ),

    /* Математические процедуры. */
    procedure("Exp (number): Double", "Вычисляет экспоненту."),
    procedure("Log (number): Double", "Вычисляет натуральный логарифм."),
    procedure(
        "Log10 (number): Double",
        "Вычисляет десятичный логарифм."
    ),
    procedure(
        "Pow (number, number): Double",
        "Возводит первое число в степень, заданную вторым."
    ),
    procedure("Sqrt (number): Double", "Вычисляет квадратный корень."),
    procedure("Abs (number): Double", "Возвращает модуль числа."),
    procedure(
        "Min (number, number): Double",
        "Возвращает минимальное из двух чисел."
    ),
    procedure(
        "Max (number, number): Double",
        "Возвращает максимальное из двух чисел."
    ),
    procedure(
        "Mod (val1:Variant, val2:Variant):Variant",
        "Возвращает остаток от деления val1 на val2."
    ),

    /* Работа со строками. */
    procedure("StrLen (string): Integer", "Возвращает длину строки."),
    procedure(
        "Index (srcStr:String, fnd:String [, startPos:Integer]):Integer",
        "Возвращает позицию подстроки."
    ),
    procedure(
        "StrBrk (string1, string2): Integer",
        "Возвращает позицию первого совпавшего символа."
    ),
    procedure(
        "StrIsNumber(str:String):Bool",
        "Проверяет, состоит ли строка из цифр."
    ),
    procedure(
        "SubStr (string, integer1 [, integer2]): String",
        "Возвращает фрагмент строки."
    ),
    procedure(
        "StrSet (string1, integer, string2): String",
        "Записывает подстроку с заданной позиции."
    ),
    procedure("Trim (string): String", "Удаляет крайние пробелы."),
    procedure(
        "StrSplit (string, array, len [, len_first] [, minseg])",
        "Разбивает строку на сегменты в массив."
    ),
    procedure(
        "StrSplit2 (source:String, len:Integer [, len_first:Integer] [, " +
            "minseg:Integer]) : TArray",
        "Разбивает строку на сегменты, возвращает TArray."
    ),
    procedure(
        "StrUpr (string [,len]): String",
        "Преобразует строку в верхний регистр."
    ),
    procedure(
        "StrLwr (string [, len]): String",
        "Преобразует строку в нижний регистр."
    ),
    procedure(
        "CodeFor (string): Integer",
        "Возвращает ASCII-код первого символа."
    ),
    procedure("StrFor (number): String", "Возвращает символ по ASCII-коду."),
    procedure(
        "StrSubst (sourse, strToFind, strToReplace): String",
        "Заменяет подстроки."
    ),
    procedure("ToOEM (string [, mode])", "Конвертирует строку из ANSI в OEM."),
    procedure(
        "ToANSI (string [, mode])",
        "Конвертирует строку из OEM в ANSI."
    ),

    /* Параметры процедур. */
    procedure(
        "GetParm (num, var)",
        "Читает фактический параметр вызывающей процедуры."
    ),
    procedure(
        "IsOutParm (num:Integer):Bool",
        "Проверяет, является ли параметр выходным."
    ),
    procedure(
        "SetParm (num, expression)",
        "Записывает фактический параметр вызывающей процедуры."
    ),
    procedure(
        "Parmcount (): Integer",
        "Возвращает количество переданных параметров."
    ),

    /* Запуск программ и меню. */
    procedure(
        "Run (prog, parm, init, finish:String)",
        "Запускает внешнюю программу."
    ),
    procedure(
        "Menu (array [, prompt] [, head] [, x] [, y] [, n])",
        "Показывает меню выбора из массива строк."
    ),
    procedure(
        "RunMenu (menuName, procName | procAddr [, lbrName])",
        "Выполняет меню из библиотеки ресурсов."
    ),

    /* Диалоговые панели. */
    procedure(
        "AddScroll (dlg:TRecHandler, data:Object [, numCol:Integer, " +
            "colArray:TArray, proc:Variant, rdOnly:Bool, focused:Bool] [, " +
            "NumBar:Integer])",
        "Создаёт область прокрутки диалоговой панели."
    ),
    procedure(
        "RunDialog (dlg:TRecHandler [, proc:Variant]):Bool",
        "Показывает диалоговое окно."
    ),
    procedure(
        "DisableValidation (dlg:Variant, id:Integer)",
        "Отключает проверку даты в поле диалога."
    ),
    procedure(
        "UpdateFields (dlg:TRecHandler [, id:Integer])",
        "Обновляет значения полей диалоговой панели."
    ),
    procedure(
        "SetFocus (dlg:TRecHandler, id:Integer)",
        "Устанавливает фокус ввода в поле."
    ),
    procedure("MsgBox (mes)", "Показывает сообщение."),
    procedure(
        "DisableFields (dlg:TRecHandler [, id:Integer])",
        "Запрещает редактирование полей диалога."
    ),
    procedure(
        "EnableFields (dlg:TRecHandler [, id:Integer])",
        "Разрешает редактирование полей диалога."
    ),
    procedure(
        "SetTimer (dlg:TRecHandler [, timeOut:Integer, set:Bool])",
        "Устанавливает таймер диалоговой панели."
    ),
    procedure(
        "MsgBoxEx (val:Variant [, flags:Integer, defInd:Integer, " +
            "title:String, statLn:String ])",
        "Показывает окно сообщения с кнопками."
    ),

    /*
     * Скроллинг.
     *
     * Процедуры модулей RslScr и rslx здесь НЕ объявляются. Руководство
     * помещает их в разделы «Макропроцедуры модуля RslScr» и «Макропроцедуры
     * модуля rslx» и требует подключить модуль командой IMPORT — значит без
     * Import этих имён не существует, и предлагать их наравне со встроенными
     * означало бы обещать то, чего в файле нет. Они описаны в
     * platform-modules/rslscr.json и platform-modules/rslx.json.
     */
    procedure(
        "GetScrollFieldValue(numfld:Integer, value:Undef):Bool",
        "Читает значение поля текущей строки скроллинга."
    ),
    procedure(
        "SetScrollFieldValue(numfld:Integer, newvalue:Undef, " +
            "[strlen:Integer]):Bool",
        "Задаёт значение поля текущей строки скроллинга."
    ),
    procedure(
        "IsScrollEditMode():Bool",
        "Проверяет режим редактирования внутри скроллинга."
    ),
    procedure(
        "Trace (...)",
        "Печатает параметры в окно трассировки отладчика."
    ),
    procedure("DebugBreak", "Передаёт управление отладчику."),

    /* Словари и структура таблиц. */
    procedure(
        "ConvertDDF (defName:String, outDir:String):Bool",
        "Конвертирует словарь def в формат ddf."
    ),
    procedure(
        "CopyTblDef (inDef:String, outDef:String, inStruct:String, " +
            "outStruct:String):Bool",
        "Копирует описание структуры таблицы между словарями."
    ),

    /* Таблицы базы данных и файлы. */
    procedure(
        "ExistFile (string [, integer]): Bool",
        "Проверяет существование таблицы или файла."
    ),
    procedure(
        "Open (fid, name:String, encode:String, fatal:Bool, " +
            "eolType:Integer) : Bool",
        "Открывает таблицу базы данных или файл."
    ),
    procedure("Close (id)", "Закрывает таблицу или файл."),
    procedure(
        "ClearStructs",
        "Освобождает из памяти структуры открытых таблиц."
    ),
    procedure(
        "Create (id [, filename] [, isTable:Bool] [, isP:Bool])",
        "Создаёт таблицу или DBF-файл по словарю."
    ),
    procedure(
        "Clone (id [, filename] [, isTable:Bool] [, isP:Bool])",
        "Создаёт или очищает таблицу по словарю."
    ),
    procedure(
        "ViewFile (id, name [, edit])",
        "Показывает текстовый файл или таблицу."
    ),
    procedure(
        "DelFile (string)",
        "Удаляет таблицу вместе с описанием в словаре."
    ),
    procedure(
        "DropTable (string)",
        "Удаляет таблицу, сохраняя описание в словаре."
    ),
    procedure("Next (id [, integer]): Bool", "Читает следующую запись."),
    procedure("Prev (id): Bool", "Читает предыдущую запись."),
    procedure("ReWind (id): Bool", "Сбрасывает позицию чтения таблицы."),
    procedure(
        "Insert (id [, string | size] [, integer] [, bool]): Bool",
        "Добавляет запись из буфера данных."
    ),
    procedure(
        "Update (id [, size] [, bool]): Bool",
        "Обновляет текущую запись из буфера данных."
    ),
    procedure("Delete (id, bool): Bool", "Удаляет текущую запись."),
    procedure("GetPos (id)", "Возвращает физическую позицию текущей записи."),
    procedure(
        "GetDirect (id [, recpos])",
        "Читает запись по физической позиции."
    ),
    procedure("GetEQ (id): Bool", "Ищет запись с равным ключом."),
    procedure("GetGT (id): Bool", "Ищет запись с большим ключом."),
    procedure("GetGE (id): Bool", "Ищет запись с не меньшим ключом."),
    procedure("GetLT (id): Bool", "Ищет запись с меньшим ключом."),
    procedure("GetLE (id): Bool", "Ищет запись с не большим ключом."),
    procedure(
        "SetRecordAddr (recId, fileId [, ind] [, offset] [, fix])",
        "Накладывает структуру на таблицу базы данных."
    ),
    procedure(
        "PackVarBuff (file [, size])",
        "Упаковывает переменную часть записи."
    ),
    procedure(
        "UnPackVarBuff (file)",
        "Распаковывает переменную часть записи."
    ),
    procedure(
        "GetRecordSize (id): Integer",
        "Возвращает размер записи в байтах."
    ),
    procedure(
        "GetVarSize (id): Integer",
        "Возвращает размер переменной части записи."
    ),
    procedure("FileName (id): String", "Возвращает имя таблицы или файла."),
    procedure(
        "NRecords (id [, par:Bool]): Integer",
        "Возвращает количество записей."
    ),
    procedure("FldNumber (id): Integer", "Возвращает количество полей."),
    procedure(
        "FldName (id, number): String",
        "Возвращает имя поля по индексу."
    ),
    procedure(
        "FldIndex (id, string): Integer",
        "Возвращает индекс поля по имени."
    ),
    procedure(
        "FldOffset (id, string | number): Integer",
        "Возвращает смещение поля в байтах."
    ),
    procedure("ClearRecord (id)", "Обнуляет буфер записи."),
    procedure(
        "SetBuff (id, addr)",
        "Задаёт адрес памяти для структуры RECORD."
    ),
    procedure(
        "Copy (id1, id2 [, flag:Integer])",
        "Копирует содержимое буфера записи."
    ),
    procedure("CopyBlob ()", "Копирует запись вместе с полем BLOB."),
    procedure(
        "KeyNum (id [, newkey])",
        "Возвращает или задаёт номер текущего ключа."
    ),
    procedure(
        "SetDelim (symbol, space)",
        "Задаёт символы-разделители строк текстового файла."
    ),
    procedure(
        "Status [ (parm) ]",
        "Возвращает код ошибки работы с таблицами."
    ),

    /* Транзакции. */
    procedure(
        "ProcessTrn (TrnType:Integer, MacroName:String, Variant [, " +
            "file1:File] [, file2:File] [, ...:File]):Bool",
        "Выполняет транзакцию."
    ),
    procedure("LoopInTrn (val)", "Управляет повтором транзакции при захвате."),
    procedure("AbortTrn()", "Прерывает транзакцию с откатом изменений."),

    /* Файлы и каталоги операционной системы. */
    procedure(
        "SelectFile (file [, mask, head], sort, term)",
        "Показывает стандартное окно выбора файла."
    ),
    procedure(
        "SelectFolder (folder [, mask, head, ] term)",
        "Показывает стандартное окно выбора каталога."
    ),
    procedure(
        "NeedFreeDB ()",
        "Требует закрыть словари при завершении программы."
    ),
    procedure("WriteBlob (file, value)", "Записывает значение в поле BLOB."),
    procedure(
        "ReadBlob (file, value)",
        "Читает очередное значение поля BLOB."
    ),
    procedure(
        "SplitFile (pathName: String [, name: String [, " +
            "ext: String ] ]): String",
        "Разбирает полное имя файла на составляющие."
    ),
    procedure(
        "MergeFile (dirName: String ,name: String [, " +
            "ext: String ]): String",
        "Собирает полное имя файла из составляющих."
    ),
    procedure(
        "FindPath (name: String [, dirList: String [, defExt: String [, " +
            "curDir: Bool ] ] ]): String",
        "Ищет файл в списке каталогов."
    ),
    procedure(
        "GetSysDir ([ ndir: Integer ]): String",
        "Возвращает списки каталогов поиска файлов."
    ),
    procedure(
        "GetIniFileValue (iniFileName:String, keyName:String):String",
        "Читает строку из файла настроек."
    ),
    procedure(
        "GetFileInfo (src:String [, dt:@Date, tm:@Time, size:@Integer, " +
            "path:@String]) : Bool",
        "Возвращает дату, время, размер и путь файла."
    ),

    /* Объекты и классы. */
    procedure(
        "ActiveX (mon:String, const=1):Object",
        "Создаёт объект ActiveX по моникеру."
    ),
    procedure(
        "ClrObj (asName:String, className:String):Object",
        "Создаёт объект CLR-класса className из сборки asName."
    ),
    procedure(
        "WeakRef (obj:Object):Object",
        "Возвращает слабую ссылку на объект: она не продлевает его жизнь."
    ),
    procedure(
        "ClassKind (obj:Object [, mask:Integer]):Integer",
        "Определяет вид объекта."
    ),
    procedure("GenClassName (obj): String", "Возвращает имя класса объекта."),
    procedure(
        "GenAttach (id, methodName, macroName | macroAddr)",
        "Заменяет метод объекта макропроцедурой."
    ),
    procedure(
        "GenObject (className [ , parm1, parm2, ...]): Object",
        "Создаёт объект по имени класса."
    ),
    procedure(
        "GenRun (ob, methodName [, par1, par2, ...])",
        "Вызывает метод объекта по имени."
    ),
    procedure(
        "GenSetProp (ob, propName, val)",
        "Задаёт значение свойства объекта."
    ),
    procedure(
        "GenGetProp (ob, propName)",
        "Возвращает значение свойства объекта."
    ),
    procedure(
        "GetObjProps (obj:Object, [CaseSensitive:Bool]):TArray",
        "Возвращает массив имён свойств объекта."
    ),
    procedure(
        "GetObjMethods (obj:Object, [CaseSensitive:Bool]):TArray",
        "Возвращает массив имён методов объекта."
    ),
    procedure(
        "IsEqClass (className, obj): Bool",
        "Проверяет принадлежность объекта классу."
    ),
    procedure(
        "GenPropID (obj, propName)",
        "Возвращает индекс свойства объекта."
    ),
    procedure(
        "R2M (obj:Object, name:String) : MethodRef",
        "Возвращает ссылку на метод объекта."
    ),
    procedure(
        "CallR2M (oPtr:MethodRef [, par1, par2,...]) : Variant",
        "Вызывает метод по ссылке MethodRef."
    ),
    procedure(
        "GenNumProps (obj:Object) : Integer",
        "Возвращает количество свойств объекта."
    ),
    procedure(
        "ClrRmtOnRelease (proxy:Object) : Bool",
        "Удаляет удалённый объект вместе с прокси."
    ),
    procedure(
        "GetNamedChanel (name:String) : Object",
        "Возвращает коммуникационный канал по имени."
    ),

    /* Индикаторы выполнения. */
    procedure(
        "InitProgress (maxRecord:Integer [, msg:String, head:String])",
        "Показывает индикатор выполнения цикла."
    ),
    procedure("UseProgress (record)", "Обновляет индикатор выполнения."),
    procedure("RemProgress", "Убирает индикатор выполнения с экрана."),
    procedure(
        "BegAction ([tm:Integer, text:String, canClose:Bool])",
        "Показывает асинхронный индикатор занятости."
    ),
    procedure(
        "changeAction (text:String)",
        "Изменяет текст, выводимый на асинхронном индикаторе."
    ),
    procedure(
        "EndAction (tm:Integer)",
        "Убирает асинхронный индикатор занятости."
    ),

    /* Среда выполнения и разное. */
    procedure(
        "CheckBits (n1:Integer, n2:Integer):Integer",
        "Возвращает побитовое И двух чисел."
    ),
    procedure(
        "DateShift (inData:Date [, nDay:Integer] [, nMon:Integer] [, " +
            "nYear:Integer]):Date",
        "Смещает дату на дни, месяцы, годы."
    ),

    /* Выполнение кода и модули. */
    procedure(
        "ExecMacro (string,.....): Variant",
        "Вызывает макропроцедуру по имени."
    ),
    procedure(
        "ExecMacro2 (string, .....): Variant",
        "Вызывает макропроцедуру и возвращает её результат."
    ),
    procedure(
        "ExecMacroFile (Module [, ProcName [, Parm1,Parm2, " +
            "...] ]): Variant",
        "Вызывает макропроцедуру из файла."
    ),
    procedure(
        "ExecMacroModule (codeStr:String [, macroName, par1, par2, " +
            "...]): Variant",
        "Выполняет код RSL-модуля из строки."
    ),
    procedure(
        "ReplaceMacro (string1, [ string2 ])",
        "Перенаправляет вызовы процедуры на другую."
    ),
    procedure("ExecExp (string): Variant", "Вычисляет выражение из строки."),
    procedure(
        "GCollect (ncol:@Integer):Integer",
        "Освобождает объекты без ссылок."
    ),
    procedure(
        "GetCallStack (): TArray",
        "Возвращает названия процедур текущего стека."
    ),
    procedure(
        "GetEnv (string): String",
        "Возвращает значение переменной среды."
    ),
    procedure(
        "GetMemAddrFrom (obj:Variant):MemAddr",
        "Возвращает адрес буфера объекта."
    ),
    procedure(
        "GetUIMode () : Integer",
        "Возвращает тип пользовательского интерфейса."
    ),
    procedure(
        "InstLoadModule (moduleName:String):Bool",
        "Динамически загружает RSL-модуль."
    ),
    procedure(
        "IsWeakRef (obj:Object):Bool",
        "Проверяет, является ли ссылка слабой."
    ),

    /* Потоки байтов. */
    procedure(
        "WriteByte (stream:Object, byte:Integer):Bool",
        "Записывает байт в поток IRsStream."
    ),
    procedure(
        "ReadByte (stream:Object, byte:@Integer):Bool",
        "Читает байт из потока IRsStream."
    ),

    /* Ошибки и завершение работы. */
    procedure(
        "RunError ([ mes:String] [, userObj:Variant])",
        "Повторно генерирует текущую ошибку."
    ),
    procedure(
        "Exit ([code:Integer] [, mes:String])",
        "Прекращает выполнение макропрограммы."
    ),
    procedure(
        "SetExitFlag (code:Integer)",
        "Задаёт режим просмотра результата без выхода."
    ),
    procedure("MemSize()", "Возвращает объём свободной памяти."),
    procedure("Version()", "Возвращает номер версии RSL."),
    procedure(
        "CurrentLine ([ line ])",
        "Возвращает или задаёт номер строки вывода."
    ),
    procedure("UserNumber ()", "Возвращает номер пользователя в сети."),
    procedure("Random ([ integer ]): Integer", "Возвращает случайное число."),
    procedure(
        "SetDefMoneyPrec (newVal:Integer):Integer",
        "Задаёт число знаков после запятой для Money."
    ),
    procedure(
        "ShowDictError (show:Bool):Bool",
        "Управляет выводом сообщений о несоответствии словаря."
    ),
    procedure(
        "ShowRSCOMError (obj:TRsComErr)",
        "Показывает ошибки RSCOM в диалоговом окне."
    ),
    procedure(
        "StartProg (fileName:String [, cmdLine:String ] [, " +
            "detached:Bool]):Integer",
        "Запускает приложение на терминале или сервере."
    ),
    procedure(
        "StrongRef (par:Object):Object",
        "Возвращает сильную ссылку на объект."
    ),
    procedure(
        "SysGetProperty (key:String):String",
        "Возвращает значение глобального свойства."
    ),
    procedure(
        "SysPutProperty (key:String, val:String):Bool",
        "Задаёт значение глобального свойства."
    ),
    procedure(
        "System (Number:Integer, CodeFor:Integer|Type:String [, " +
            "CmdArgs:String])",
        "Запускает системный модуль подсистемы."
    ),
    procedure(
        "IsStandAlone",
        "Определяет двухуровневый режим работы приложения."
    ),
    procedure(
        "TestEvent ([pause])",
        "Возвращает код нажатой клавиши или ноль."
    ),
    procedure(
        "AddEvent (key:Integer)",
        "Добавляет клавиатурное сообщение в очередь."
    ),
    procedure("IsGUI: Bool", "Проверяет графическую среду выполнения."),
    procedure(
        "ErrPrint (...)",
        "Печатает параметры в стандартный поток ошибок."
    ),
    procedure(
        "ErrBox (str:TArray [, caption:String, flags:Integer]) : Integer",
        "Показывает диалоговое окно со списком строк."
    ),
    procedure(
        "ModuleFileName ([moduleName:String] [, " +
            "moduleType:@Integer]):String",
        "Возвращает имя файла модуля."
    ),
    procedure(
        "ModuleName ([symbolName:string]):string",
        "Возвращает имя модуля, где объявлен символ."
    ),
    procedure("CmdArgs : String", "Возвращает параметры командной строки."),
    procedure("GetUserName : String", "Возвращает имя текущего пользователя."),
    procedure("IsSQL : Bool", "Проверяет SQL-версию RSL."),
    procedure("UnderRCWHost : Bool", "Проверяет исполнение модулем RCWHost."),
    procedure(
        "GetLocaleInfo (id:Integer, code:Integer [, " +
            "isLocal:Bool]) : String",
        "Возвращает региональную настройку."
    ),
    procedure(
        "GetLangId (id:Integer [, isLocal:Bool]) : Integer",
        "Возвращает идентификатор языка."
    ),
    procedure(
        "ZeroValue (valtp:Integer):Variant",
        "Возвращает нулевое значение для кода типа."
    ),
    procedure(
        "StartShellProgram (fileName:Char):Integer",
        "Открывает файл зарегистрированным в ОС приложением."
    ),
];

const CLASS_DEFINITIONS: readonly IRslBuiltinDefinition[] = [
    classDef("TArray", "Динамический массив RSL.", [
        property("Size", "Integer", "Размер массива."),
        property("MarshalByVal", "Bool", "Режим передачи массива."),
        method(
            "Value",
            "(index: Integer)",
            "Variant",
            "Значение элемента по индексу."
        ),
        method(
            "Sort",
            "(callback, data)",
            "Bool",
            "Сортирует элементы массива."
        )
    ]),
    classDef("TRslError", "Информация об ошибке RSL.", [
        property("Code", "Integer", "Код ошибки."),
        property("Message", "String", "Текст ошибки."),
        property("Module", "String", "Имя модуля."),
        property("Line", "Integer", "Номер строки."),
        property("AxCode", "Integer", "Код ошибки ActiveX."),
        property("AxMes", "String", "Текст ошибки ActiveX."),
        property("err", "Object", "Пользовательская ошибка.")
    ]),
    classDef("TBFile", "Таблица или файл базы данных.", [
        method("AddFilter", "(cond: String)", "Bool", "Добавляет фильтр."),
        method("DropFilter", "()", "Bool", "Удаляет фильтр."),
        method("GetFldInfo", "()", "TArray", "Возвращает сведения о полях."),
        method("GetKeyInfo", "()", "TArray", "Возвращает сведения о ключах."),
        method("Clear", "()", "Bool", "Очищает буфер записи."),
        method("Delete", "([flag: Bool])", "Bool", "Удаляет текущую запись."),
        method(
            "GetDirect",
            "([recpos: Integer])",
            "Bool",
            "Читает запись по позиции."
        ),
        method("GetPos", "()", "Integer", "Возвращает позицию записи."),
        method("GetEQ", "()", "Bool", "Ищет запись с равным ключом."),
        method("GetGE", "()", "Bool", "Ищет запись с не меньшим ключом."),
        method("GetGT", "()", "Bool", "Ищет запись с большим ключом."),
        method("GetLE", "()", "Bool", "Ищет запись с не большим ключом."),
        method("GetLT", "()", "Bool", "Ищет запись с меньшим ключом."),
        method("Insert", "(...)", "Bool", "Добавляет запись."),
        method("Next", "()", "Bool", "Переходит к следующей записи."),
        method("Prev", "()", "Bool", "Переходит к предыдущей записи."),
        method("Rewind", "()", "Bool", "Сбрасывает позицию чтения."),
        method("Update", "(...)", "Bool", "Обновляет текущую запись."),
        method("ReadBlob", "(value)", "Bool", "Читает BLOB."),
        method("WriteBlob", "(value)", "Bool", "Записывает BLOB."),
        method("SetRecordAddr", "(...)", "Bool", "Связывает буфер записи."),
        method(
            "PackVarBuff",
            "([size: Integer])",
            "Bool",
            "Упаковывает переменный буфер."
        ),
        method(
            "UnPackVarBuff",
            "()",
            "Bool",
            "Распаковывает переменный буфер."
        ),
        /*
         * Свойство по умолчанию: имя можно не писать.
         *
         * Руководство: «Объекты класса Tbfile имеют свойство по
         * умолчанию item. Параметр этого свойства указывает имя поля
         * или номер поля записи таблицы в соответствии со структурой,
         * описанной во внутреннем словаре». То есть `bf.Item("t_sum")`
         * и `bf.("t_sum")` — одно и то же.
         */
        property("Item", "Variant",
            "Поле записи по имени или номеру: свойство по умолчанию."),
        property("Rec", "Record", "Текущая запись."),
        property("KeyNum", "Integer", "Номер текущего ключа."),
        property("NRecords", "Integer", "Количество записей."),
        property("FileName", "String", "Имя файла."),
        property("RecSize", "Integer", "Размер записи."),
        property("VarSize", "Integer", "Размер переменной части.")
    ]),
    classDef(
        "TRecHandler",
        "Структура записи как объект — альтернатива RECORD.",
        [
            property("Rec", "Record", "Связанная запись."),
            method(
                "item",
                "(field: String)",
                "Variant",
                "Значение поля структуры по имени."
            ),
            method(
                "SetRecordAddr",
                "(file, ind, offs, isFix)",
                "Bool",
                "Связывает структуру с буфером записи файла."
            )
        ]
    ),
    classDef(
        "TVarRecord",
        "Запись с переменной частью ограниченной длины.",
        [
            property(
                "varPart",
                "TRecHandler",
                "Переменная часть; доступна после setVarPartFormat."
            ),
            method(
                "setVarPartFormat",
                "(structName: String, [dicName: String])",
                "Bool",
                "Задаёт формат переменной части из словаря."
            )
        ],
        "TRecHandler"
    ),
    classDef("TStream", "Двоичный поток файла или RSCOM-объекта.", [
        property("Name", "String", "Имя файла потока либо null."),
        property("Stream", "Object", "RSCOM-объект с интерфейсом IRsStream."),
        method(
            "Write",
            "(from, [type: Integer], [size: Integer], [decPoint: Integer])",
            "Bool",
            "Записывает в поток значение заданного типа."
        ),
        method(
            "Read",
            "(out, [type: Integer], [size: Integer], [decPoint: Integer])",
            "Bool",
            "Читает из потока значение заданного типа."
        ),
        method(
            "Write2",
            "(from: Object)",
            "Bool",
            "Записывает в поток структуру записи."
        ),
        method(
            "Read2",
            "(to: Object)",
            "Bool",
            "Читает из потока структуру записи."
        ),
        method(
            "WriteVal",
            "(from)",
            "Bool",
            "Записывает значение вместе с его типом."
        ),
        method(
            "ReadVal",
            "(to)",
            "Bool",
            "Читает значение, сохранённое WriteVal."
        ),
        method(
            "Copy",
            "(from: Object, [numBytes: Integer])",
            "Bool",
            "Копирует данные из другого потока."
        ),
        method(
            "SetPos",
            "(pos: Integer, [from: Integer])",
            "Bool",
            "Устанавливает позицию в потоке."
        ),
        method(
            "GetPos",
            "()",
            "Integer",
            "Возвращает позицию от начала потока."
        ),
        method(
            "SetSize",
            "(size: Integer)",
            "Bool",
            "Устанавливает размер потока."
        ),
        method("GetSize", "()", "Integer", "Возвращает размер потока."),
        method(
            "Flush",
            "()",
            "Bool",
            "Сбрасывает несохранённые изменения на диск."
        )
    ]),
    classDef("TStreamDoc", "Текстовый поток строк с признаком конца строки.", [
        property("Name", "String", "Имя файла потока либо null."),
        property("Stream", "Object", "RSCOM-объект с интерфейсом IRsStream."),
        property("Str", "String", "Строка, прочитанная последним ReadLine."),
        method(
            "WriteLine",
            "(value: String)",
            "Bool",
            "Записывает строку и признак конца строки."
        ),
        method(
            "ReadLine",
            "(result: @String)",
            "Bool",
            "Читает строку без признака конца строки."
        ),
        method(
            "WriteVal",
            "(from)",
            "Bool",
            "Записывает значение вместе с его типом."
        ),
        method(
            "ReadVal",
            "(to)",
            "Bool",
            "Читает значение, сохранённое WriteVal."
        ),
        method(
            "Flush",
            "()",
            "Bool",
            "Сбрасывает несохранённые изменения на диск."
        )
    ]),
    classDef("TRslEvHandler", "Обработчик событий ActiveX-объектов.", [
        property("EvSource", "Object", "Коллекция объектов — источников событий."),
        property("TypeLib", "Object", "Файл библиотеки типов источников."),
        method(
            "SetHandler",
            "(pref, proc, id)",
            "Bool",
            "Связывает событие с процедурой обработки."
        ),
        method(
            "RemHandler",
            "(pref, id)",
            "Bool",
            "Разрывает связь события и обработчика."
        ),
        method(
            "Raise",
            "(...)",
            "Bool",
            "Возбуждает событие объекта Object RSL."
        )
    ]),
    classDef("RslTimer", "Таймеры для вызова обработчиков по интервалу.", [
        method(
            "SetTimer",
            "(timeout: Integer, id: Integer, handler, [isSys: Bool])",
            "Bool",
            "Устанавливает таймер с заданным интервалом."
        ),
        method(
            "RemTimer",
            "(id: Integer)",
            "Bool",
            "Удаляет таймер по идентификатору."
        )
    ]),
    classDef("TRepForm", "Отчёт по текстовому шаблону форм.", [
        method(
            "Value",
            "(nameOrId)",
            "Variant",
            "Значение поля по имени или номеру."
        ),
        method("Index", "(name: String)", "Integer", "Номер поля по имени."),
        method(
            "Field",
            "(nameOrId)",
            "TPattFieldR",
            "Поле по имени или номеру."
        ),
        /*
         * Вывод отчёта. Справка: «Если параметр outObj не задан, то метод
         * выводит шаблон формы с заполненными полями в стандартный
         * выходной поток. Если требуется, чтобы формы выводились
         * каким-либо иным способом, то следует создать класс выходного
         * объекта и передать объект этого класса в качестве параметра
         * outObj методу Write».
         *
         * newLine и writeFields здесь не значатся намеренно: это
         * требования к классу ВЫХОДНОГО объекта, который пишет
         * пользователь, а не члены самого отчёта. В каталоге они стояли
         * у TRepForm по ошибке.
         */
        method(
            "Write",
            "([outObj: Object])",
            "Bool",
            "Выводит формы в стандартный поток или в объект outObj."
        ),
        /* Справка метод не описывает; в коде им берут текст отчёта. */
        method(
            "toString",
            "()",
            "String",
            "Возвращает отчёт в виде текста."
        )
    ]),
    classDef("TPattFieldR", "Поле формы отчёта из файла шаблона.", [
        property("Name", "String", "Имя поля."),
        property("Value", "Variant", "Значение, связанное с полем."),
        property("Attr", "Integer", "Выравнивание: влево, вправо, по центру.")
    ]),
    classDef(
        "ToolsDataAdapter",
        "Произвольный источник данных для RunScroll.",
        [
            method(
                "setCurrentRecord",
                "(rec: TRecHandler)",
                "Bool",
                "Задаёт объект с текущей записью набора."
            ),
            method(
                "getColumnsInfo",
                "()",
                "TArray",
                "Визуальные атрибуты колонок."
            ),
            method(
                "getLastStatus",
                "()",
                "Integer",
                "Код последней ошибки источника."
            ),
            method(
                "getFileName",
                "()",
                "String",
                "Имя файла источника данных."
            ),
            method("moveFirst", "()", "Bool", "Переходит к первой записи."),
            method("moveLast", "()", "Bool", "Переходит к последней записи."),
            method("moveNext", "()", "Bool", "Переходит к следующей записи."),
            method("movePrev", "()", "Bool", "Переходит к предыдущей записи."),
            method("moveToBookmark", "(bmk)", "Bool", "Переходит к закладке."),
            method("getBookmark", "()", "Variant", "Закладка текущей записи."),
            /*
             * Три операции набора данных у самого адаптера.
             *
             * Руководство перечисляет только переопределяемые
             * RecordInsert, RecordUpdate и RecordDelete, а зовут в коде
             * AddNew, Update и Delete: `rSet.AddNew(); rSet.Update();`
             * в custom/index2.mac. Своих объявлений у них нет ни в
             * одном из 26 файлов корпуса, которые наследуют
             * ToolsDataAdapter, — значит они базовые.
             */
            method("AddNew", "()", "Bool",
                "Начинает вставку новой записи."),
            method("Update", "()", "Bool",
                "Сохраняет изменения текущей записи."),
            method("Delete", "()", "Bool",
                "Удаляет текущую запись."),
            method(
                "RecordInsert",
                "()",
                "Bool",
                "Вставляет запись в источник."
            ),
            method(
                "RecordUpdate",
                "()",
                "Bool",
                "Обновляет запись в источнике."
            ),
            method(
                "RecordDelete",
                "()",
                "Bool",
                "Удаляет запись из источника."
            ),
            method(
                "AddColumn",
                "(name, head, width, kind, dec)",
                "Bool",
                "Добавляет колонку в описание набора."
            ),
            method("prepareColumns", "()", "Bool", "Готовит описание колонок."),
            method(
                "initCurRecord",
                "()",
                "Bool",
                "Инициализирует текущую запись."
            ),
            method(
                "initAdapter",
                "()",
                "Bool",
                "Инициализирует источник данных."
            )
        ]
    ),
    classDef("TRslChanel", "Канал связи с сервером приложений RSCOM.", [
        property("Name", "String", "Имя канала; повторное имя переиспользуется."),
        property("Protocol", "String", "Протокол соединения."),
        property("Server", "String", "Имя сервера приложений."),
        property("KeyPath", "String", "Путь к ключу соединения."),
        property("PipeName", "String", "Имя именованного канала."),
        property("Ip", "String", "IP-адрес сервера."),
        property("Spx", "String", "Адрес SPX."),
        property("NBPref", "String", "Префикс NetBIOS."),
        property("Lana", "Integer", "Номер адаптера NetBIOS."),
        property("Port", "Integer", "Порт сервера."),
        property("TermNumber", "Integer", "Номер терминала."),
        property("User", "String", "Имя пользователя."),
        property("Domain", "String", "Домен пользователя."),
        property("Password", "String", "Пароль пользователя."),
        property("HostApp", "String", "Имя приложения-хоста."),
        method("Connect", "()", "Bool", "Соединяется с сервером приложений."),
        method(
            "LoadConfig",
            "(iniFile: String)",
            "Bool",
            "Загружает параметры соединения из ini-файла."
        )
    ]),
    classDef(
        "TRcwSite",
        "Обработчик интерактивных сообщений от RcwHost.",
        []
    ),
    classDef("TRsAxServer", "Сервер создания ActiveX-объектов.", [
        method(
            "CreateComObject",
            "(progID: String, [useActive: Bool], [evId])",
            "Object",
            "Создаёт ActiveX-объект по программному идентификатору."
        )
    ]),
    classDef("TRcwHost", "Экземпляр интерпретатора RSL через RSCOM.", [
        property("Version", "String", "Номер версии модуля."),
        property("SQLMode", "Bool", "Модуль является SQL-модулем."),
        method(
            "AttachSite",
            "(site: TRcwSite)",
            "Bool",
            "Устанавливает объект обработки сообщений."
        ),
        method("DetachSite", "()", "Bool", "Удаляет ранее установленный сайт."),
        method(
            "AddModule",
            "(moduleName: String)",
            "Bool",
            "Загружает RSL-модуль в интерпретатор."
        ),
        method("Execute", "()", "Bool", "Исполняет загруженные модули."),
        method(
            "Stop",
            "()",
            "Bool",
            "Деинициализирует экземпляр интерпретатора."
        ),
        method(
            "TestExist",
            "(moduleName: String)",
            "Bool",
            "Проверяет, загружен ли модуль в память."
        ),
        method(
            "Call",
            "(methodName: String, par1, par2, ...)",
            "Variant",
            "Вызывает процедуру, конструктор или читает переменную."
        )
    ]),
    classDef("TClrHost", "Хост .NET: создание объектов из сборок.", [
        method(
            "CreateCLRObject",
            "(assembly: String, className: String)",
            "Object",
            "Создаёт объект класса .NET из сборки."
        )
    ]),
    classDef(
        "TJavaHost",
        "Доступ к Java-машине через RSCOM.",
        []
    ),
    classDef("TJavaObj", "Объект Java, полученный от TJavaHost.", [])
];

/*
 * Константы интерактивного режима: сообщения диалога, коды возврата обработчика
 * и параметры окна сообщения.
 *
 * Числовых значений здесь нет намеренно: руководство их не приводит ни в разделе
 * «Поддержка интерактивного режима», ни в описании MsgBoxEx. Придумать их можно
 * было бы по аналогии с Turbo Vision, откуда конструкция происходит, но
 * подставить в подсказку неподтверждённое число хуже, чем не подставить ничего:
 * пользователь сравнит его с полученным от системы и получит неверный ответ.
 * Поэтому у констант есть тип и описание, а значение появится, когда найдётся
 * источник, который его называет.
 */
const DIALOG_MESSAGE_CONSTANTS: readonly IRslBuiltinDefinition[] = [
    constant(
        "DLG_PREINIT",
        "Первое сообщение: панель создана, но не отображена. При его " +
            "обработке создаётся область прокрутки процедурой AddScroll."
    ),
    constant(
        "DLG_INIT",
        "Панель готова к отображению: можно выполнить инициализацию и " +
            "установить фокус ввода процедурой SetFocus."
    ),
    constant("DLG_INREC", "Фокус ввода установлен в текущее поле."),
    constant("DLG_OUTREC", "Фокус ввода переносится из текущего поля."),
    constant("DLG_REMFOCUS", "Фокус ввода вот-вот уйдёт из поля обработчика."),
    constant(
        "DLG_SETFOCUS",
        "Фокус ввода вот-вот будет установлен в текущее поле."
    ),
    constant("DLG_KEY", "Пользователь нажал клавишу на клавиатуре."),
    constant("DLG_BUTTON", "Пользователь щёлкнул мышью на экранной кнопке."),
    constant("DLG_MOUSE", "Пользователь работает мышью."),
    constant(
        "DLG_TIMER",
        "Истёк интервал, установленный последним вызовом SetTimer."
    ),
    constant(
        "DLG_SAVE",
        "Запрос на выход из диалога с сохранением внесённых изменений."
    ),
    constant(
        "DLG_DESTROY",
        "Окно вот-вот будет удалено с экрана; в параметре key передаётся " +
            "статус завершения: 0 — без сохранения, 1 — с сохранением."
    ),
    constant(
        "DLG_INLOOP",
        "Вход панели или области прокрутки в цикл выборки сообщений."
    ),
    constant(
        "DLG_OUTLOOP",
        "Выход панели или области прокрутки из цикла выборки сообщений."
    ),
    constant(
        "DLG_SWITCH",
        "Переключение между скроллингом и панелью; обработчик может вернуть " +
            "CM_IGNORE и отменить переключение."
    ),
    constant(
        "DLG_MSELSTART",
        "Начало обработки выделенных записей; GetMultiCount возвращает их " +
            "количество."
    ),
    constant("DLG_MSEL", "Очередная выделенная запись стала текущей."),
    constant("DLG_MSELEND", "Обработка выделенных записей завершена.")
];

const DIALOG_RESULT_CONSTANTS: readonly IRslBuiltinDefinition[] = [
    constant(
        "CM_DEFAULT",
        "Выполнить действия по умолчанию. Возвращается обработчиком, который " +
            "сообщение не обрабатывает."
    ),
    constant(
        "CM_CANCEL",
        "Завершить работу с диалоговым окном без сохранения изменений; для " +
            "DLG_OUTREC и DLG_REMFOCUS — запретить перенос фокуса."
    ),
    constant(
        "CM_SAVE",
        "Завершить работу с диалоговым окном и сохранить изменения."
    ),
    constant(
        "CM_IGNORE",
        "Игнорировать нажатие клавиши или кнопки; при DLG_INIT — запретить " +
            "автоматическую установку фокуса ввода."
    ),
    constant(
        "CM_INSERT",
        "Вставить новую запись в область прокрутки, встроенную в диалоговую " +
            "панель, где клавиша [F9] занята выходом с сохранением."
    ),
    constant(
        "CM_SELECT",
        "Закрыть окно прокрутки, запущенное процедурой RunScroll, с выбором " +
            "текущей записи."
    ),
    constant(
        "CM_UPDATE_ADDSCROLL",
        "Обновить скроллинг, добавленный процедурой AddScroll."
    ),
    constant(
        "CM_MSEL_CONT_CLEAR",
        "Продолжить обработку выделенных записей, сняв выделение с текущей."
    ),
    constant(
        "CM_MSEL_STOP_KEEP",
        "Прервать обработку выделенных записей, сохранив выделение текущей."
    ),
    constant(
        "CM_MSEL_STOP_CLEAR",
        "Прервать обработку выделенных записей, сняв выделение с текущей."
    ),
    constant(
        "CM_MSEL_STOP_CLEARALL",
        "Прервать обработку выделенных записей и снять выделение со всех."
    )
];

const MESSAGE_BOX_CONSTANTS: readonly IRslBuiltinDefinition[] = [
    constant("MB_OK", "Кнопка «ОК» в окне сообщения."),
    constant("MB_YES", "Кнопка «Да» в окне сообщения."),
    constant("MB_NO", "Кнопка «Нет» в окне сообщения."),
    constant("MB_CANCEL", "Кнопка «Отмена» в окне сообщения."),
    constant(
        "MB_ERROR",
        "Цвет фона окна сообщения, применяемый для сообщений об ошибках."
    ),
    constant("IND_OK", "Кнопка «ОК» выбрана по умолчанию или нажата."),
    constant("IND_YES", "Кнопка «Да» выбрана по умолчанию или нажата."),
    constant("IND_NO", "Кнопка «Нет» выбрана по умолчанию или нажата."),
    constant("IND_CANCEL", "Кнопка «Отмена» выбрана по умолчанию или нажата."),
    constant("IND_ERROR", "Код ошибки выполнения процедуры MsgBoxEx.")
];

/**
 * Константы работы с источником данных ODBC (классы Rsd*).
 *
 * В справке они описаны не в разделе констант, а внутри описаний классов —
 * направление параметра у AddParam и свойства Direction, вид содержимого
 * cmdText, местоположение и тип курсора, версия значения у AddUserCmdParam,
 * направление перехода у Move. Каталог их не знал, и написанное по
 * документации RSDBP_OUT попадало в Problems как необъявленное имя.
 */
const RSD_CONSTANTS: readonly IRslBuiltinDefinition[] = [
    constant(
        "RSDBP_IN",
        "Входящий параметр: характеристика параметра команды RsdCommand."
    ),
    constant(
        "RSDBP_OUT",
        "Параметр может использоваться для возвращения значения. В параметре " +
            "val метода AddParam при этом задаётся тип возвращаемого " +
            "значения — одна из констант V_*."
    ),
    constant(
        "RSDBP_IN_OUT",
        "Параметр может использоваться и как входящий, и для возвращения " +
            "значения. Максимальная длина возвращаемой строки — 74 символа, " +
            "если в параметре val не указана строка большей длины."
    ),
    constant(
        "RSDBP_RETVAL",
        "Параметр используется для возвращения значения хранимой процедуры, " +
            "указанной в SQL-запросе."
    ),
    constant(
        "RsdCmdText",
        "В параметре cmdText передаётся текст SQL-запроса."
    ),
    constant(
        "RsdCmdTable",
        "В параметре cmdText передаётся имя таблицы базы данных."
    ),
    constant(
        "RsdCmdStoredProc",
        "В параметре cmdText передаётся имя хранимой процедуры."
    ),
    constant("RSDVAL_SERVER", "Курсор создаётся на сервере."),
    constant(
        "RSDVAL_CLIENT",
        "Курсор создаётся в памяти клиентского приложения."
    ),
    constant(
        "RSDVAL_CLIENT_IF_NEEDED",
        "Если сервер поддерживает серверные курсоры, курсор создаётся на " +
            "сервере, иначе — в памяти клиентского приложения."
    ),
    constant(
        "RSDVAL_STATIC",
        "Статический курсор: данные, полученные при выполнении команды, " +
            "загружаются в область памяти целиком."
    ),
    constant(
        "RSDVAL_DYNAMIC",
        "Динамический курсор: данные загружаются постранично, размер " +
            "страницы задаёт свойство BlockSize. Рекомендуется при работе с " +
            "большими объёмами данных."
    ),
    constant(
        "RSDVAL_FORWARD_ONLY",
        "Курсор удерживает только одну запись и поддерживает перемещение " +
            "вперёд по набору данных: для простого чтения без изменений."
    ),
    constant(
        "RSDVAL_KEYSET_DRIVEN",
        "Разновидность динамического курсора MS SQL-сервера: сохраняет ключ " +
            "набора данных и перемещается по нему динамически."
    ),
    constant("RSDRVER_OLDVAL", "Версия записи до изменения."),
    constant("RSDRVER_NEWVAL", "Версия записи после изменения."),
    constant(
        "RSDRVER_CHANGE",
        "Версия изменённой записи; используется только для свойства " +
            "UpdateCommand."
    ),
    constant(
        "RELATIVE",
        "Переход на numRec элементов относительно текущего элемента набора."
    ),
    constant(
        "ABSOLUTE",
        "Переход на numRec элементов относительно начала набора данных."
    ),
    constant(
        "BOOKMARK",
        "Переход к закладке, заданной в параметре numRec."
    )
];

/*
 * Стандартное свойство RSL-классов.
 *
 * Справка: «Особенностью использования RSL-классов, унаследованных
 * от внешних классов, является невозможность обращения напрямую к
 * методам родительского класса после того, как в дочернем классе
 * эти методы были переопределены. Для этих целей служит стандартное
 * свойство RSL-классов _extObj, возвращающее ссылку на внешний
 * объект».
 *
 * Пишется оно голым именем внутри класса — `return
 * _extObj.GetDirect(pos)`, — поэтому и записано именем, а не членом
 * каждого класса: разрешение имён ищет его там же, где `this`.
 */
const CLASS_VALUES: readonly IRslBuiltinDefinition[] = [
    {
        name: "_extObj",
        kind: CompletionItemKind.Variable,
        typeName: "Object",
        summary: "Ссылка на внешний объект: через неё вызывают " +
            "методы базового класса, переопределённые в дочернем."
    }
];

/*
 * Символические значения языка.
 *
 * Тип у них не числовой: это сами значения, а не коды. NULL язык знает и как
 * литерал — здесь у него появляется описание для Hover и подсказки; NullVal и
 * OptVal каталогу не были известны вовсе, и написанное по документации имя
 * попадало в Problems как необъявленное.
 */
const VALUE_CONSTANTS: readonly IRslBuiltinDefinition[] = [
    valueConstant("Null", "Пусто."),
    valueConstant("NullVal", "Нулевое значение."),
    valueConstant("OptVal", "Умалчиваемое значение.")
];

/*
 * Коды региональных настроек: параметр code процедуры GetLocaleInfo.
 *
 * Справка перечисляет их в описании самой процедуры, а не в разделе
 * констант, — каталог их не знал, и LOCALE_SDECIMAL оказывался
 * незнакомым именем в 124 файлах проекта.
 */
const LOCALE_CONSTANTS: readonly IRslBuiltinDefinition[] = [
    constant("LOCALE_SDECIMAL", "Разделитель дробной части."),
    constant("LOCALE_SMONDECIMALSEP", "Разделитель копеек."),
    constant("LOCALE_SDATE", "Разделитель даты."),
    constant("LOCALE_STIME", "Разделитель времени."),
    constant("LOCALE_SLONGDATE", "Формат даты."),
    constant("LOCALE_SSHORTDATE", "Короткий формат даты."),
    constant("LOCALE_STIMEFORMAT", "Формат времени.")
];

/*
 * Глобальные переменные платформы.
 *
 * Справка: «Глобальные переменные используются в макросах и доступны в
 * любой из подсистем». Объявления у них в тексте нет и Import им не
 * нужен — макрос шага операции просто присваивает ALG_RESULT код
 * возврата, — поэтому строгий режим видел здесь необъявленное имя.
 */
const GLOBAL_VARIABLES: readonly IRslBuiltinDefinition[] = [
    globalVariable("ALG_RESULT", "Integer",
        "Код возврата макроса, определяющий выполнение следующих шагов " +
            "операции или операции в целом."),
    globalVariable("ALG_UPDATE", "Integer",
        "Битовый флаг: какая переменная будет обновлена в базе данных."),
    globalVariable("ALG_STAT", "Integer",
        "Код возврата макроса: НЕТ_ОШИБКИ = 0, ЕСТЬ_ОШИБКА = 1664."),
    globalVariable("ALG_WHATDO", "Integer",
        "Номер события, при котором вызван макрос."),
    globalVariable("ALG_SECONDDO", "Integer", "Уточнение события."),
    globalVariable("ALG_VARPARTSIZE", "Integer",
        "Длина переменной части таблицы."),
    globalVariable("ALG_PARAM", "Record",
        "Запись таблицы параметров выполняемого шага операции."),
    globalVariable("ALG_DEPOSITOR", "Record",
        "Текущая запись таблицы ddepositr_dbt."),
    globalVariable("ALG_RET_OP", "Record",
        "Данные операции: заполняется при работе в контексте операции."),
    globalVariable("SC_ACC", "Record",
        "Текущая запись таблицы карточных счетов dScAcc_dbt."),
    globalVariable("SC_CARD", "Record",
        "Текущая запись таблицы карточек dScCard_dbt."),
    globalVariable("SC_CODIF", "Record",
        "Текущая запись таблицы кодификатора dScCodif_dbt."),
    globalVariable("SC_DTRAN", "Record",
        "Текущая запись таблицы документов транзакции dScDTran_dbt."),
    globalVariable("SC_LGP", "Record",
        "Текущая запись таблицы групп dScLGrPr_dbt."),
    globalVariable("SC_LINK", "Record",
        "Текущая запись таблицы связей «карточка-счет» dScLink_dbt."),
    globalVariable("SC_MAIL", "Record",
        "Текущая запись таблицы сеансов связей dScMail_dbt."),
    globalVariable("SC_MAILIT", "Record",
        "Текущая запись расшифровки сеансов связей dScMailIt_dbt."),
    globalVariable("SC_PS", "Record",
        "Текущая запись таблицы платежных систем dScPos_dbt."),
    globalVariable("SC_PSS", "Record",
        "Текущая запись таблицы схем расчета dScPSSch_dbt."),
    globalVariable("SC_TRAN", "Record",
        "Текущая запись таблицы транзакций dScAuth_dbt."),
    globalVariable("CUR_SBDEPDOC", "Record",
        "Запись таблицы dsbdepdoc_dbt или dfcdepdoc_dbt."),
    globalVariable("DEP_ACC_REC", "Record",
        "Текущая запись таблицы счетов."),
    globalVariable("PC_ACC_REC", "Record",
        "Запись таблицы параметров расчета процентов."),
    globalVariable("CardsLimitOverRunDate", "Date",
        "Дата операционного дня, в котором превышено лицензионное " +
            "ограничение на количество открытых пластиковых карт."),
    globalVariable("PrimaryDataInputMode", "Bool",
        "Признак режима первоначального ввода договора."),
    globalVariable("RtCurDate", "Date",
        "Дата операционного дня в RS-Retail."),
    globalVariable("RtRCurDate", "Date",
        "Значение переменной Rcurdate ИБС RS-Bank в RS-Retail."),
    globalVariable("SavedCurDate", "Date",
        "Сохраненная дата операционного дня."),
    globalVariable("SavedRCurDate", "Date",
        "Значение переменной Rcurdate ИБС RS-Bank в RS-Retail.")
];

export const RSL_STANDARD_LIBRARY: readonly IRslBuiltinDefinition[] =
    Object.freeze([
        ...CLASS_DEFINITIONS,
        ...PROCEDURE_DEFINITIONS,
        ...DIALOG_MESSAGE_CONSTANTS,
        ...DIALOG_RESULT_CONSTANTS,
        ...MESSAGE_BOX_CONSTANTS,
        ...RSD_CONSTANTS,
        ...VALUE_CONSTANTS,
        ...LOCALE_CONSTANTS,
        ...GLOBAL_VARIABLES,
        ...CLASS_VALUES
    ]);

/**
 * Константа интерактивного режима.
 *
 * Тип Integer: все они сравниваются с числовыми параметрами обработчика и
 * возвращаются из него. Значение не указывается — см. комментарий выше.
 */
function constant(
    name: string,
    summary: string
): IRslBuiltinDefinition {
    return {
        name,
        kind: CompletionItemKind.Constant,
        typeName: "Integer",
        summary
    };
}

/**
 * Символическое значение языка.
 *
 * Отличается от константы интерактивного режима типом: там код, который
 * сравнивают с числом, здесь само значение, и приписывать ему Integer значило
 * бы обещать подсказке и выводу типов то, чего руководство не говорит.
 */
function valueConstant(
    name: string,
    summary: string
): IRslBuiltinDefinition {
    return {
        name,
        kind: CompletionItemKind.Constant,
        typeName: "Variant",
        summary
    };
}

/**
 * Глобальная переменная платформы.
 *
 * Не константа: её присваивают. Тип назван в справке — определитель
 * записи, дата, код, — и он же нужен выводу типов: `ALG_PARAM.Sum`
 * без него разобрать нечем.
 */
function globalVariable(
    name: string,
    typeName: string,
    summary: string
): IRslBuiltinDefinition {
    return {
        name,
        kind: CompletionItemKind.Variable,
        typeName,
        summary
    };
}

function procedure(
    signature: string,
    summary: string
): IRslBuiltinDefinition {
    const name = signature.match(/^([^\s(:[]+)/)?.[1] || signature;
    return {
        name,
        kind: CompletionItemKind.Function,
        typeName: TRAILING_TYPE.exec(signature)?.[1] || "Variant",
        signature: balancedSignature(signature)
            ? signature
            : `${name}(...)`,
        summary
    };
}

function balancedSignature(value: string): boolean {
    const stack: string[] = [];
    const pairs: Readonly<Record<string, string>> = {
        ")": "(",
        "]": "[",
        "}": "{"
    };
    for (const character of value) {
        if (character === "(" || character === "[" || character === "{") {
            stack.push(character);
        } else if (character in pairs && stack.pop() !== pairs[character]) {
            return false;
        }
    }
    return stack.length === 0;
}

/**
 * Встроенные классы, состав которых доказательством не служит.
 *
 * Описания стандартной библиотеки — выборка из руководства, и обычно этого
 * довольно: у TStream или TBFile состав закрыт, и описка в члене находится.
 * Но есть классы, у которых состав динамичен ПО СУЩЕСТВУ, и никакое
 * пополнение описаний этого не изменит:
 *
 *   TArray       — «объекты класса Tarray имеют наименованные свойства —
 *                  элементы массива» (руководство RSL);
 *   TRecHandler  — накладывается на структуру записи из словаря, и её поля
 *                  становятся его членами: ob.rec.field1, ob.item("field1");
 *   TVarRecord   — то же про переменную часть записи.
 *
 * TBFile сюда НЕ входит: у него самого состав закрыт — это набор методов
 * работы с таблицей. Произвольные поля даёт его свойство Rec типа Record, и
 * открыт именно Record, а не объект таблицы.
 *
 * Проверено на настоящем проекте: без этого списка проверка состава давала
 * больше сотни ложных жалоб на 120 файлах — TArray.Value, TRecHandler.Clear
 * и прочие настоящие обращения.
 */
const DYNAMIC_MEMBER_CLASSES: ReadonlySet<string> = new Set([
    "tarray",
    "trechandler",
    "tvarrecord"
]);

/** Доказывает ли отсутствие члена в описании отсутствие члена в языке. */
export function isRslDynamicBuiltinClass(className: string): boolean {
    return DYNAMIC_MEMBER_CLASSES.has(className.toLowerCase());
}

function classDef(
    name: string,
    summary: string,
    children: readonly IRslBuiltinDefinition[] = [],
    base?: string
): IRslBuiltinDefinition {
    return {
        name,
        kind: CompletionItemKind.Class,
        typeName: name,
        signature: `${name}(...)`,
        summary,
        base,
        children
    };
}

/**
 * Метод класса: имя, параметры, тип результата и описание — по отдельности.
 *
 * Раньше всё это лежало одной строкой, и тип результата вынимался из неё
 * регулярным выражением. Тип нужен не только подсказке, но и выводу типа
 * переменной, которой присвоили результат вызова, — то есть это факт каталога,
 * а не оформление подписи, и объявляться он должен так же явно, как у property.
 *
 * Параметры со скобками: в этом виде их ждёт Signature Help (parameterText) и в
 * этом же виде их даёт разбор пользовательских Macro, так что встроенные и свои
 * методы описываются одинаково.
 */
function method(
    name: string,
    parameters: string,
    typeName: string,
    summary: string
): IRslBuiltinDefinition {
    return {
        name,
        kind: CompletionItemKind.Method,
        typeName,
        /* Подпись собирается из частей: разойтись с ними она уже не может. */
        signature: typeName && typeName !== "Variant"
            ? `${name}${parameters}: ${typeName}`
            : `${name}${parameters}`,
        summary
    };
}

function property(
    name: string,
    typeName: string,
    summary: string
): IRslBuiltinDefinition {
    return {
        name,
        kind: CompletionItemKind.Property,
        typeName,
        summary
    };
}
