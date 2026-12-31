# Карта исходников

Собрана `npm run map`, руками не правится. Тесты лежат в `tests/<имя>.test.js`.

## client/src

- **claudePlugin** — Плагин Claude Code, поставляемый вместе с расширением. Тесты: claude-plugin-sync.
- **clientSettings** — Единственная точка чтения публичных настроек rslPlus. Тесты: settings-contract.
- **dependencyView** — Панель зависимостей файла.
- **documentOpenPolicy** — Кто имеет право открыть документ в редакторе. Тесты: document-open-policy.
- **editorCommands** — Команды редактора: Enter с завершением блока, выделение блока, свёртка макросов, запрос через буфер.
- **extension** — Точка входа расширения. Тесты: extension-activation.
- **libraryPage** — Страница справки по модулю платформы.
- **macroList** — Команда «Показать список макросов» и счётчик в строке состояния.
- **qualityHtml** — Страница отчёта о качестве кода. Тесты: quality-report.
- **qualityView** — Отчёт о качестве кода во вкладке рядом с файлом. Тесты: quality-view.
- **rslBlockText** — Текст, которым закрывается блок RSL. Тесты: smart-enter.
- **rslRequests** — Свой запрос к серверу: параметры и ответ — по общему договору.
- **serverConnection** — Создаёт клиент и запускает сервер; готовности не ждёт.
- **smartEnter** — Что вставить по Enter после заголовка блока. Тесты: performance-regressions, smart-enter.

## client/src/commands

- **clearIndex** — Команда «Очистить индекс» и уборка файлов прежнего кэша. Тесты: legacy-index-cache.
- **connectClaude** — Команда «RSL: Подключить к Claude Code».
- **generateStub** — Команда, которая создаёт заглушку внешнего модуля.
- **inspectors** — Отчёты о состоянии сервера: память и то, по чему он отвечал.
- **navigation** — Переходы из строк, которые сервер ставит над объявлением.
- **structuralSearch** — Команды поиска и замены по структуре кода.

## server/src/analysis

- **accessChain** — Цепочка обращений слева от точки. Тесты: access-chain-types, chain-features.
- **callContext** — Вызов под курсором и подписи параметров — разбор без ответа редактору.
- **callEffects** — Что может сделать место кода: выполнить процедуру, изменить переменную.
- **callSiteFacts** — Места вызова в файле, в том числе по имени в строке: ExecMacro, R2M. Тесты: call-site-facts, rename-safety.
- **callSiteResolution** — К какому объявлению ведёт вызов по имени в строке.
- **calledDeclaration** — Какое объявление стоит за именем: то же, куда ведёт переход к объявлению.
- **codeUnits** — Все макросы и классы файла в порядке текста.
- **compactFactsSink** — Куда попадают факты одного настоящего компактного чтения файла. Тесты: compact-facts-sink.
- **contentFingerprint** — Отпечаток содержимого файла: размер в байтах и sha1. Тесты: compact-facts-sink.
- **declarationExtractor** — Объявления файла: быстрый проход для закрытых и по дереву для открытых. Тесты: auto-import-catalog, catalog-restore-race, catalog-store, compact-open-model, fast-completion-index, fast-completion-mutations и ещё 8.
- **declarationPath** — Имя через точку: «Класс.Метод», «Внешний.Вложенный.Метод».
- **documentUnits** — Единица документа — часть файла, которую можно переанализировать отдельно. Тесты: document-units, range-formatting.
- **extractableBlock** — Вынести выделенные операторы в отдельную процедуру.
- **fastClassChain** — Один обход цепочки наследования для всех быстрых ответов. Тесты: chain-features, fast-full-parity.
- **fastCompletionIndex** — Лёгкий индекс объявлений текущего текста: подсказка не ждёт полной модели. Тесты: chain-features, class-member-diagnostics, fast-completion-index, fast-completion-mutations, fast-full-parity, import-extractors.
- **fileHeader** — О чём файл: строка из комментария, с которого он начинается. Тесты: file-header.
- **importContextState** — Полнота Import-контекста документа.
- **importedSymbolLookup** — Символы, видимые через Import ТЕКУЩЕГО текста.
- **macroFileTargets** — ExecMacroFile("файл", "Процедура"): есть ли в файле такая процедура.
- **memberSet** — Состав класса — один ответ на всех. Тесты: chain-features, class-hierarchy, class-member-diagnostics, platform-module-names, unknown-member-sources.
- **objectTypeCertainty** — Наверняка ли слева от точки объект выведенного класса.
- **ownClasses** — Сколько классов с таким именем объявлено в файле.
- **parameterEffects** — Какие переданные переменные процедура меняет у вызывающего.
- **passwords** — Пароли, записанные прямо в коде.
- **procedureScope** — Что рефакторингу нужно знать о тексте вокруг выделения.
- **projectLinks** — Ссылки проекта: из графа и те, что приходят через подключающий файл. Тесты: code-lens.
- **projectUsage** — Сколько раз используют каждое объявление файла и какие — ни разу.
- **pureCalls** — Встроенные функции без последствий: ответ зависит только от аргументов.
- **referenceGraph** — Граф ссылок проекта: кто из файлов на какое объявление ссылается. Тесты: code-lens.
- **referenceImportGraph** — Строит транзитивную область поиска по полному лёгкому Import-графу.
- **referenceIndex** — Компактный точный индекс 32-bit hash идентификаторов по файлам. Тесты: call-hierarchy-identity, compact-facts-sink, compact-file-facts, extended-language-features, interactive-features, module-identity и ещё 7.
- **referenceShards** — Постоянные записи о ссылках: что и куда ссылается в закрытых файлах. Тесты: persistence-failures, reference-read-count, reference-shards, stable-reference-identity.
- **referenceSourceFacts** — Строит компактные факты файла без AST: уникальные hashes идентификаторов и нормализованный список Import. Тесты: code-lens, compact-file-facts, identifier-hashes.
- **referenceSurface** — Что модуль показывает другим файлам — числами, чтобы сравнивать. Тесты: code-lens.
- **references** — Поиск ссылок на символ: по открытым файлам и по всему проекту. Тесты: dynamic-references, language-features, reference-read-count, reference-shards, stable-reference-identity, workspace-resolution.
- **requestSourceCache** — Прочитанное за один запрос: чтобы один файл не читался дважды.
- **resolvedImportContext** — Import-контекст документа одним ответом. Тесты: import-chain-context, import-context-platform, platform-libraries.
- **resolvedType** — Тип выражения как значение, а не как строка.
- **returnHints** — Что процедура отдаёт наружу: сводка её return без имён, которых в сводке файла не будет.
- **runReach** — Какие вызовы макроса могут дойти до других макросов файла — сами или через цепочку вызовов.
- **semanticState** — Одна модель актуальности семантических ответов. Тесты: diagnostic-rules, semantic-state.
- **shownText** — Встроенные процедуры, которые только показывают свой текст.
- **transactions** — Что происходит с транзакцией внутри макроса.
- **typeEngine** — Семантика выражений: типы отдельно от разрешения имён. Тесты: access-chain-types, chain-features, early-cutoff, fast-full-parity, incremental-equivalence, inspector-reports и ещё 4.

## server/src/analysis/flow

- **executionFlow** — Обход макроса по порядку выполнения: ветки, циклы, выходы.
- **localFlow** — Недостижимый код и незаданные переменные макроса.
- **ownNames** — Объявлено ли имя, видимое из этого блока, в проекте: в файле, в базовом классе или в подключённом модуле.
- **wordUse** — Что делает с именем место, где оно написано.

## server/src/analysis/imports

- **baseClass** — Какой из одноимённых классов назван предком: одно правило для редактора, F2, проверок и командной строки.
- **classTree** — Предки и наследники классов по каталогу проекта.
- **doubledNames** — Имена, объявленные сразу в нескольких подключённых модулях.
- **importChange** — Что изменит правка Import: удаление, добавление или перестановка.
- **importLinks** — Связи Import всего проекта: куда ведут и кто подключает.
- **importRemovals** — Советы убрать Import из одного файла, верные в любом составе.
- **importerNames** — Имена, которые файл получает от того, кто его подключил. Тесты: code-lens, rename-projects.
- **importerWinners** — Не подменит ли правка Import процедуру тем, кто подключает файл.
- **redundantImports** — Import модуля, который уже приходит через другой Import этого файла. Тесты: import-advice.

## server/src/analysis/sql

- **sqlBinding** — Места параметров в тексте SQL и то, что в них попадёт. Тесты: sql-parameters.
- **sqlCalls** — Запуски SQL в файле: какой текст и какие параметры дойдут до сервера. Тесты: release-checks, sql-command-state.
- **sqlCondition** — Верно ли условие, каким бы путём к нему ни пришли: `if (false)`, а в теле ExecSql — `if (params != null)`, когда массив передан.
- **sqlLexer** — Облегчённый разбор текста SQL: где строки, комментарии и имена в кавычках. Тесты: sql-parameters.
- **sqlListLoop** — Циклы, которые точно проходят массив целиком, по порядку и по одному разу.
- **sqlMistakes** — Ошибки, которые видны по самому тексту запроса, без базы.
- **sqlNames** — Чем в RSL запускают SQL: имена, по которым это видно без объявления.
- **sqlParens** — Поток токенов без лишних скобок: `(cmd)`, `((rs.Command))`, `x = (a + b);`.
- **sqlRewrite** — Тот же запрос с SqlParam вместо склейки.
- **sqlRunner** — Запуски SQL в файле и ответ, что делает со своим текстом вызванная процедура. Тесты: sql-runner-body.
- **sqlRunnerBody** — Что делает со своим текстом процедура по имени `ExecSql` и ему подобным, а со своим массивом — `addParams`.
- **sqlSummary** — Вклеенные в SQL значения одними и теми же словами.
- **sqlTables** — Что код делает с таблицей: меняет, читает или только называет. Тесты: cli-project-queries.
- **sqlText** — Значения, вклеенные в текст SQL: `"... = '" + name + "'"`.
- **sqlTextUses** — Куда уходит собранный текст: на экран или, может быть, в базу.
- **sqlValues** — Значения, которые помнит обход SQL: тексты, массивы параметров, команды и наборы по ним.

## server/src/application

- **projectAnalysis** — Анализ выбранных файлов в контексте проекта. Тесты: cli-check.
- **referenceGraphBuilder** — Подсчёт ссылок проекта для графа. Тесты: path-spelling.
- **referenceGraphService** — Граф ссылок в работающем сервере: когда сверять и когда считать.

## server/src/builtins

- **builtinSymbol** — Подпись кончается объявленным типом результата. Тесты: class-hierarchy.
- **platformModuleCatalog** — Классы и процедуры прикладных модулей платформы (CommonInter и прочие). Тесты: access-chain-types, chain-features, completion-differential, dependency-tree, diagnostics-cache-lanes, extended-language-features и ещё 16.
- **platformPage** — Страница справки по модулю платформы: её открывает переход по имени, у которого нет исходника. Тесты: platform-libraries.
- **platformReference** — Справка по платформе: стандартная библиотека RSL и модули поставки (rsd, BankInter, osfile.d32…). Тесты: platform-libraries.
- **standardHandlers** — Стандартные обработчики RS-Bank: макросы, которые зовёт сама система.
- **standardLibraryData** — Встроенные процедуры, классы и константы RSL: данные. Тесты: extended-language-features.
- **takenNames** — Имена, которые файл не может объявить без Private: их заняла сама RSL.

## server/src/cli

- **changeProblems** — Новые проблемы в изменённых файлах: «проверь мои изменения».
- **changedFiles** — Чем файлы проекта отличаются от ревизии git: для команды changes.
- **checkCommand** — Команда rsl-plus check: аргументы, проверка файлов, вывод. Тесты: cli-check, release-checks, sql-command-state.
- **classLineage** — Предки и наследники классов для команд запросов: один ответ для hierarchy и для видимости приватных членов.
- **cliOutput** — Коды выхода и вывод командной строки: общие для всех команд.
- **declarations** — Поиск и печать объявлений для команд запросов.
- **editReview** — Что сообщить агенту после правки: новые проблемы и задетые вызовы.
- **foundDeclarations** — Объявления файла в том виде, в каком с ними работают команды запросов, и файлы, которые видны из данного через Import.
- **hiddenNumbers** — Номера счетов, ИИН и БИН в ответах команд: по настройке их не показывают.
- **lazyModules** — Модули, которые грузятся, только когда нужны.
- **lostCalls** — Вызовы удалённой или закрытой процедуры, о которых граф ссылок молчит.
- **macroEdit** — Процедура целиком в тексте файла: какая это из одноимённых, где она начинается и кончается и годится ли текст, который ставят на её место. Тесты: macro-edit.
- **main** — Команды грузятся по требованию: check тянет движок диагностики, запросы — свой набор. Тесты: base-class-agreement, cli-check, cli-query, import-advice, path-spelling, rule-severity-suppression.
- **mcpServer** — `rsl-plus mcp` — сервер Model Context Protocol на stdin/stdout.
- **mcpTools** — Инструменты MCP: четыре действия вместо команд со своими ключами. Тесты: cli-answers, cli-project-queries, edit-review, inc-modules, library-queries.
- **orphanCalls** — Вызовы, которые нельзя приписать объявлению: что о них ответить.
- **platformModules** — Каталог модулей платформы: только перечень, без состава модулей.
- **projectCheck** — Проверка файлов с настройками проекта для команд запросов.
- **queryArguments** — Аргументы команд запросов: разбор, корень проекта, библиотеки, файлы. Тесты: library-editor-settings, path-spelling.
- **queryCommandList** — Команды запросов к проекту.
- **queryCommands** — Запуск команд запросов: выбор команды, индекс, общий ответ. Тесты: cli-project-queries, index-read-race, library-editor-settings, library-lifecycle.
- **queryOutput** — Ответ команды: строки и их печать.
- **querySession** — Запросы одного процесса: каталог и ссылки держатся между ними. Тесты: library-lifecycle.
- **referenceSession** — Поиск ссылок и граф вызовов для команд запросов.
- **relations** — Связи процедур: кого зовёт, кто зовёт, что заденет правка.
- **textSearch** — Поиск текста по проекту в кодировке каждого файла.

## server/src/cli/commands

- **definitions** — Команды def, symbols и outline.
- **hierarchy** — Команда hierarchy: предки и наследники класса.
- **imports** — Команда imports: что подключает файл и кто подключает его.
- **indexCommand** — Команда index: состояние, построение и удаление индекса.
- **quality** — Команда quality: отчёт о качестве файлов или одного макроса.
- **references** — Команда refs: где используют имя и что заденет его правка.
- **table** — Команда table: кто меняет таблицу базы и кто её читает.
- **text** — Команда text: поиск текста в файлах проекта.
- **unused** — Команда unused: какие процедуры, методы и классы файла никто не вызывает.

## server/src/config

- **projectConfig** — Необязательная настройка проекта: `.rslplus.json` в корне. Тесты: project-config.
- **projectFiles** — Файлы RSL проекта: один состав для команд, MCP и построения индекса. Тесты: inc-modules.
- **projectSettingsFile** — Файл настроек проекта `rsl-plus.json`. Тесты: cli-answers.
- **searchPolicy** — Где искать модули проекта — одно правило на всех. Тесты: search-policy.

## server/src/core

- **accountNumbers** — Номера счетов, ИИН и БИН в тексте: как их узнать, скрыть и не разрезать.
- **clock** — Часы и таймеры служб — за интерфейсом. Тесты: catalog-warmup, diagnostics-cache-lanes, editing-session, incremental-model-service, parse-scheduling, problems-lifecycle.
- **completionItems** — Дедупликация по имени.
- **diagnosticRules** — Имена правил диагностики и их уровней — без самих диагностик. Тесты: condition-assignment, rule-severity-suppression.
- **documentPosition** — Перевод между смещением в тексте и позицией LSP. Тесты: document-position, range-formatting.
- **editDistance** — Расстояние правки (Левенштейн) с потолком: дальше limit — limit + 1.
- **editorSettingsFile** — Пути библиотек из настроек VS Code — для клиентов без VS Code. Тесты: library-editor-settings.
- **errorText** — Текст ошибки для журнала и ответа.
- **eventLoop** — Отдать ход очереди событий.
- **fileStamp** — Время изменения и размер файла. Тесты: catalog-store.
- **groups** — Группы по ключу: добавить значение в список, который лежит в Map.
- **indexDirectory** — Каталог индекса проекта: где сервер хранит состав проекта между запусками. Тесты: import-advice, index-directory.
- **interactiveActivityGate** — Окно тишины после действия пользователя. Тесты: interactive-gate.
- **lruCache** — Небольшой ограниченный LRU-кэш без фоновых таймеров.
- **macFile** — Чтение и правка файла .mac в его собственной кодировке. Тесты: macro-edit.
- **matchLines** — Где строка нынешнего текста стояла в прежнем.
- **nestedRanges** — Самый внутренний из вложенных участков в этом месте файла — или все, что его окружают. Тесты: nested-ranges.
- **readAhead** — Сколько файлов читать разом. Тесты: read-ahead.
- **rslFiles** — Пути файлов проекта.
- **savedFile** — Сохранение индексов на диск: одно на все хранилища.
- **textDecoding** — Декодирование исходников RSL с диска. Тесты: compact-facts-sink, fast-completion-mutations, stability-regressions, text-decoding.
- **timeSlice** — Порции работы с возвратом управления event loop. Тесты: interruptible-work.
- **uriFileName** — Имя файла по URI, раскодированное: `bs card.mac`, а не `bs%20card.mac`.

## server/src/core/identity

- **filePath** — Единственное место, где путь входит в плагин и становится URI. Тесты: cli-check, import-definition-path, library-editor-settings, library-paths, module-resolver, persistence-failures и ещё 4.
- **uriKey** — Идентичность файла и идентичность написанной ссылки на модуль. Тесты: module-identity, rename-projects, symbol-ref.

## server/src

- **defaults** — Встроенные символы стандартной библиотеки: готовый каталог. Тесты: access-chain-types, chain-features, diagnostics-cache-lanes, diagnostics, extended-language-features, fast-completion и ещё 15.
- **diagnostics** — Точка входа диагностик. Тесты: class-member-diagnostics, diagnostic-rules, diagnostic-visibility, diagnostics, execution-flow, expression-checks и ещё 25.
- **execMacroDefinition** — Имена макросов и файлов в строках: ExecMacro, ExecMacroFile, Import. Тесты: catalog-warmup, import-extractors, import-file-definition.
- **folding** — Строит folding ranges на общем RSL token stream. Тесты: language-reference, parser-regressions.
- **interfaces** — Общие типы сервера; настройки — из shared/protocol.
- **moduleModel** — Модель файла: полная у открытого, краткая у подключённого. Тесты: catalog-restore-race, compact-open-model, completion-placeholders, declaration-selection-range, definition-range-after-close, language-reference и ещё 10.
- **paths** — Пути к файлам, которые сервер читает в runtime.
- **performanceLogger** — Опциональный файловый профилировщик крупных операций language server. Тесты: server-services.
- **referenceGraphWorker** — Подсчёт графа ссылок в отдельном потоке: см. referenceGraphService.
- **scopeResolver** — Что означает имя: вход к резолверу и его кэш. Тесты: access-chain-types, call-hierarchy-identity, chain-features, class-hierarchy, class-member-diagnostics, completion-import-sources и ещё 48.
- **semanticTokens** — Семантическая подсветка порциями. Тесты: interruptible-work, language-features, performance-regressions, scope-index.
- **server** — Языковой сервер: запуск, связь служб, события документов.
- **systemSpecialVariables** — Системные переменные в фигурных скобках: `{curdate}`. Тесты: special-variables.
- **workspaceIndex** — Индекс проекта в памяти: модели файлов, Import, символы. Тесты: access-chain-types, active-closure-priority, argument-count, auto-import-catalog, base-class-agreement, builtin-names и ещё 121.

## server/src/diagnostics

- **builtinNameDiagnostics** — Публичное имя файла совпало со встроенной процедурой: `var log = "";`.
- **conditionAssignmentDiagnostics** — Присваивание в условии `if` и `elif`. Тесты: condition-assignment.
- **conflictingImportDiagnostics** — Две одноимённые функции сошлись в одном файле через его Import.
- **cyclicImportDiagnostics** — Файлы, которые подключают друг друга по кругу. Тесты: language-features.
- **declarationChecks** — Объявления и их использование.
- **diagnosticEngine** — Двухфазный реестр диагностик. Тесты: argument-count, builtin-names, diagnostic-visibility, diagnostics-cache-lanes, diagnostics-limit-cache, diagnostics и ещё 10.
- **diagnosticFactory** — Создание LSP-диагностик и общие опоры проверок.
- **diagnosticOrder** — Сколько сообщений расчёт вправе найти, прежде чем остановиться.
- **diagnosticPostProcessor** — Правила, зависящие от особенностей RS-Bank, но не от общей грамматики RSL. Тесты: quick-fix-extended.
- **diagnosticSettings** — Умолчания и приведение настроек проверок.
- **diagnosticVisibility** — Для каких документов показывать Problems. Тесты: diagnostic-visibility.
- **diagnosticsCoordinator** — Двухфазная публикация Problems: local считается по самому файлу, workspace обновляет результат вторым пакетом. Тесты: diagnostic-visibility, diagnostics-cache-lanes, performance-regressions, problems-lifecycle, request-races, server-services.
- **encodingDiagnostics** — Файл в UTF-8 без BOM или с двумя BOM подряд.
- **executionFlowDiagnostics** — Проверки по порядку выполнения: недостижимый код и незаданные переменные.
- **importChecks** — Проверки Import. Тесты: import-chain-context, import-context-platform.
- **importReferenceStage** — Ссылки на имена модулей — тем же порционным обходом, что и правила.
- **importResolutionDiagnostics** — Предупреждает, когда Import по одному basename соответствует нескольким файлам. Тесты: outside-workspace-copy, workspace-resolution.
- **localNameStages** — Проверки имён: видимость, аргументы, наследование, объявления.
- **localPlan** — План локальной фазы: проверки, которым хватает своего файла.
- **localPlanContext** — Общее у проверок локальной фазы: файл, настройки, куда писать находки.
- **localTextStages** — Проверки по тексту файла: разбор, скобки, Import, запросы.
- **missingMacroDiagnostics** — ExecMacroFile зовёт процедуру, которой в названном файле нет.
- **nameCheckScopes** — Общие факты об именах и областях для проверок имён.
- **overrideChecks** — Метод класса-наследника не совпадает по сигнатуре с методом базового класса.
- **passwordDiagnostics** — Пароль, записанный прямо в коде: поиск — в analysis/passwords.
- **platformModuleDiagnostics** — Имя описано в прикладном модуле, который файл не подключает. Тесты: platform-libraries, platform-module-names.
- **redundantImportDiagnostics** — Import, который уже приходит через другой Import.
- **ruleRegistry** — Реестр проверок: что за проверка, когда её результат устаревает и что нужно посчитать до неё. Тесты: condition-assignment, diagnostic-rules, diagnostic-visibility, diagnostics-cache-lanes, diagnostics.
- **ruleSeverity** — Уровень каждого правила задаётся настройкой.
- **scalarMemberDiagnostics** — Обращение через точку к строке, числу или дате.
- **setParmChecks** — Контракты SetParm.
- **shadowingChecks** — Объявление закрывает собой другое, видимое в том же месте.
- **specialVariableDiagnostics** — Спецпеременная без объявления.
- **sqlParameterDiagnostics** — Параметры, не совпадающие с текстом SQL.
- **sqlValueDiagnostics** — Значения, вклеенные в кавычки SQL: одно сообщение на макрос.
- **stages** — Исполнение плана: этапы, порции, бюджет.
- **statementChecks** — Проверки одного оператора: то, что видно без вывода типов и без резолвера.
- **statementStage** — Этап плана для проверок одного оператора.
- **stringQuoteDiagnostics** — Строка в апострофах: RSL таких не принимает. Тесты: hover-and-quotes.
- **suppression** — Подавление сообщений комментариями в самом коде.
- **syntaxChecks** — Синтаксические проверки: то, что видно в одном файле без резолвера.
- **transactionDiagnostics** — Выход из макроса с открытой транзакцией: разбор — в analysis/transactions. Тесты: diagnostics.
- **undeclaredAssignmentDiagnostics** — Переменная, созданная присваиванием, но нигде не объявленная. Тесты: false-diagnostics, unknown-variables.
- **unitDiagnosticsCache** — Кэш локальных диагностик по единицам документа. Тесты: diagnostic-rules, incremental-diagnostics.
- **unitLanes** — Проверки, результат которых зависит ровно от текста своей единицы.
- **unknownMemberDiagnostics** — Проверка состава класса: поля и метода, которого у него нет.
- **unknownVariableAudit** — Audit-режим правила о необъявленных переменных. Тесты: unknown-variables.
- **unknownVariableDiagnostics** — Имя, которого нигде нет: ни в файле, ни в Import, ни у платформы. Тесты: chain-features, false-diagnostics, provider-parity, unknown-member-sources, unknown-variables.
- **workspacePlan** — План межфайловой фазы: проверки, которым нужны другие файлы.

## server/src/features/codeActions

- **codeActionFeature** — Quick Fix, рефакторинги и Source Actions.
- **codeActions** — Quick Fixes для диагностик, где правка однозначна и не требует догадок. Тесты: hover-and-quotes, language-features, undeclared-variable-fixes, unknown-variables.
- **enhancedCodeActions** — Сбор Quick Fix и рефакторингов для места в файле. Тесты: class-member-diagnostics, extended-language-features, quick-fix-extended, quick-fixes-and-type-definition.
- **extractMacro** — Вынести выделенные операторы в отдельную процедуру: сама правка. Тесты: quality-report, refactoring-properties, refactorings.
- **extractRefactors** — Extract Variable и Inline Variable. Тесты: refactoring-properties, refactorings.
- **generateOverride** — Заготовка переопределения метода базового класса. Тесты: refactorings.
- **importModel** — Разбор секции Import в вид, пригодный для перестройки. Тесты: import-extractors, organize-imports.
- **importOrder** — Не меняет ли перестановка Import сработавшее объявление.
- **importSourceActions** — Пять действий над секцией Import. Тесты: import-advice, import-hints, interactive-features, organize-imports.
- **organizeImports** — Перестройка секции Import. Тесты: organize-imports.
- **quickFixRegistry** — Настройки, влияющие на вставляемый текст. Тесты: quick-fix-extended.
- **refactorRegistry** — Реестр рефакторингов. Тесты: interactive-features, organize-imports, refactoring-properties, refactorings.
- **sourceCodeActions** — Действия над всем файлом: Source Action. Тесты: interactive-features.
- **stubGenerator** — Заглушка внешнего модуля по его внешнему интерфейсу. Тесты: project-config.
- **undeclaredVariableFixes** — Исправления для «переменная не объявлена в текущей области».

## server/src/features

- **codeLensProvider** — Строка над объявлением: сколько раз его используют. Тесты: code-lens.
- **documentationText** — Текст описания: LSP передаёт его строкой либо объектом MarkupContent.
- **fileRenameProvider** — Переименование файла: правка Import и имён в строках по проекту. Тесты: catalog-warmup, file-rename-imports, file-rename, inc-modules, rename-safety.
- **hoverFormatter** — Текст всплывающей подсказки об имени. Тесты: extended-language-features, hover-and-quotes, language-features, platform-module-names, provider-parity, scope-index.
- **inlayHintFeature** — Подсказки типов и имён параметров прямо в коде.
- **inlayHintProvider** — Выведенный тип переменной рядом с её объявлением. Тесты: language-features-extra.
- **inspectorReports** — Отчёты для разбора работы сервера. Тесты: inspector-reports.
- **interactiveAnswers** — Ответы по данным текущей версии текста. Тесты: import-file-definition.
- **interactiveContext** — Состояние документа, по которому отвечает интерактивный запрос. Тесты: import-file-definition, provider-parity.
- **interactiveHandlers** — Интерактивные запросы: переход, переход к типу, Hover и подсказка параметров. Тесты: import-definition-path.
- **interactiveReferenceResolver** — Что удалось узнать об имени под курсором до готовности полной модели. Тесты: class-member-diagnostics, provider-parity.
- **languageFeatureEnvironment** — Что сервер даёт обработчикам LSP.
- **languageFeatureRegistry** — Подключение обработчиков LSP: подсказка, F2, ссылки, форматирование. Тесты: request-races, server-services.
- **parameterInlayHints** — Имя параметра рядом с аргументом вызова. Тесты: parameter-hints-multiline, parameter-inlay-hints.
- **presentationFeatureRegistry** — Быстрые presentation provider-ы не зависят от semantic/workspace анализа.
- **qualityFeature** — Отчёт о качестве файла или блока кода.
- **renameConflicts** — Не поведёт ли чей-то вызов после F2 к другому объявлению. Тесты: rename-projects, rename-safety, rename-speed.
- **renameProvider** — Переименование символа (F2): допустимо ли имя и какие места править. Тесты: extended-language-features, language-features-extra, rename-projects, rename-safety, rename-speed, scope-resolution и ещё 1.
- **requestHelpers** — Мелочи, общие для обработчиков запросов.
- **rslRequests** — Обработчик своего запроса: параметры и ответ — по общему договору.
- **semanticTokensFeatureRegistry** — Владеет semantic-token lifecycle, resultId и delta-кэшем.
- **serverStatus** — Что сервер держит в памяти и почему. Тесты: server-status.
- **signatureHelpProvider** — Строит подсказку параметров для ближайшего незакрытого вызова. Тесты: interactive-features, provider-parity.
- **toolRequests** — Запросы команд расширения: поиск по структуре, зависимости, отчёты.

## server/src/features/completion

- **autoImportProvider** — Подсказка имени из неподключённого модуля вместе с его Import. Тесты: completion-stability, inc-modules, interactive-features, organize-imports, project-index-view, scope-resolution.
- **completionCandidates** — Единый источник кандидатов Completion. Тесты: completion-import-sources.
- **completionProvider** — Completion: сбор списка, сеанс открытого списка и разрешение элемента.
- **completionRanking** — Порядок подсказок под набранное начало имени. Тесты: completion-protocol, completion-stability, completion-type-ranking, interactive-features, performance-regressions, special-variables.
- **completionSession** — Сеанс Completion: один открытый список. Тесты: completion-protocol.
- **completionTransport** — Список подсказок в виде, готовом к отправке клиенту. Тесты: completion-protocol, completion-stability, server-services.
- **contextCompletionProvider** — Подсказки внутри Import, строк и типов. Тесты: completion-import-sources, extended-language-features, interactive-features, performance-regressions.
- **fastCompletionProvider** — Объявления файла без ожидания полной модели. Тесты: chain-features, fast-full-parity, parse-scheduling, stability-regressions.

## server/src/features/formatting

- **format** — Форматирование текста RSL: отступы, пробелы, переносы. Тесты: format-settings, formatter-properties, language-reference, range-formatting.
- **formatOptions** — Настройки одного форматирования. Тесты: format-settings.
- **rangeFormatting** — Форматирует только полные строки, пересекающие выделение. Тесты: interactive-features, range-formatting.

## server/src/features/navigation

- **blockNavigation** — Границы блока кода: выделение и переход к началу и концу. Тесты: language-features.
- **blockNavigationFeature** — Выделение и переходы по блокам кода.
- **callHierarchyProvider** — Иерархия вызовов: кто зовёт процедуру и кого зовёт она. Тесты: call-hierarchy-identity, interactive-features.
- **classNameAt** — Имя класса под курсором. Тесты: type-hierarchy.
- **definitionProvider** — Переход к объявлению. Тесты: definition-range-after-close, import-definition-path, interactive-differential, interactive-resolution.
- **dependencyTree** — Дерево зависимостей проекта. Тесты: dependency-tree.
- **documentHighlights** — Подсветка всех мест имени под курсором. Тесты: language-features.
- **hierarchyFeature** — Кто кого вызывает, кто от кого наследует и где реализация.
- **symbolUsageHandlers** — Использования символа: подсветка вхождений, поиск ссылок, переименование.
- **typeHierarchyProvider** — Иерархия классов и переход к реализациям. Тесты: base-class-agreement, type-hierarchy.
- **workspaceSymbolProvider** — Поиск символа по проекту: Ctrl+T. Тесты: interactive-features, workspace-catalog.

## server/src/features/search

- **structuralReplace** — Замена по структуре кода. Тесты: structural-replace.
- **structuralSearch** — Поиск по структуре кода, а не по тексту. Тесты: structural-search.
- **structuralSearchService** — Обход проекта для структурного поиска. Тесты: structural-search.

## server/src/indexing

- **catalogRestore** — Перенос сохранённого состава проекта в рабочий каталог. Тесты: catalog-restore-race, catalog-restore, catalog-store.
- **catalogStartup** — Подъём каталога проекта: сохранённое, сверка через git, чтение остального.
- **catalogStore** — Постоянный каталог проекта: состав файлов между запусками. Тесты: catalog-store, index-read-race, persistence-failures.
- **catalogWarmupService** — Полный каталог проекта независимо от режима индексации. Тесты: catalog-store, catalog-warmup, compact-facts-sink.
- **compactModuleCache** — Постоянный кэш компактных сводок внешних модулей. Тесты: persistence-failures.
- **compactModuleProtocol** — Протокол компактной индексации внешних файлов.
- **compactModuleReader** — Чтение и компактное сканирование внешнего модуля. Тесты: catalog-warmup, cli-query, index-read-race, workspace-worker.
- **compactModuleWorker** — Точка входа worker'а компактной индексации.
- **compactModuleWorkerService** — Сколько ждать записи кэша при остановке. Тесты: compact-facts-sink, compact-file-facts, compact-worker-coalescing, workspace-worker.
- **fileCatalog** — Каталог имён файлов не читает и не индексирует содержимое.
- **gitSnapshot** — Что git знает о файлах проекта: хэш объекта у каждого неизменённого файла. Тесты: catalog-store, without-git.
- **gitSnapshotWorker** — Снимок git в отдельном потоке: см.
- **importClosure** — Какие модули видны из документа через цепочку Import. Тесты: import-closure.
- **importGraph** — Кто подключает файл: обратные связи Import.
- **indexTypes** — Общие типы индекса: модуль, символ, ответ на имя модуля.
- **libraryModuleIndex** — Библиотеки модулей за пределами проекта. Тесты: library-paths.
- **libraryStore** — Что известно о модулях библиотек между запусками командной строки.
- **moduleInterface** — Внешний интерфейс модуля: всё, чем он способен повлиять на другие файлы. Тесты: module-identity, module-interface, return-type-inference, stable-reference-identity.
- **moduleNames** — Имя модуля среди файлов проекта и выбор из нескольких. Тесты: text-decoding.
- **moduleStore** — Модели открытых и загруженных файлов в памяти.
- **projectCatalog** — Состав проекта для команд запросов: из индекса сервера, со сверкой. Тесты: cli-query, import-advice, path-spelling.
- **projectExports** — Публичные имена проекта: что объявляет файл и кто объявляет имя.
- **projectIndexView** — Один вход к сведениям уровня проекта. Тесты: incremental-equivalence, project-index-view.
- **symbolIndex** — Инвертированный индекс только верхнеуровневых символов.
- **watchedFileRouting** — Нужно ли реагировать на событие файловой системы. Тесты: parse-scheduling.
- **workspaceCatalog** — Постоянный каталог символов проекта. Тесты: catalog-restore-race, catalog-restore, workspace-catalog-scale.
- **workspaceFileDiscoveryService** — Строит каталог .mac в отдельном процессе language server. Тесты: config-reload-race, config-reload, workspace-resolution.
- **workspaceModuleLoader** — Очередь загрузки compact external summaries. Тесты: active-closure-priority, auto-import-catalog, compact-file-facts, import-chain-reload, workspace-resolution, workspace-worker.
- **workspaceModuleResolver** — Единственное место, где имя модуля превращается в файл проекта. Тесты: config-reload-race, import-definition-path, module-resolver, search-policy.

## server/src/language

- **argumentList** — Аргументы вызова и параметры объявления: одно место на весь плагин.
- **blockHeader** — Заголовок блока: где кончается заголовок и начинается тело.
- **importDirective** — Где слово Import начинает директиву, а где это обычное имя.
- **importText** — Как имя модуля пишут в Import: с кавычками или без. Тесты: inc-modules.
- **moduleName** — Имя модуля RSL: разбор написания и приведение к общему виду. Тесты: inc-modules, rsl-files.
- **operationSteps** — Точки входа шага операции: процедуры, которые зовёт само ядро RS-Bank.
- **procedureCallbackCatalog** — Описания параметров, в которых стандартная библиотека RSL принимает процедуру, ссылку @Proc или MethodRef, созданный через R2M.
- **rslLanguageReference** — Единый справочник языка RSL. Тесты: language-reference.
- **rslMessages** — Сообщения компилятора и интерпретатора RSL: что значат и что исправить. Тесты: language-reference, rule-severity-suppression.

## server/src/parsing

- **blockParser** — Блоки с телом и END: процедуры, классы, условия, циклы, With, OnError.
- **classDeclarationHeader** — Заголовок класса: база, имя и параметры.
- **declarationParser** — Объявления: Import, Var, Array, File и Record, параметры процедур.
- **editSafety** — Не задела ли правка код рядом с собой. Тесты: edit-safety, refactoring-properties.
- **expressionParser** — Дешёвые проверки выражения по его токенам.
- **expressionReader** — Выражение внутри предложения: где оно кончается и что в нём не так.
- **lexer** — Общий лексер RSL. Тесты: call-site-facts, catalog-warmup, chain-features, class-member-diagnostics, cli-project-queries, declaration-selection-range и ещё 25.
- **outputFormParser** — Печатные формы в квадратных скобках: поля и форматы. Тесты: language-features, syntax-conformance.
- **parserWords** — Наборы слов, по которым парсер узнаёт предложения и блоки.
- **statementParser** — Слова, на которых выражение обязано закончиться.
- **syntaxParser** — Строит tolerant syntax tree RSL на единственном общем потоке токенов. Тесты: editing-session, expression-checks, import-extractors, incremental-model-service, interactive-features, language-features и ещё 7.
- **syntaxTree** — Типы синтаксического дерева.
- **tokenStream** — Поток токенов парсера: положение, чтение, сообщения и узлы дерева.

## server/src/quality

- **complexity** — Сложность кода для читателя.
- **extractionAdvice** — Цельные блоки, которые можно вынести в процедуру.
- **fingerprint** — Постоянные номера замечаний: по ним отчёты сравнивают между собой. Тесты: quality-report.
- **hiddenStrings** — Отчёт без значений строк.
- **namelessValues** — Значения, которые просятся в константы: `== "EURIKZKA"`, `key == 27`.
- **problemFindings** — Сообщения Problems в отчёте о качестве.
- **qualityReport** — С этой сложности макрос пора делить, а не просто иметь в виду. Тесты: quality-report.
- **qualityText** — Отчёт текстом: для замечания в ревью, задачи или вопроса к ИИ. Тесты: quality-report.
- **qualityTypes** — Настройки из редактора или rsl-plus.json; негодное значение — по умолчанию. Тесты: quality-report.
- **repeatedCode** — Повторы внутри файла. Тесты: quality-report.
- **unitChecks** — Замечания отчёта о макросе: длинные условия, одинаковые ветки, SQL в цикле, закомментированный код.

## server/src/resolver

- **assignmentInference** — Тип переменной по присваиваниям, которые доходят до места вопроса.
- **classHierarchy** — Базы класса и поиск члена по ним.
- **classResolver** — Класс по имени: в файле, в Import, в проекте, среди встроенных.
- **codePlaces** — Где в программе стоит место: в каком макросе, классе и ветке — по дереву разбора. Тесты: class-member-diagnostics.
- **importContexts** — Полнота Import-контекста зависит от окружения документа целиком.
- **memberResolver** — Член после точки: класс получателя и сам член.
- **nameResolver** — Запись кэша разрешения имён: результат и интервал его действительности.
- **resolvedSymbol** — Типы ответов резолвера.
- **resolverPart** — Часть резолвера.
- **resolverParts** — Части одного резолвера и то, что у них общее.
- **returnTypeInference** — Тип результата процедуры: объявленный или выведенный по её return.
- **scopeCompletions** — Подсказки по областям видимости, после точки и в позиции типа.
- **scopeLookup** — Области видимости: цепочка от модуля к месту и объявления в ней. Тесты: language-features-extra.
- **tokenLookup** — Поиск по лексемам файла.
- **tokenResolver** — Что означает имя в этом месте файла: вход для перехода и подсветки.
- **variableTypes** — Тип переменной: написанный, из инициализатора, из присваивания.
- **withResolver** — Имена внутри With: `With (panel) Width = 800; End;` — это panel.Width.

## server/src/services

- **documentAnalysisService** — Сколько разборов разрешено запустить за один проход очереди. Тесты: editing-responsiveness, editing-session, incremental-model-service, parse-resume, parse-scheduling, performance-regressions и ещё 2.
- **documentChangeLog** — Где именно правили документ. Тесты: document-change-log.
- **documentEncoding** — Текст с диска вместо присланного клиентом с символами замены.
- **editorConfigService** — Отступ из .editorconfig. Тесты: format-settings.
- **fastDocumentSnapshot** — Лёгкий versioned snapshot: один lexer-проход, presentation кэшируется. Тесты: fast-completion-index, fast-completion-mutations, import-definition-path, import-extractors, import-file-definition, model-equivalence и ещё 7.
- **incrementalLex** — Токены документа после правки: пересчёт только изменённого места. Тесты: document-change-log, lexer-incremental-differential, lexer-incremental-fuzz, lexer.
- **incrementalModel** — Модель открытого файла с переиспользованием прошлой версии. Тесты: editing-session, incremental-model-service, incremental-parse, model-equivalence.
- **incrementalParse** — Инкрементальный разбор: переразбирается одна изменённая единица. Тесты: incremental-parse.
- **indexStorageService** — Каталог индекса этого запуска и право писать в него.
- **serverCapabilities** — Что сервер умеет: ответ на initialize. Тесты: rsl-files.
- **settingsService** — Хранит уже разрешённые клиентом настройки. Тесты: diagnostics-cache-lanes, problems-lifecycle, server-services.

## server/src/symbols

- **rslSymbol** — Символ RSL: объявление с видом, типом, диапазоном и детьми.
- **symbolRef** — Межфайловая идентичность объявления. Тесты: stable-reference-identity, symbol-ref.

## shared/protocol

- **dependencies** — Запросы панели зависимостей.
- **libraryPage** — Страница справки по модулю платформы: схема адреса и запрос текста.
- **navigation** — Запросы блока под курсором и заглушки модуля.
- **position** — Место и диапазон в файле.
- **quality** — Отчёт о качестве кода: что в файле стоит упростить.
- **requests** — Свои запросы расширения к серверу: параметры и ответ.
- **rslFiles** — Какие файлы проекта наблюдает редактор: одна маска для клиента и сервера.
- **serverStatus** — Запросы о состоянии сервера и индекса.
- **session** — Что клиент сообщает серверу при запуске и о смене файла.
- **settings** — Все настройки rslPlus: общие типы клиента и сервера.
- **structuralSearch** — Запросы поиска и замены по структуре.
