# Monitor Input — StreamDock / MiraBox plugin

A StreamDock (MiraBox) plugin that switches the active monitor input via DDC/CI
(VCP `0x60`, Input Source) from a StreamDock key.

- **Windows 10/11 x64** — via the bundled `dxva2` helper (`ddc-helper.exe`), no administrator rights required.
- **macOS** — Apple Silicon (macOS 15+) via `m1ddc`; Intel (macOS 14+) via `ddcctl`.

## Actions

| Action | UUID | What it does |
|---|---|---|
| Monitor → USB-C | `com.monitor.input.usbc` | Switches the monitor to USB-C / Type-C |
| Monitor → DisplayPort | `com.monitor.input.dp` | Switches to DisplayPort |
| Monitor → HDMI 1 | `com.monitor.input.hdmi1` | Switches to HDMI 1 |
| Monitor → HDMI 2 | `com.monitor.input.hdmi2` | Switches to HDMI 2 |

Each action is a separate key; in the Property Inspector you can change the monitor,
target input, code scheme and key design.

## Features

- 4 Qt-compatible key designs: `neon`, `minimal`, `terminal`, `glass`.
- Key status indicators: `ACTIVE`, `SENDING`, `SWITCHED`, `ERROR` plus the outgoing code `0x..`.
- Monitor picker populated with DDC/CI devices (resolution, current input and a
  "no DDC/CI" marker) with a refresh button in the Property Inspector.
- VCP `0x60` code schemes:
  - **Auto** — detects the scheme from the current value and the capability string;
  - **MCCS standard** — `USB-C=16, DP=15, HDMI1=17, HDMI2=18`;
  - **TCL / MStar** — `USB-C=8, DP=7, HDMI1=5, HDMI2=6`;
  - **Custom value** — any number 0–255 (decimal or `0x..`).
- Works with monitors currently showing another computer/input: on macOS it uses
  `m1ddc display list all`; on Windows it identifies monitors by EDID and writes by a
  stable monitor ID.

### TCL 34C2A quirk

This monitor advertises `60( 11 12 0F 10)` in its capability string, but reports the
current input as `0x07` on DisplayPort and ignores `0x10`/`0x0F` writes. In practice,
switching works with values `0x05–0x08` (HDMI1=5, HDMI2=6, DP=7, USB-C=8). The Auto
scheme detects this when the reported value is missing from the capability list (and
also for the `34C2A` model), but you can select the scheme manually as well.

## Installation

Clone or copy this repository into the Stream Dock plugins directory **named
`com.monitor.input.sdPlugin`**, then restart Stream Dock.

**Windows (PowerShell):**

```powershell
git clone https://github.com/gravity-ds/mirabox-monitor-input.git "$env:APPDATA\HotSpot\StreamDock\plugins\com.monitor.input.sdPlugin"
```

**macOS:**

```bash
git clone https://github.com/gravity-ds/mirabox-monitor-input.git \
  "$HOME/Library/Application Support/HotSpot/StreamDock/plugins/com.monitor.input.sdPlugin"
```

Alternatively, unpack an archive manually into the
`plugins/com.monitor.input.sdPlugin` folder. After restarting Stream Dock, the
**Monitor Input** category appears in the actions list.

## Property Inspector

- **Monitor** — a specific monitor or "Auto" (first one with working DDC/CI and VCP 0x60 support).
- **Input** — USB-C / DisplayPort / HDMI 1 / HDMI 2.
- **Input codes** — Auto / MCCS standard / TCL-MStar / Custom value.
- **Preview** — which value (`0x..`) and which scheme will be sent.
- **Key design** — Neon, Minimal, Terminal, Glass.
- **Status** — platform, backend, detected monitors and DDC/CI errors.

## Requirements

- Stream Dock 3.10.188.226+ (Node.js 20 is embedded in Stream Dock).
- **DDC/CI** enabled in the monitor's OSD menu.
- Windows: x64, Windows 10/11.
- macOS: Apple Silicon + macOS 15+ (`m1ddc`) or Intel + macOS 14+ (`ddcctl`).

## Building the Windows helper

Requires the .NET 10 SDK and MSVC Build Tools (for NativeAOT):

```powershell
dotnet publish src\ddc-helper.csproj -c Release -r win-x64 -o plugin\bin\win32
```

Quick check:

```powershell
plugin\bin\win32\ddc-helper.exe list
plugin\bin\win32\ddc-helper.exe set "edid:TCL3405:2609EDJ000002" 8
```

## Tests

```powershell
node tests\ddc-parse-test.js        # m1ddc/ddcctl output parsers
node tests\mock-streamdock-test.js  # mock Stream Dock WebSocket (registration, keyDown, designs)
```

`mock-streamdock-test.js` sends the current DisplayPort value (`7`) to the TCL monitor,
so it does not change the active input.

## Structure

```
manifest.json / package.json / ru.json / en.json
images/                      # action icons 72/144, plugin 128, category 48
plugin/
  index.js                   # Stream Dock WebSocket, settings, SVG rendering, key logic
  ddc.js                     # cross-platform backend (Windows / macOS)
  bin/win32/ddc-helper.exe   # Windows DDC/CI helper (NativeAOT)
  bin/mac/m1ddc|ddcctl       # macOS helpers + licenses in bin/mac/licenses/
propertyInspector/           # HTML/JS settings panel
src/                         # Windows helper sources (C#)
tests/                       # Node tests
```

## Third-party licenses

- `plugin/bin/mac/m1ddc` — [m1ddc](https://github.com/waydabber/m1ddc), MIT; license text in `plugin/bin/mac/licenses/m1ddc-LICENSE.txt`.
- `plugin/bin/mac/ddcctl` — [kfix/ddcctl](https://github.com/kfix/ddcctl), GPL-3.0; license text in `plugin/bin/mac/licenses/ddcctl-LICENSE.txt`.

## Limitations

- Switching only works while the monitor responds to DDC/CI. After switching to another
  input, some monitors stop answering DDC/CI on the inactive cable — use the monitor's
  own menu/joystick to bring such a monitor back.
- The bundled `m1ddc` binary targets macOS 15+; on older macOS Apple Silicon you will
  need to rebuild `m1ddc` from source.
- Portable monitors without DDC/CI (for example, `12.3FHD`) are listed but marked
  "no DDC/CI".
