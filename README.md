# JS-Boy

Lies mich auf Deutsch: [README_de.md](./README_de.md)

JS-Boy is a browser-based Game Boy emulator UI with a custom JavaScript emulator core.

The `main` branch is the stable branch and is intended to back the GitHub Pages deployment of the project.

This branch includes the experimental Game Boy Color support developed on `feat/cgb-core`.

The project started as a single HTML file and was later split into a cleaner GitHub-friendly structure:

- `index.html` for markup
- `style.css` for the Game Boy UI styling
- `app.js` for UI wiring, i18n, ROM loading, and save import/export
- `lib/emulator.js` for the emulator core

## Features

- Game Boy-style browser UI
- ROM loading from the browser
- Save RAM import/export (`.sav`)
- Local save persistence via `localStorage`
- Basic multi-language UI support
  - German
  - English
- Custom emulator core with:
  - CPU
  - MMU
  - Timer
  - PPU
  - APU
  - Joypad
  - MBC1 / MBC3 / MBC5 support

## Project Structure

```text
.
|-- index.html
|-- style.css
|-- app.js
`-- lib/
    `-- emulator.js
```

## Running Locally

Because the app uses ES modules, you should serve it through a local web server instead of opening `index.html` directly as a file.

Example with Python:

```bash
python -m http.server 8000
```

Then open:

```text
http://localhost:8000
```

To test the Game Boy Color's DMG compatibility mode, open
`http://localhost:8000/?model=cgb` and load a monochrome ROM. The core API
selects the same console with `new GameBoy(canvas, { model: 'CGB' })`.
This profile models the CPU and I/O registers at cartridge entry. The divider
uses a fixed CGB A–E handoff phase. On hardware, the ROM header and palette
input during boot can change this phase. Automatic color palettes are still
incomplete.

## Controls

- D-pad: Arrow keys or `WASD`
- `A`: `Z`, `Y`, or `J`
- `B`: `X` or `K`
- `START`: `Enter`
- `SELECT`: Right Shift

## Current Emulator Status

This is still a work-in-progress emulator, but several important gaps have already been closed.

Recent improvements include:

- `ADD SP, r8` (`0xE8`) implemented
- delayed `EI` / IME enable behavior
- HALT bug handling for pending interrupts
- serial transfers shift one bit per clock and request an interrupt after eight bits. Native CGB mode also supports fast transfers
- with the link port disconnected, internal-clock transfers receive `$FF` and external-clock transfers wait
- basic MBC3 RTC register support
- MBC3 RTC persistence across reloads
- timer register synchronization
- deferred `TIMA` reload after overflow
- `LY` reset behavior on `FF44` writes
- OAM blocking during DMA
- VRAM / OAM access restrictions based on PPU mode
- CGB hardware mode scaffolding
- CGB VRAM / WRAM banking
- CGB BG / OBJ palette registers
- Read-only PCM12 / PCM34 register output from the four audio channels in both CGB modes
- DIV falling edges clock the audio length counters, sweep and volume envelopes
- CGB noise timing uses a prescaler and a 14-bit frequency counter
- initial CGB palette rendering for background and sprites
- CGB window line tracking
- HBlank DMA transfers one block per visible HBlank, and General Purpose DMA stalls the CPU

## Known Limitations

JS-Boy is not a cycle-accurate emulator yet.

Known gaps and risks include:

- compatibility is still incomplete across commercial ROMs
- PPU and DMA timing are improved, but still simplified
- CGB support is experimental and still inaccurate in several hardware details
- VRAM DMA bus conflicts and speed-switch transition timing are approximate
- MBC3 RTC support is basic, not fully hardware-accurate
- some cartridge types are still unsupported
- exact audio channel timing and revision-specific PCM read quirks are still incomplete

## UI Language Support

The UI can be switched between German and English from the language selector in the right-side panel.

Currently translated:

- splash text
- storage / controls panel labels
- ROM loading label
- CPU status heading
- save / load status messages

## Saving

JS-Boy stores save RAM in `localStorage` per ROM checksum.

For MBC3 cartridges, RTC state is also stored separately in `localStorage`.

## Development Notes

The emulator core currently lives in:

- [lib/emulator.js](./lib/emulator.js)

The UI entry points are:

- [index.html](./index.html)
- [style.css](./style.css)
- [app.js](./app.js)

## Tests

Run the regression tests with Node.js 24. Set `JSBOY_TEST_ROMS` to a local
checkout of [Blargg's test ROMs](https://github.com/retrio/gb-test-roms)
to run instruction and memory timing tests and all 12 sound ROMs for each model (DMG and CGB).

```sh
node --test tests/*.test.mjs

git clone https://github.com/retrio/gb-test-roms.git /tmp/gb-test-roms
git -C /tmp/gb-test-roms checkout c240dd7d700e5c0b00a7bbba52b53e4ee67b5f15
JSBOY_TEST_ROMS=/tmp/gb-test-roms node --test tests/*.test.mjs
```

For OAM DMA, LCD, STAT, DMG boot timing and I/O registers, extract [Mooneye 31510e1](https://gekkio.fi/files/mooneye-test-suite/mts-20260714-0944-31510e1/mts-20260714-0944-31510e1.zip) and point
`JSBOY_MOONEYE_ROMS` at the directory containing `acceptance/`.
The native CGB test run sets the cartridge flag and recomputes its header checksum
in memory. The DMG and CGB DMG compatibility runs use the original ROM bytes.

```sh
JSBOY_MOONEYE_ROMS=/tmp/mts-20260714-0944-31510e1 node --test tests/mooneye-timing.test.mjs
```

For the CGB pulse, noise and DIV-APU timing tests, extract [the v7.0 test ROM archive](https://github.com/c-sp/game-boy-test-roms/releases/tag/v7.0)
and point `JSBOY_SAMESUITE_ROMS` at the `same-suite` directory containing `apu/`.
The tests use the unmodified [SameSuite](https://github.com/LIJI32/SameSuite) ROMs.

```sh
JSBOY_SAMESUITE_ROMS=/tmp/same-suite node --test tests/sound-registers.test.mjs
```

## License

No license has been added yet.
