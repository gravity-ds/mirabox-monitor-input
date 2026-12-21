# Monitor Input — StreamDock / MiraBox plugin

Плагин для **StreamDock (MiraBox)**, который переключает активный вход монитора по
DDC/CI (VCP `0x60`, Input Source) с кнопки панели.

- **Windows 10/11 x64** — через встроенный `dxva2`-хелпер (`ddc-helper.exe`), без прав администратора.
- **macOS** — Apple Silicon (macOS 15+) через `m1ddc`; Intel (macOS 14+) через `ddcctl`.

## Действия

| Действие | UUID | Что делает |
|---|---|---|
| Monitor → USB-C | `com.monitor.input.usbc` | Переключает монитор на USB-C / Type-C |
| Monitor → DisplayPort | `com.monitor.input.dp` | На DisplayPort |
| Monitor → HDMI 1 | `com.monitor.input.hdmi1` | На HDMI 1 |
| Monitor → HDMI 2 | `com.monitor.input.hdmi2` | На HDMI 2 |

Каждое действие — отдельная кнопка; в Property Inspector можно поменять монитор,
целевой вход, схему кодов и дизайн кнопки.

## Возможности

- 4 Qt-совместимых дизайна кнопки: `neon`, `minimal`, `terminal`, `glass`.
- Статусы на кнопке: `ACTIVE`, `SENDING`, `SWITCHED`, `ERROR` + отправляемый код `0x..`.
- Выбор монитора из списка DDC/CI-устройств (с разрешением, текущим входом и пометкой
  «DDC/CI нет»), обновление списка из Property Inspector.
- Схемы кодов VCP `0x60`:
  - **Авто** — определяет схему по текущему значению и capability-строке;
  - **Стандарт MCCS** — `USB-C=16, DP=15, HDMI1=17, HDMI2=18`;
  - **TCL / MStar** — `USB-C=8, DP=7, HDMI1=5, HDMI2=6`;
  - **Своё значение** — любое число 0–255 (десятичное или `0x..`).
- Поддержка мониторов, показывающих другой компьютер/вход: на macOS используется
  `m1ddc display list all`, на Windows — EDID-идентификация и запись по сохранённому ID.

### Особенность TCL 34C2A

В строке возможностей монитор заявляет `60( 11 12 0F 10)`, но на DisplayPort читает
текущий вход как `0x07`, а команды `0x10`/`0x0F` игнорирует. Фактически переключение
работает значениями `0x05–0x08` (HDMI1=5, HDMI2=6, DP=7, USB-C=8). Схема «Авто»
определяет это по несовпадению текущего значения со списком из capability-строки (и
по модели `34C2A`), но схему можно выбрать и вручную.

## Установка

Скопируйте/склонируйте репозиторий в каталог плагинов Stream Dock **под именем
`com.monitor.input.sdPlugin`** и перезапустите Stream Dock.

**Windows (PowerShell):**

```powershell
git clone https://github.com/gravity-ds/mirabox-monitor-input.git "$env:APPDATA\HotSpot\StreamDock\plugins\com.monitor.input.sdPlugin"
```

**macOS:**

```bash
git clone https://github.com/gravity-ds/mirabox-monitor-input.git \
  "$HOME/Library/Application Support/HotSpot/StreamDock/plugins/com.monitor.input.sdPlugin"
```

Либо распакуйте архив вручную в папку `plugins/com.monitor.input.sdPlugin`.
После перезапуска Stream Dock появится категория **Monitor Input**.

## Property Inspector

- **Монитор** — конкретный монитор или «Авто» (первый с рабочим DDC/CI и поддержкой VCP 0x60).
- **Вход** — USB-C / DisplayPort / HDMI 1 / HDMI 2.
- **Коды входа** — Авто / Стандарт MCCS / TCL-MStar / Своё значение.
- **Превью** — какое значение (`0x..`) и по какой схеме будет отправлено.
- **Дизайн кнопки** — Neon, Minimal, Terminal, Glass.
- **Статус** — платформа, backend, найденные мониторы и ошибки DDC/CI.

## Требования

- Stream Dock 3.10.188.226+ (Node.js 20 встроен в Stream Dock).
- Включённая опция **DDC/CI** в OSD-меню монитора.
- Windows: x64, Windows 10/11.
- macOS: Apple Silicon + macOS 15+ (`m1ddc`) или Intel + macOS 14+ (`ddcctl`).

## Сборка Windows-хелпера

Нужен .NET 10 SDK и MSVC Build Tools (для NativeAOT):

```powershell
dotnet publish src\ddc-helper.csproj -c Release -r win-x64 -o plugin\bin\win32
```

Проверка:

```powershell
plugin\bin\win32\ddc-helper.exe list
plugin\bin\win32\ddc-helper.exe set "edid:TCL3405:2609EDJ000002" 8
```

## Тесты

```powershell
node tests\ddc-parse-test.js        # парсеры вывода m1ddc/ddcctl
node tests\mock-streamdock-test.js  # мок WebSocket Stream Dock (регистрация, keyDown, дизайны)
```

Тест `mock-streamdock-test.js` отправляет текущее значение DisplayPort (`7`) на TCL,
поэтому не меняет активный вход.

## Структура

```
manifest.json / package.json / ru.json / en.json
images/                      # иконки действий 72/144, plugin 128, category 48
plugin/
  index.js                   # WebSocket Stream Dock, настройки, SVG-рендер, логика кнопок
  ddc.js                     # кроссплатформенный backend (Windows / macOS)
  bin/win32/ddc-helper.exe   # Windows DDC/CI хелпер (NativeAOT)
  bin/mac/m1ddc|ddcctl       # macOS хелперы + лицензии в bin/mac/licenses/
propertyInspector/           # HTML/JS панель настроек
src/                         # исходники Windows-хелпера (C#)
tests/                       # Node-тесты
```

## Лицензии сторонних компонентов

- `plugin/bin/mac/m1ddc` — [m1ddc](https://github.com/waydabber/m1ddc), MIT; текст лицензии в `plugin/bin/mac/licenses/m1ddc-LICENSE.txt`.
- `plugin/bin/mac/ddcctl` — [kfix/ddcctl](https://github.com/kfix/ddcctl), GPL-3.0; текст лицензии в `plugin/bin/mac/licenses/ddcctl-LICENSE.txt`.

## Ограничения

- Переключение возможно только если монитор отвечает на DDC/CI. После ухода на другой
  вход некоторые мониторы перестают принимать DDC/CI по неактивному кабелю — вернуть
  такой монитор можно только его меню/джойстиком.
- `m1ddc` из комплекта собран для macOS 15+; на более старой macOS Apple Silicon
  потребуется пересобрать `m1ddc` из исходников.
- Портативные мониторы без DDC/CI (например, `12.3FHD`) в списке видны, но помечены
  «DDC/CI нет».
