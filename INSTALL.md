# CDRisk — какую инструкцию открывать

Установщиков два, под разные АТС. Они независимы: каждый едет в своём архиве со
своей инструкцией, общее у них только само приложение.

| Ваша АТС | Инструкция | Установщик |
|---|---|---|
| **FreePBX** (любой версии) | [docs/INSTALL-FREEPBX.md](docs/INSTALL-FREEPBX.md) | `sudo ./install-freepbx.sh` |
| **Asterisk без FreePBX** | [docs/INSTALL-ASTERISK.md](docs/INSTALL-ASTERISK.md) | `sudo ./install-asterisk.sh` |

Разница ровно одна: на FreePBX запись CDR и CEL в базу уже настроена, и
установщик **не трогает конфигурацию АТС** — только читает доступ к базе из
конфигов FreePBX. На чистом Asterisk настраивать запись обычно некому, поэтому
второе издание умеет сделать это само: создаёт таблицы `cdr` и `cel`, ODBC-
источник и секции в `/etc/asterisk/{res_odbc,cdr_adaptive_odbc,cel,cel_odbc}.conf`
(каждый файл — с резервной копией). Отключается флагом `--no-setup-cdr`.

Не уверены, что стоит на машине:

```bash
sudo ./install.sh          # определит FreePBX и запустит нужное издание
sudo ./install.sh --check  # или просто покажет отчёт о готовности
```

Сборка архивов для переноса на АТС:

```bash
./bin/package.sh --edition freepbx     # cdrisk-freepbx-<версия>.tar.gz
./bin/package.sh --edition asterisk    # cdrisk-asterisk-<версия>.tar.gz
./bin/package.sh                       # оба
```
