# Неразрешённые Import на rsmacro (после 1.5)

Прогон `rsl-plus check` по всем 5830 файлам с `--library D:/Achumakov/RS-Bank.macro/Mac`, 2026-12-11.

| Прогон | Неполный контекст | Ошибок |
|---|---|---|
| 1.3.2, без библиотеки | 5627 | 244 |
| 1.4, без библиотеки | 5050 | 6 |
| 1.4, с библиотекой поставки | 2963 | 6 |

Что осталось. Поиск модуля по Import смотрит только `.mac`, поэтому:

- **`.d32`** — библиотеки на C (`trlocale`, `trsl`, `strlibr`, `fileop`, `osfile`). Состава у них в тексте нет; чтобы не делать контекст неполным, их надо признавать как «внешний модуль без описания» и брать имена из справки, если она есть.
- **`.inc`, `.ext`, `.macro`** — текстовые модули с другим расширением (`dlcnst.inc`, `fitools.ext`). Их можно искать так же, как `.mac`.
- **нет нигде** — модуль не найден ни в проекте, ни в поставке: либо его нет в репозитории, либо это модуль платформы, которого нет в каталоге (`XmlRpcInter`, `WldInter`).

Это кандидат в следующий пункт плана (не входит в 1.5).

| Модуль | Файлов | Состояние | Где нашёлся |
|---|---|---|---|
| `trlocale.d32` | 1756 | не найден | .d32 — Mac/Cb/trlocale.d32 |
| `funk` | 650 | неоднозначен | .macro — RS-Bank.work/Dlng/forex/FUNK.macro |
| `trsl` | 545 | не найден | .d32 — RS-Bank.work/library/trsl.d32 |
| `osfile.d32` | 502 | не найден | .d32 — Mac/Cb/osfile.d32 |
| `XmlRpcInter` | 490 | не найден | нет нигде |
| `fileop` | 450 | не найден | .d32 — Mac/Cb/fileop.d32 |
| `dlcnst.inc` | 366 | не найден | .inc — Mac/DLNG/dlcnst.inc |
| `WldInter` | 301 | не найден | нет нигде |
| `osfile` | 243 | не найден | .d32 — Mac/Cb/osfile.d32 |
| `funk.mac` | 214 | неоднозначен | .macro — RS-Bank.work/Dlng/forex/FUNK.macro |
| `strlibr` | 197 | не найден | .d32 — RS-Bank.work/library/STRLIBR.D32 |
| `dlcarry.inc` | 173 | не найден | .inc — Mac/DLNG/dlcarry.inc |
| `lgs` | 119 | не найден | .d32 — Mac/VOLOGDA/lgs.d32 |
| `rcard` | 107 | не найден | .d32 — RS-Bank.work/library/rcard.d32 |
| `_RSForms` | 104 | не найден | .d32 — Mac/_RSForms.d32 |
| `socket` | 95 | не найден | .d32 — RS-Bank.work/library/socket.d32 |
| `HMACSHA256` | 87 | не найден | .d32 — RS-Bank.work/library/HMACSHA256.d32 |
| `gtconst.inc` | 86 | не найден | .inc — Mac/RSGate_r20/gtconst.inc |
| `acc_crd` | 61 | неоднозначен | .mac .macro — Mac/Loans/CRD/ACC_CRD.MAC |
| `paxsp30srv` | 54 | не найден | .d32 — RS-Bank.work/library/paxsp30srv.d32 |
| `xlsclips` | 54 | не найден | .d32 — RS-Bank.work/library/xlsclips.d32 |
| `doctor` | 52 | не найден | .d32 — RS-Bank.work/library/DOCTOR.D32 |
| `lgxs` | 46 | не найден | .d32 — RS-Bank.work/library/lgxs.d32 |
| `fitools.ext` | 33 | не найден | .ext — RS-Bank.work/library/FITOOLS.EXT |
| `rststdll` | 30 | не найден | .d32 — RS-Bank.work/library/rststdll.d32 |
| `ACC_CRD` | 29 | неоднозначен | .mac .macro — Mac/Loans/CRD/ACC_CRD.MAC |
| `rsdhook` | 22 | не найден | .d32 — RS-Bank.work/library/rsdhook.d32 |
| `acc_crd.mac` | 22 | неоднозначен | .mac — Mac/Loans/CRD/ACC_CRD.MAC |
| `dtb` | 18 | не найден | .d32 — RS-Bank.work/library/DTB.D32 |
| `Printer` | 16 | не найден | .d32 — Mac/DEPOSITR/printer.d32 |
| `wldinter` | 13 | не найден | нет нигде |
| `tsric32` | 11 | не найден | .d32 — RS-Bank.work/library/tsric32.d32 |
| `lom` | 8 | не найден | .d32 — RS-Bank.work/library/lom.d32 |
| `dbfTOora.d32` | 7 | не найден | нет нигде |
| `FUNK` | 5 | неоднозначен | .macro — RS-Bank.work/Dlng/forex/FUNK.macro |
| `check_gesv` | 4 | неоднозначен | .macro — RS-Bank.work/loans/crd/check_gesv.macro |
| `RcbExecProc` | 4 | не найден | нет нигде |
| `PostContInter` | 3 | не найден | нет нигде |
| `dsklibr` | 2 | не найден | .d32 — Mac/VOLOGDA/DSKLIBR.D32 |
| `unzip` | 2 | не найден | .d32 — RS-Bank.work/library/unzip.d32 |
| `xmlrpcinter` | 2 | не найден | нет нигде |
| `buxlib.mac` | 1 | неоднозначен | .macro — RS-Bank.work/Dlng/forex/buxlib.macro |
| `kl_z` | 1 | не найден | нет нигде |
| `templs` | 1 | не найден | нет нигде |
| `Rate_kase.mac` | 1 | не найден | нет нигде |
| `Tsric32` | 1 | не найден | .d32 — RS-Bank.work/library/tsric32.d32 |
| `clip` | 1 | не найден | .d32 — RS-Bank.work/library/clip.d32 |
| `Doclib` | 1 | не найден | нет нигде |
| `NtgInter` | 1 | не найден | нет нигде |
| `KFGD_oprlib` | 1 | не найден | нет нигде |
