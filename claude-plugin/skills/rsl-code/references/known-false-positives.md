# Известные ложные срабатывания

Плагин RSL-plus 1.4 прогнали по всему рабочему проекту (5830 файлов). Из
244 ошибок настоящими оказались 4, остальное исправлено в 1.4: это теперь
предупреждения или вовсе не сообщения. Если у пользователя старая версия
плагина (`$R index status` показывает `pluginVersion`), такие сообщения
ещё бывают ошибками — кодом их не считать.

| Сообщение (код правила) | Пример | Почему не ошибка |
|---|---|---|
| `macro-file-name-too-long` | `Import UNTCollectorTransactionUtils;` | Современный RSL длину имени не проверяет. В 1.4 правило выключено |
| `trailing-comma`, `expected-variable-name`, `empty-declarator`, `empty-declaration` | `var a, b, ;`, `ARRAY a,, b;`, `var;` | Интерпретатор принимает. В 1.4 — предупреждение |
| `expected-parameter`, `special-name-parameter` | `macro F(null, this)` | `null` и `this` — допустимые имена. В 1.4 — предупреждение |
| `local-visibility-violation` на параметре класса | `class C(rec_id)` + `var rec_id;` в модуле | Метод читает переменную модуля. В 1.4 — предупреждение `class-parameter-in-method` |
| `use-before-declaration` | `record P(party);` | В скобках имя структуры, а не переменная |
| `expected-file-name` | `file F("") txt;` | Имя задаётся позже через `Open` |
| `unclosed-string`, `unclosed-comment` после последнего `END;` | хвост файла после `end.` | После завершающего END интерпретатор ничего не читает |
| `extra-end` | `if (a) if (b) X; end; end;` в одной строке | Ошибка разбора в 1.3, исправлена в 1.4 |
| десятки ошибок в одном файле | `retail/BSO_Report.mac` | Это XLSX с расширением `.mac`. В 1.4 — одно предупреждение `binary-file` |

## Настоящие ошибки рабочего проекта (на 11.12.2026)

На эти файлы плагин показывает ошибки обоснованно. Если правка их не
касается, не исправляй их попутно, а назови пользователю.

- `custom/RepPaymentFilials.mac:52–53` — `4OnError`, лишний символ;
- `loans/crd/crd_compl.mac:441`, `:490` — нет `;` после строки запроса;
- `retail/count_clients_on_date.mac:16` — нет `;` после `AccCount = …`;
- `sql-parameter-missing`, с версии 1.5 ошибка — 11 запросов в 10 файлах:
  `Dlng/secur/secur_risk.mac`, `custom/smarthandler.mac`, `cb/convmfo.mac`…
