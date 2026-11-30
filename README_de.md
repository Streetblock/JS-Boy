# JS-Boy

Read me in English: [README.md](./README.md)

JS-Boy ist eine browserbasierte Game-Boy-Oberflaeche mit einem eigenen Emulator-Kern in JavaScript.

Der stabile Branch `main` ist als Grundlage fuer die Veroeffentlichung des Projekts auf GitHub Pages vorgesehen.

Dieser Branch enthaelt die experimentelle Game-Boy-Color-Unterstuetzung aus `feat/cgb-core`.

Das Projekt begann als einzelne HTML-Datei und wurde spaeter in eine sauberere, GitHub-taugliche Struktur aufgeteilt:

- `index.html` fuer das Markup
- `style.css` fuer das Game-Boy-UI-Styling
- `app.js` fuer UI-Logik, i18n, ROM-Loading und Save-Import/Export
- `lib/emulator.js` fuer den Emulator-Kern

## Features

- Game-Boy-UI im Browser
- ROM-Loading im Browser
- Save-RAM-Import/Export (`.sav`)
- lokale Save-Persistenz ueber `localStorage`
- einfacher Multi-Language-Support fuer die UI
  - Deutsch
  - Englisch
- eigener Emulator-Kern mit:
  - CPU
  - MMU
  - Timer
  - PPU
  - APU
  - Joypad
  - MBC1 / MBC3 / MBC5 Support

## Projektstruktur

```text
.
|-- index.html
|-- style.css
|-- app.js
`-- lib/
    `-- emulator.js
```

## Lokal starten

Da die App ES-Module verwendet, solltest du sie ueber einen lokalen Webserver starten statt `index.html` direkt als Datei zu oeffnen.

Beispiel mit Python:

```bash
python -m http.server 8000
```

Dann im Browser oeffnen:

```text
http://localhost:8000
```

Für einen Test im DMG-Kompatibilitätsmodus des Game Boy Color
`http://localhost:8000/?model=cgb` öffnen und ein Monochrom-ROM laden.
Die API wählt dieselbe Konsole mit `new GameBoy(canvas, { model: 'CGB' })`.
Das Profil bildet die CPU- und I/O-Register beim Start des ROMs nach. Der
Taktteiler nutzt eine feste Startphase für CGB A–E. Auf der Hardware können
der ROM-Header und die Palettenwahl beim Start diese Phase verschieben.
Automatische Farbpaletten sind noch unvollständig.

## Steuerung

- Steuerkreuz: Pfeiltasten oder `WASD`
- `A`: `Z`, `Y` oder `J`
- `B`: `X` oder `K`
- `START`: `Enter`
- `SELECT`: rechte Umschalttaste

## Aktueller Emulator-Stand

Der Emulator ist weiterhin Work in Progress, aber mehrere wichtige Luecken wurden bereits geschlossen.

Juengere Verbesserungen:

- `ADD SP, r8` (`0xE8`) implementiert
- verzoegertes `EI` / IME-Enable-Verhalten
- HALT-Bug-Behandlung bei pending Interrupts
- Serielle Transfers übertragen ein Bit pro Takt und lösen nach acht Bits einen Interrupt aus. Der CGB-Modus unterstützt auch den schnellen seriellen Takt.
- Bei offenem Link-Port empfängt die Konsole mit internem Takt `$FF`. Mit externem Takt wartet sie auf Taktflanken.
- grundlegender MBC3-RTC-Register-Support
- MBC3-RTC-Persistenz ueber Reloads hinweg
- Synchronisierung von Timer-Register-Schreibzugriffen
- verzoegertes `TIMA`-Reload nach Overflow
- korrektes `LY`-Reset-Verhalten bei `FF44`-Writes
- OAM-Blockierung waehrend DMA
- VRAM-/OAM-Zugriffsbeschraenkungen je nach PPU-Mode
- CGB-Hardware-Mode-Scaffolding
- CGB-VRAM-/WRAM-Banking
- CGB-BG-/OBJ-Palettenregister
- Schreibgeschützte PCM12- und PCM34-Register mit den Werten der vier Audiokanäle in beiden CGB-Modi
- Fallende DIV-Flanken takten die Längenzähler, den Frequenz-Sweep und die Lautstärkehüllkurven
- Der CGB-Rauschkanal nutzt einen Vorteiler und einen 14-Bit-Frequenzzähler
- erste CGB-Palettenausgabe fuer Background und Sprites
- separates Window-Line-Tracking fuer CGB
- HBlank-DMA uebertraegt einen Block pro sichtbarem HBlank, General-Purpose-DMA haelt die CPU an

## Bekannte Einschraenkungen

JS-Boy ist noch kein cycle-accurate Emulator.

Bekannte Luecken und Risiken:

- Kompatibilitaet ist fuer kommerzielle ROMs noch unvollstaendig
- PPU- und DMA-Timing wurden verbessert, sind aber weiter vereinfacht
- CGB-Support ist experimentell und in mehreren Hardware-Details noch ungenau
- Buskonflikte bei VRAM-DMA und der Uebergang beim Geschwindigkeitswechsel sind angenaehert
- MBC3-RTC-Support ist grundlegend, aber nicht voll hardwaregenau
- einige Cartridge-Typen sind weiterhin nicht unterstuetzt
- Exaktes Timing der Audiokanäle und revisionsabhängige PCM-Leseeffekte sind noch unvollständig

## UI-Sprachsupport

Die UI kann ueber den Sprachwaehler im rechten Panel zwischen Deutsch und Englisch umgeschaltet werden.

Aktuell uebersetzt:

- Splash-Text
- Ueberschriften und Labels in Storage/Controls
- ROM-Load-Label
- CPU-Status-Ueberschrift
- Save-/Load-Statusmeldungen

## Speichern

JS-Boy speichert Save-RAM pro ROM-Checksumme in `localStorage`.

Fuer MBC3-Cartridges wird zusaetzlich der RTC-Zustand separat in `localStorage` gespeichert.

## Entwicklungshinweise

Der Emulator-Kern liegt aktuell in:

- [lib/emulator.js](./lib/emulator.js)

Die UI-Einstiegspunkte sind:

- [index.html](./index.html)
- [style.css](./style.css)
- [app.js](./app.js)

## Tests

Die Regressionstests laufen unter Node.js 24. Setze `JSBOY_TEST_ROMS` auf einen
lokalen Checkout von [Blarggs Test-ROMs](https://github.com/retrio/gb-test-roms),
um das Befehls- und Speicher-Timing und alle zwölf Sound-ROMs je Modell (DMG und CGB) zu prüfen.

```sh
node --test tests/*.test.mjs

git clone https://github.com/retrio/gb-test-roms.git /tmp/gb-test-roms
git -C /tmp/gb-test-roms checkout c240dd7d700e5c0b00a7bbba52b53e4ee67b5f15
JSBOY_TEST_ROMS=/tmp/gb-test-roms node --test tests/*.test.mjs
```

Für die Tests zu OAM-DMA, LCD, STAT, DMG-Starttiming und I/O-Registern [Mooneye 31510e1](https://gekkio.fi/files/mooneye-test-suite/mts-20260714-0944-31510e1/mts-20260714-0944-31510e1.zip) entpacken.
`JSBOY_MOONEYE_ROMS` bezeichnet den Ordner, der `acceptance/` enthält.
Für den nativen CGB-Lauf setzt der Test das Cartridge-Flag und berechnet die
Header-Prüfsumme im Arbeitsspeicher neu. Die Tests für DMG und den
DMG-Kompatibilitätsmodus des CGB verwenden die Original-ROMs.

```sh
JSBOY_MOONEYE_ROMS=/tmp/mts-20260714-0944-31510e1 node --test tests/mooneye-timing.test.mjs
```

Für die CGB-Tests zu Pulskanälen, Rauschkanal und DIV-APU das [Test-ROM-Archiv v7.0](https://github.com/c-sp/game-boy-test-roms/releases/tag/v7.0)
entpacken und `JSBOY_SAMESUITE_ROMS` auf den Ordner `same-suite` mit `apu/`
setzen. Die Tests verwenden die unveränderten [SameSuite-ROMs](https://github.com/LIJI32/SameSuite).

```sh
JSBOY_SAMESUITE_ROMS=/tmp/same-suite node --test tests/sound-registers.test.mjs
```

## Lizenz

Aktuell wurde noch keine Lizenz hinzugefuegt.
