import assert from 'node:assert/strict';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

function loadCgb(program = [], cartridgeFlag = 0x80) {
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
            putImageData() {},
        }),
    }, { model: 'CGB' });
    const rom = new Uint8Array(32768);
    rom[0x143] = cartridgeFlag;
    rom.set(program, 0x100);
    game.loadRom(rom);
    game.isRunning = true;
    return game;
}

function prepareDma(mmu, source = 0xc000, destination = 0x8000) {
    mmu.writeByte(0xff51, source >> 8);
    mmu.writeByte(0xff52, source & 0xff);
    mmu.writeByte(0xff53, destination >> 8);
    mmu.writeByte(0xff54, destination & 0xff);
    mmu.writeByte(source, 0x42);
    mmu.writeByte(source + 16, 0x43);
}

test('CGB reads unused TAC bits high', () => {
    const { mmu } = loadCgb();
    assert.equal(mmu.readByte(0xff07), 0xf8);
    mmu.writeByte(0xff07, 0x05);
    assert.equal(mmu.readByte(0xff07), 0xfd);
    mmu.writeByte(0xff07, 0xf8);
    assert.equal(mmu.readByte(0xff07), 0xf8);
});

for (const [palette, index, data] of [['BG', 0xff68, 0xff69], ['OBJ', 0xff6a, 0xff6b]]) {
    test(`CGB ${palette} palette blocks CPU data access during pixel transfer`, () => {
        const game = loadCgb();
        const { mmu } = game;
        assert.equal(mmu.readCpuByte(0xff41) & 3, 2);

        // Seed both sides of the wrap and one address for a write without auto-increment.
        mmu.writeCpuByte(index, 0xbf);
        for (const value of [0x12, 0x34, 0x56]) mmu.writeCpuByte(data, value);
        assert.equal(mmu.readCpuByte(index), 0xc2);

        game.advanceComponents(88);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
        mmu.writeCpuByte(index, 0xbf);
        assert.equal(mmu.readCpuByte(data), 0xff);
        assert.equal(mmu.readCpuByte(index), 0xff, 'a blocked read does not advance the index');
        mmu.writeCpuByte(data, 0xa1);
        assert.equal(mmu.readCpuByte(index), 0xc0, 'a blocked write wraps the index');
        assert.equal(mmu.readCpuByte(data), 0xff);
        assert.equal(mmu.readCpuByte(index), 0xc0);
        mmu.writeCpuByte(data, 0xa2);
        assert.equal(mmu.readCpuByte(index), 0xc1);
        mmu.writeCpuByte(index, 0x01);
        mmu.writeCpuByte(data, 0xa3);
        assert.equal(mmu.readCpuByte(index), 0x41, 'a blocked write follows the auto-increment flag');

        game.advanceComponents(168);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 0);
        for (const [address, value] of [[0x3f, 0x12], [0, 0x34], [1, 0x56]]) {
            mmu.writeCpuByte(index, address);
            assert.equal(mmu.readCpuByte(data), value, `palette byte ${address} survives the blocked write`);
        }
        mmu.writeCpuByte(data, 0x78);
        assert.equal(mmu.readCpuByte(data), 0x78, 'writes work again during HBlank');
    });
}

test('CGB picks the first opaque OBJ pixel before applying background priority', () => {
    const game = loadCgb();
    const { mmu, ppu } = game;
    mmu.writeCpuByte(0xff40, 0);

    // Solid blue BG, red OBJ with a transparent second pixel, solid green OBJ.
    for (let row = 0; row < 8; row++) {
        mmu.writeCpuByte(0x8000 + row * 2, 0xff);
        mmu.writeCpuByte(0x8010 + row * 2, 0xbf);
        mmu.writeCpuByte(0x8021 + row * 2, 0xff);
    }
    mmu.writeCpuByte(0xff68, 0x83);
    mmu.writeCpuByte(0xff69, 0x7c);
    mmu.writeCpuByte(0xff6a, 0x82);
    for (const value of [0x1f, 0, 0xe0, 0x03]) mmu.writeCpuByte(0xff6b, value);

    mmu.writeCpuByte(0xff4f, 1);
    mmu.writeCpuByte(0x9803, 0x80); // BG priority in the tile at x=24.
    mmu.writeCpuByte(0xff4f, 0);
    [
        [4, 1, 0], [2, 2, 0],
        [12, 1, 0x80], [10, 2, 0],
        [24, 1, 0],
    ].forEach(([x, tile, attributes], index) => {
        const address = 0xfe00 + index * 4;
        [16, x + 8, tile, attributes].forEach((value, offset) => mmu.writeCpuByte(address + offset, value));
    });

    const pixel = (x, y) => {
        const offset = (y * ppu.SCREEN_WIDTH + x) * 4;
        return Array.from(ppu.screenData.data.slice(offset, offset + 3));
    };
    const red = [255, 0, 0];
    const green = [0, 255, 0];
    const blue = [0, 0, 255];

    mmu.writeCpuByte(0xff40, 0x93);
    game.advanceComponents(456);
    assert.deepEqual([pixel(4, 0), pixel(5, 0), pixel(12, 0), pixel(24, 0)], [red, green, blue, blue],
        'OAM order beats X position, transparency reveals the next OBJ, and a hidden winner masks it');

    mmu.writeCpuByte(0xff40, 0x92);
    game.advanceComponents(456);
    assert.deepEqual([pixel(12, 1), pixel(24, 1)], [red, red], 'LCDC bit 0 clears both background priority rules');
});

for (const startsEnabled of [true, false]) {
    const change = startsEnabled ? 'disabling' : 'enabling';
    test(`CGB-DMG ${change} OBJ in Mode 3 affects only subsequent pixels`, () => {
        const startLcdc = startsEnabled ? 0x93 : 0x91;
        const endLcdc = startLcdc ^ 2;
        const game = loadCgb([
            0x3e, endLcdc, // LD A,endLcdc
            0xe0, 0x40,   // LDH [LCDC],A
        ], 0);
        const { mmu, ppu } = game;
        assert.equal(game.hardwareMode, 'CGB-DMG');

        mmu.writeCpuByte(0xff40, 0);
        mmu.writeCpuByte(0xff48, 0xff); // Draw all nontransparent OBJ colors dark.
        mmu.writeCpuByte(0x8010, 0xff); // Opaque first row of OBJ tile 1.
        for (const [offset, value] of [16, 16, 1, 0].entries()) {
            mmu.writeCpuByte(0xfe00 + offset, value); // OBJ at screen X=8, Y=0.
        }

        mmu.writeCpuByte(0xff40, startLcdc);
        game.advanceComponents(96);
        game.frame(20); // Execute the LCDC write while this OBJ is being drawn.
        assert.equal(mmu.readCpuByte(0xff40), endLcdc);

        game.advanceComponents(140); // Dot 256. The 11-dot OBJ fetch still delays HBlank.
        assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
        game.advanceComponents(4);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

        const [light, dark] = [ppu.palette[0][0], ppu.palette[3][0]];
        const firstHalf = startsEnabled ? dark : light;
        const secondHalf = startsEnabled ? light : dark;
        const pixels = Array.from({ length: 10 }, (_, x) => ppu.screenData.data[(x + 7) * 4]);
        assert.deepEqual(pixels, [light, ...Array(4).fill(firstHalf), ...Array(4).fill(secondHalf), light]);
    });
}

test('CGB applies an LCDC write that finishes as HBlank begins', () => {
    const game = loadCgb([
        0x3e, 0x91, // LD A,$91
        0xe0, 0x40, // LDH [LCDC],A
    ]);
    const { mmu, ppu } = game;
    mmu.writeCpuByte(0xff40, 0);
    mmu.writeCpuByte(0x8010, 0xff); // Opaque first row of OBJ tile 1.
    mmu.writeCpuByte(0xff6a, 0x82);
    mmu.writeCpuByte(0xff6b, 0x1f); // OBJ color 1 is red.
    mmu.writeCpuByte(0xff6b, 0);
    for (const [offset, value] of [16, 160, 1, 0].entries()) {
        mmu.writeCpuByte(0xfe00 + offset, value); // OBJ at screen X=152, Y=0.
    }

    mmu.writeCpuByte(0xff40, 0x93);
    game.advanceComponents(240);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
    game.frame(20); // The LCDC write occupies dots 256–259, the last four dots of Mode 3.
    assert.equal(mmu.readCpuByte(0xff40), 0x91);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

    const red = Array.from({ length: 8 }, (_, x) => ppu.screenData.data[(x + 152) * 4]);
    assert.deepEqual(red, [255, 255, 255, 255, 0, 0, 0, 0]);
});

test('CGB-DMG BGP writes during Mode 3 change both background and window pixels', () => {
    const game = loadCgb([
        0x3e, 0xff, // LD A,$FF
        0xe0, 0x47, // LDH [BGP],A
        0x3e, 0xe4, // LD A,$E4
        0xe0, 0x47, // LDH [BGP],A
    ], 0);
    const { mmu, ppu } = game;
    assert.equal(game.hardwareMode, 'CGB-DMG');

    mmu.writeCpuByte(0xff40, 0);
    mmu.writeCpuByte(0xff47, 0xe4); // Map each color ID to its matching shade.
    mmu.writeCpuByte(0xff4a, 0);
    mmu.writeCpuByte(0xff4b, 33); // WX offset puts the window at screen X=26.
    mmu.writeCpuByte(0x8011, 0xff); // Window tile 1 uses color ID 2 on its first row.
    mmu.writeCpuByte(0x9c00, 1);
    mmu.writeCpuByte(0x9c01, 1);

    mmu.writeCpuByte(0xff40, 0xf1);
    game.advanceComponents(96);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
    game.frame(40); // Write the dark palette and restore the original in Mode 3.
    assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
    assert.equal(mmu.readCpuByte(0xff47), 0xe4);
    game.advanceComponents(120);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

    const [background, window, dark] = [ppu.palette[0][0], ppu.palette[2][0], ppu.palette[3][0]];
    const pixels = Array.from({ length: 16 }, (_, x) => ppu.screenData.data[(x + 20) * 4]);
    assert.deepEqual(pixels, [background, ...Array(14).fill(dark), window]);
});

for (const [wx, windowVisible] of [[11, true], [168, false]]) {
    test(`CGB-DMG uses an early WX write for window pixels and Mode 3 timing (WX=${wx})`, () => {
        const game = loadCgb([
            0x3e, wx, // LD A,WX
            0xe0, 0x4b, // LDH [WX],A
            0x3e, 0xf8, // LD A,$F8
            0xe0, 0x47, // LDH [BGP],A
        ], 0);
        const { mmu, ppu } = game;
        assert.equal(game.hardwareMode, 'CGB-DMG');
        mmu.writeCpuByte(0xff40, 0);
        mmu.writeCpuByte(0xff47, 0xe4);
        mmu.writeCpuByte(0xff4a, 0);
        mmu.writeCpuByte(0xff4b, 33); // The original window position is x=26.
        mmu.writeCpuByte(0x8000, 0xff); // Background tile 0 uses color 1.
        mmu.writeCpuByte(0x8011, 0xff); // Window tile 1 uses color 2.
        mmu.writeCpuByte(0x9c00, 1);
        mmu.writeCpuByte(0xff40, 0xf1);

        game.advanceComponents(64);
        game.frame(40); // WX is written at dot 3 and the new palette takes effect at dot 21.
        assert.equal(mmu.readCpuByte(0xff4b), wx);
        assert.equal(mmu.readCpuByte(0xff47), 0xf8);

        const hblankStart = 77 + 172 + (windowVisible ? 6 : 0);
        game.advanceDots(hblankStart - 1 - 104);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
        game.advanceDots(1);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

        const [background, changedBackground, changedWindow] = ppu.palette.slice(1).map(color => color[0]);
        const pixels = Array.from({ length: 12 }, (_, x) => ppu.screenData.data[x * 4]);
        // The palette write falls within the first window fetch at x=4, or reaches the background at x=9.
        assert.deepEqual(pixels, windowVisible
            ? [...Array(4).fill(background), ...Array(8).fill(changedWindow)]
            : [...Array(9).fill(background), ...Array(3).fill(changedBackground)]);
    });
}

for (const [scx, firstDarkPixel] of [[0, 11], [2, 8]]) {
    test(`CGB-DMG times the pre-visible window at WX=0 (SCX=${scx})`, () => {
        const game = loadCgb([
            0x3e, 0xc0, // LD A,$C0, making window color 3 dark
            0xe0, 0x47, // LDH [BGP],A
        ], 0);
        const { mmu, ppu } = game;
        mmu.writeCpuByte(0xff40, 0);
        mmu.writeCpuByte(0xff43, scx);
        mmu.writeCpuByte(0xff47, 0);
        mmu.writeCpuByte(0xff4a, 0);
        mmu.writeCpuByte(0xff4b, 0);
        for (let column = 0; column < 4; column++) mmu.writeCpuByte(0x9c00 + column, 1);
        mmu.writeCpuByte(0x8010, 0xff);
        mmu.writeCpuByte(0x8011, 0xff);
        mmu.writeCpuByte(0xff40, 0xf1);

        game.advanceComponents(92);
        game.frame(20); // The BGP write takes effect at Mode 3 dot 29.
        assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
        assert.equal(mmu.readCpuByte(0xff47), 0xc0);
        game.advanceComponents(148);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

        const [light, dark] = [ppu.palette[0][0], ppu.palette[3][0]];
        const pixels = Array.from({ length: 16 }, (_, x) => ppu.screenData.data[x * 4]);
        assert.deepEqual(pixels, [...Array(firstDarkPixel).fill(light), ...Array(16 - firstDarkPixel).fill(dark)]);
    });
}

for (const [nextWx, windowRestarts] of [[120, true], [15, false]]) {
    test(`CGB-DMG completes the current window tile and only restarts at a future WX (${nextWx})`, () => {
        const game = loadCgb([
            0x3e, nextWx, // LD A,nextWx
            0xe0, 0x4b, // LDH [WX],A
            0x3e, 0xd1, // LD A,$D1, clearing LCDC.5
            0x00, // NOP
            0xe0, 0x40, // LDH [LCDC],A
            0x3e, 0xf1, // LD A,$F1, setting LCDC.5
            0xe0, 0x40, // LDH [LCDC],A
        ], 0);
        const { mmu, ppu } = game;
        mmu.writeCpuByte(0xff40, 0);
        mmu.writeCpuByte(0xff47, 0xe4);
        mmu.writeCpuByte(0xff4a, 0);
        mmu.writeCpuByte(0xff4b, 24); // First window begins at x=17.
        mmu.writeCpuByte(0x8000, 0x80); // Background color 1 marks each tile's first pixel.
        mmu.writeCpuByte(0x8011, 0xff); // Window row 0 uses color 2.
        mmu.writeCpuByte(0x8012, 0xff);
        mmu.writeCpuByte(0x8013, 0xff); // Window row 1 uses color 3.
        for (let column = 0; column < 32; column++) mmu.writeCpuByte(0x9c00 + column, 1);
        mmu.writeCpuByte(0xff40, 0xf1);

        game.advanceComponents(104);
        game.frame(64); // CPU write cycles begin at Mode 3 dots 43, 67, and 87.
        assert.equal(mmu.readCpuByte(0xff4b), nextWx);
        assert.equal(mmu.readCpuByte(0xff40), 0xf1);

        const hblankStart = 77 + 172 + (windowRestarts ? 12 : 6);
        game.advanceDots(hblankStart - 1 - 168);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
        game.advanceDots(1);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

        const [blank, background, firstWindowRow, secondWindowRow] = ppu.palette.map(color => color[0]);
        const pixels = (x, length) => Array.from({ length }, (_, offset) => ppu.screenData.data[(x + offset) * 4]);
        const backgroundTiles = length => Array.from({ length }, (_, x) => x % 8 === 0 ? background : blank);
        assert.deepEqual(pixels(16, 1), [background]);
        assert.deepEqual(pixels(17, 40), Array(40).fill(firstWindowRow));
        assert.deepEqual(pixels(57, 56), backgroundTiles(56));
        assert.deepEqual(pixels(113, 8), windowRestarts ? Array(8).fill(secondWindowRow) : backgroundTiles(8));
    });
}

test('CGB-DMG OBP0 and OBP1 writes during Mode 3 affect their later OBJ pixels independently', () => {
    const game = loadCgb([
        0x3e, 0xff, // LD A,$FF
        0xe0, 0x48, // LDH [OBP0],A
        0x00, 0x00, // NOP, NOP
        0x3e, 0x08, // LD A,$08
        0xe0, 0x49, // LDH [OBP1],A
    ], 0);
    const { mmu, ppu } = game;
    assert.equal(game.hardwareMode, 'CGB-DMG');

    mmu.writeCpuByte(0xff40, 0);
    for (const address of [0xff47, 0xff48, 0xff49]) mmu.writeCpuByte(address, 0);
    mmu.writeCpuByte(0x8010, 0xff); // Opaque first row of OBJ tile 1 using color ID 1.
    for (const [offset, value] of [16, 16, 1, 0, 16, 32, 1, 0x10].entries()) {
        mmu.writeCpuByte(0xfe00 + offset, value); // OBJ at x=8 uses OBP0, OBJ at x=24 uses OBP1.
    }

    mmu.writeCpuByte(0xff40, 0x93);
    game.advanceComponents(96);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
    game.frame(48);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
    assert.equal(mmu.readCpuByte(0xff48), 0xff);
    assert.equal(mmu.readCpuByte(0xff49), 0x08);
    game.advanceComponents(128);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

    const [light, middle, dark] = [ppu.palette[0][0], ppu.palette[2][0], ppu.palette[3][0]];
    const objRow = x => Array.from({ length: 8 }, (_, offset) => ppu.screenData.data[(x + offset) * 4]);
    assert.deepEqual([objRow(8), objRow(24)], [
        [light, light, dark, dark, dark, dark, dark, dark],
        [light, light, light, middle, middle, middle, middle, middle],
    ]);
});

test('CGB-DMG samples OBJ size for each bitplane while retaining Mode 2 selection', () => {
    const game = loadCgb([
        0x3e, 0x93, // LD A,$93, selecting 8×8 OBJ
        0xe0, 0x40, // LDH [LCDC],A
    ], 0);
    const { mmu, ppu } = game;
    assert.equal(game.hardwareMode, 'CGB-DMG');

    mmu.writeCpuByte(0xff40, 0);
    mmu.writeCpuByte(0xff47, 0);
    mmu.writeCpuByte(0xff48, 0xe4);
    mmu.writeCpuByte(0x802f, 0xff); // Tile 2, row 7, high plane for the flipped 8×8 OBJ.
    mmu.writeCpuByte(0x803e, 0xff); // Tile 3, row 7, low plane for the flipped 8×16 OBJ.
    mmu.writeCpuByte(0x8040, 0xff); // Tile 4, row 0, after the 8×8 row wraps.
    mmu.writeCpuByte(0x8051, 0xff); // Tile 5, row 0, would be used without the wrap.
    // The row-8 OBJ at x=40 precedes the flipped OBJ at x=23 in OAM but fetches later.
    for (const [offset, value] of [8, 48, 4, 0, 16, 31, 2, 0x40].entries()) {
        mmu.writeCpuByte(0xfe00 + offset, value);
    }

    mmu.writeCpuByte(0xff40, 0x97);
    game.advanceComponents(100);
    game.frame(20); // Change size at Mode 3 dot 39, between the two plane fetches at x=23.
    assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
    assert.equal(mmu.readCpuByte(0xff40), 0x93);
    game.advanceComponents(148);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

    const objRow = x => Array.from({ length: 8 }, (_, offset) => ppu.screenData.data[(x + offset) * 4]);
    assert.deepEqual(objRow(23), Array(8).fill(ppu.palette[3][0]), 'the two fetched planes combine into color 3');
    assert.deepEqual(objRow(40), Array(8).fill(ppu.palette[1][0]), 'the selected lower row wraps to row 0 in 8×8 mode');
});

test('CGB-DMG can fetch the two background tile planes from different data during an LCDC write', () => {
    const game = loadCgb([
        0x3e, 0x91, // LD A,$91, selecting unsigned BG tile data
        0xe0, 0x40, // LDH [LCDC],A
    ], 0);
    const { mmu, ppu } = game;
    assert.equal(game.hardwareMode, 'CGB-DMG');

    mmu.writeCpuByte(0xff40, 0);
    mmu.writeCpuByte(0xff47, 0xe4);
    mmu.writeCpuByte(0x9000, 0xff); // Signed tile 0 uses only its low plane.
    mmu.writeCpuByte(0x8000, 0xff); // Unsigned tile 0 uses both planes.
    mmu.writeCpuByte(0x8001, 0xff);
    mmu.writeCpuByte(0xff40, 0x81);

    game.advanceComponents(84);
    game.frame(20); // The write starts at Mode 3 dot 23, as the third tile reads its low plane.
    assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
    assert.equal(mmu.readCpuByte(0xff40), 0x91);
    game.advanceComponents(148);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

    const tileRow = x => Array.from({ length: 8 }, (_, offset) => ppu.screenData.data[(x + offset) * 4]);
    assert.deepEqual([tileRow(8), tileRow(16), tileRow(24)], [
        Array(8).fill(ppu.palette[1][0]), // Before the write, the signed tile supplies both planes.
        Array(8).fill(ppu.palette[2][0]), // The retained low byte is zero and the new high byte is $FF.
        Array(8).fill(ppu.palette[3][0]), // After the write, the unsigned tile supplies both planes.
    ]);
});

test('CGB-DMG retains the displaced tile byte across scanlines', () => {
    const game = loadCgb([
        0x3e, 0x81, // LD A,$81, selecting signed BG tile data
        0xe0, 0x40, // LDH [LCDC],A
        0x3e, 0x91, // LD A,$91, selecting unsigned BG tile data
        0xe0, 0x40, // LDH [LCDC],A
    ], 0);
    const { mmu, ppu } = game;
    mmu.writeCpuByte(0xff40, 0);
    mmu.writeCpuByte(0xff47, 0xe4);
    mmu.writeCpuByte(0x8001, 0xaa); // Displaced unsigned high plane on line 0.
    mmu.writeCpuByte(0x8003, 0xff); // The next line's unsigned high plane.
    mmu.writeCpuByte(0x9001, 0xff); // The collision reads the signed low plane, which is zero.
    // A transparent OBJ adds six fetch dots only to the first scanline.
    for (const [offset, value] of [9, 5, 1, 0].entries()) mmu.writeCpuByte(0xfe00 + offset, value);

    mmu.writeCpuByte(0xff40, 0x91);
    game.advanceComponents(92);
    game.frame(20); // Clear LCDC.4 at line 0's third tile high-plane read.
    assert.equal(mmu.readCpuByte(0xff40), 0x81);
    game.advanceComponents(428);
    assert.equal(mmu.readCpuByte(0xff44), 1);
    game.frame(20); // Set LCDC.4 at line 1's third tile low-plane read.
    assert.equal(mmu.readCpuByte(0xff40), 0x91);
    game.advanceComponents(148);

    const tileRow = (x, y) => Array.from({ length: 8 }, (_, offset) => {
        return ppu.screenData.data[(y * ppu.SCREEN_WIDTH + x + offset) * 4];
    });
    const [light, highOnly, both] = [ppu.palette[0][0], ppu.palette[2][0], ppu.palette[3][0]];
    assert.deepEqual(tileRow(16, 0), Array(8).fill(light));
    assert.deepEqual(tileRow(16, 1), [both, highOnly, both, highOnly, both, highOnly, both, highOnly]);
    assert.deepEqual(tileRow(24, 1), Array(8).fill(highOnly));
});

test('CGB-DMG samples LCDC tile selection when the window fetches its own tile data', () => {
    const game = loadCgb([
        0x3e, 0xf1, // LD A,$F1, selecting unsigned tile data
        0xe0, 0x40, // LDH [LCDC],A
    ], 0);
    const { mmu, ppu } = game;
    assert.equal(game.hardwareMode, 'CGB-DMG');

    mmu.writeCpuByte(0xff40, 0);
    mmu.writeCpuByte(0xff47, 0xe4);
    mmu.writeCpuByte(0xff4a, 0);
    mmu.writeCpuByte(0xff4b, 15); // Window begins at x=8.
    mmu.writeCpuByte(0x9c00, 1);
    mmu.writeCpuByte(0x9c01, 1);
    mmu.writeCpuByte(0x9000, 0xff); // Signed BG tile 0 has only a low plane.
    mmu.writeCpuByte(0x9010, 0xff); // Signed window tile 1 has only a low plane.
    mmu.writeCpuByte(0x8010, 0xff); // Unsigned window tile 1 has both planes.
    mmu.writeCpuByte(0x8011, 0xff);
    mmu.writeCpuByte(0xff40, 0xe1);

    game.advanceComponents(84);
    game.frame(20); // The write starts at Mode 3 dot 23, when the first window tile reads its low plane.
    assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
    assert.equal(mmu.readCpuByte(0xff40), 0xf1);
    game.advanceComponents(152);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

    const tileRow = x => Array.from({ length: 8 }, (_, offset) => ppu.screenData.data[(x + offset) * 4]);
    assert.deepEqual([tileRow(0), tileRow(8), tileRow(16)], [
        Array(8).fill(ppu.palette[1][0]), // The leftmost pixels come from the signed background tile.
        Array(8).fill(ppu.palette[2][0]), // The first window tile combines the retained byte and unsigned high plane.
        Array(8).fill(ppu.palette[3][0]), // Both planes of the next window tile come from unsigned data.
    ]);
});

for (const [model, cartridgeFlag] of [['CGB-DMG', 0], ['CGB', 0x80]]) {
    for (const [writeDot, fineScroll] of [[3, 2], [7, 0]]) {
        test(`${model} samples fine SCX for pixels and Mode 3 timing (write at dot ${writeDot})`, () => {
            const game = loadCgb([
                0x3e, 0x02, // LD A,$02
                0xe0, 0x43, // LDH [SCX],A
            ], cartridgeFlag);
            const { mmu, ppu } = game;
            assert.equal(game.hardwareMode, model);
            mmu.writeCpuByte(0xff40, 0);
            mmu.writeCpuByte(0xff43, 0);
            mmu.writeCpuByte(0x9801, 1);
            mmu.writeCpuByte(0x8010, 0xff); // Only the second background tile has nonzero pixels.
            mmu.writeCpuByte(0xff40, 0x91);

            // Mode 3 begins at tick 77 after enabling the LCD. The write cycle starts 16 ticks into the program.
            const programStart = 77 + writeDot - 16;
            game.advanceComponents(programStart);
            game.frame(20);
            assert.equal(mmu.readCpuByte(0xff43), 2);

            const hblankStart = 77 + 172 + fineScroll;
            game.advanceDots(hblankStart - 1 - programStart - 20);
            assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
            game.advanceDots(1);
            assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

            assert.equal(ppu.bgLineBuffer.indexOf(1), 8 - fineScroll);
        });
    }
}

function prepareCgbTileMaps(mmu, columns) {
    for (const column of columns) {
        mmu.writeVramBankByte(0x9800 + column, 0, 1);
        mmu.writeVramBankByte(0x9c00 + column, 0, 2);
        mmu.writeVramBankByte(0x9c00 + column, 1, 0x29); // Palette 1, bank 1, X flip.
    }
    prepareCgbTileColors(mmu);
}

function prepareCgbTileColors(mmu) {
    mmu.writeVramBankByte(0x8010, 0, 0xff); // Tile 1 uses color 1 throughout.
    mmu.writeVramBankByte(0x8021, 1, 0x80); // Tile 2 uses color 2 at its first source pixel.
    for (const [index, color] of [[2, 0x001f], [8, 0x03e0], [12, 0x7c00]]) {
        mmu.writeCpuByte(0xff68, 0x80 | index);
        mmu.writeCpuByte(0xff69, color & 0xff);
        mmu.writeCpuByte(0xff69, color >> 8);
    }
}

function firstScanlineTileColors(ppu, x) {
    return Array.from({ length: 8 }, (_, offset) => {
        const index = (x + offset) * 4;
        return Array.from(ppu.screenData.data.subarray(index, index + 3));
    });
}

const lowerMapTile = Array(8).fill([255, 0, 0]);
const upperMapTile = [...Array(7).fill([0, 255, 0]), [0, 0, 255]];

test('CGB samples the coarse SCX offset for each background tile while retaining fine scroll', () => {
    const game = loadCgb([
        0x3e, 0x0f, // LD A,$0F, changing both the tile offset and the fine scroll
        0xe0, 0x43, // LDH [SCX],A
    ]);
    const { mmu, ppu } = game;
    mmu.writeCpuByte(0xff40, 0);
    mmu.writeCpuByte(0xff43, 2);
    prepareCgbTileColors(mmu);
    mmu.writeVramBankByte(0x9800, 0, 1);
    mmu.writeVramBankByte(0x9801, 0, 1);
    for (const address of [0x9803, 0x9804]) {
        mmu.writeVramBankByte(address, 0, 2);
        mmu.writeVramBankByte(address, 1, 0x29); // Palette 1, bank 1, X flip.
    }
    mmu.writeCpuByte(0xff40, 0x91);

    game.advanceComponents(76);
    game.frame(20); // The dot-15 write falls between map reads at dots 12 and 20.
    assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
    assert.equal(mmu.readCpuByte(0xff43), 0x0f);
    game.advanceComponents(160);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

    // Fine SCX stays at 2, and the coarse increment skips map column 2.
    assert.deepEqual(firstScanlineTileColors(ppu, 6), lowerMapTile);
    assert.deepEqual(firstScanlineTileColors(ppu, 14), upperMapTile);
    assert.deepEqual(firstScanlineTileColors(ppu, 22), upperMapTile);
});

test('CGB latches the SCY map row and both bitplane rows at the background tile fetch', () => {
    const game = loadCgb([
        0x3e, 0x08, // LD A,$08, changing the map row and the row within each tile
        0xe0, 0x42, // LDH [SCY],A
    ]);
    const { mmu, ppu } = game;
    mmu.writeCpuByte(0xff40, 0);
    mmu.writeCpuByte(0xff42, 7);
    prepareCgbTileColors(mmu);
    for (const column of [2, 3]) {
        mmu.writeVramBankByte(0x9800 + column, 0, 1);
        mmu.writeVramBankByte(0x9820 + column, 0, 2);
        mmu.writeVramBankByte(0x9820 + column, 1, 0x49); // Palette 1, bank 1, Y flip.
    }
    mmu.writeVramBankByte(0x801e, 0, 0xff); // Tile 1, row 7 uses the low plane.
    mmu.writeVramBankByte(0x8011, 0, 0xff); // An incorrectly fetched tile 1 row 0 contributes a high plane.
    mmu.writeVramBankByte(0x802f, 1, 0xff); // Tile 2, flipped row 7 uses the high plane.
    mmu.writeCpuByte(0xff40, 0x91);

    game.advanceComponents(84);
    game.frame(20); // The dot-23 write follows the third tile's map read at dot 20 and precedes its high plane.
    assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
    assert.equal(mmu.readCpuByte(0xff42), 8);
    game.advanceComponents(152);
    assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

    assert.deepEqual(firstScanlineTileColors(ppu, 16), lowerMapTile);
    assert.deepEqual(firstScanlineTileColors(ppu, 24), Array(8).fill([0, 0, 255]));
});

for (const [objX, changesSecondTile] of [[1, false], [0, true]]) {
    test(`CGB samples the background tile ID and attributes with LCDC map selection (OBJ X=${objX})`, () => {
        const game = loadCgb([
            0x3e, 0x99, // LD A,$99, selecting the background map at $9C00
            0xe0, 0x40, // LDH [LCDC],A
        ]);
        const { mmu, ppu } = game;
        mmu.writeCpuByte(0xff40, 0);
        prepareCgbTileMaps(mmu, [0, 1, 2]);
        // The hidden object stalls the background fetcher by ten or eleven dots.
        mmu.writeCpuByte(0xfe00, 16);
        mmu.writeCpuByte(0xfe01, objX);
        mmu.writeCpuByte(0xff40, 0x91);

        game.advanceComponents(84);
        // The dot-23 write follows the second map read with OBJ X=1 and coincides with it at X=0.
        game.frame(20);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
        assert.equal(mmu.readCpuByte(0xff40), 0x99);
        game.advanceComponents(156);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

        assert.deepEqual(firstScanlineTileColors(ppu, 0), lowerMapTile);
        assert.deepEqual(firstScanlineTileColors(ppu, 8), changesSecondTile ? upperMapTile : lowerMapTile);
        assert.deepEqual(firstScanlineTileColors(ppu, 16), upperMapTile);
    });
}

for (const [windowX, changesFirstTile] of [[10, false], [11, true]]) {
    test(`CGB samples the window tile ID and attributes with LCDC map selection at x=${windowX}`, () => {
        const game = loadCgb([
            0x3e, 0xf1, // LD A,$F1, selecting the window map at $9C00
            0xe0, 0x40, // LDH [LCDC],A
        ]);
        const { mmu, ppu } = game;
        mmu.writeCpuByte(0xff40, 0);
        mmu.writeCpuByte(0xff4a, 0);
        mmu.writeCpuByte(0xff4b, windowX + 7);
        prepareCgbTileMaps(mmu, [0, 1]);
        mmu.writeCpuByte(0xff40, 0xb1);

        game.advanceComponents(84);
        // The dot-23 write follows the first map read at x=10 and coincides with it at x=11.
        game.frame(20);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 3);
        assert.equal(mmu.readCpuByte(0xff40), 0xf1);
        game.advanceComponents(152);
        assert.equal(mmu.readCpuByte(0xff41) & 3, 0);

        assert.deepEqual(firstScanlineTileColors(ppu, windowX), changesFirstTile ? upperMapTile : lowerMapTile);
        assert.deepEqual(firstScanlineTileColors(ppu, windowX + 8), upperMapTile);
    });
}

test('HDMA waits for HBlank and halts the CPU for one 16-byte block', () => {
    const game = loadCgb();
    const { cpu, mmu, ppu } = game;
    prepareDma(mmu);
    mmu.writeByte(0xff4f, 1);
    mmu.writeByte(0xff55, 0x81);
    assert.equal(mmu.readByte(0xff55), 1);
    assert.equal(mmu.readVramBankByte(0x8000, 1), 0);

    game.frame(252);
    assert.equal(ppu.mode, 0);
    assert.equal(mmu.readVramBankByte(0x8000, 1), 0);
    const pc = cpu.pc;
    game.frame(32);
    assert.equal(cpu.pc, pc);
    assert.equal(mmu.readByte(0xff55), 0);
    assert.equal(mmu.readVramBankByte(0x8000, 0), 0);
    assert.equal(mmu.readVramBankByte(0x8000, 1), 0x42);
    assert.equal(mmu.readVramBankByte(0x8010, 1), 0);
    game.frame(4);
    assert.equal(cpu.pc, pc + 1);

    game.frame(456 - 36 + 32);
    assert.equal(mmu.readVramBankByte(0x8010, 1), 0x43);
    assert.equal(mmu.readByte(0xff55), 0xff);
});

test('cancelling HBlank DMA latches the written count and retains the transfer addresses', () => {
    const game = loadCgb();
    const { mmu } = game;
    prepareDma(mmu);
    mmu.writeByte(0xff55, 0x82);
    game.frame(252 + 32);
    assert.equal(mmu.readByte(0xff55), 0x01);
    mmu.writeByte(0xff55, 0x05);
    assert.equal(mmu.readByte(0xff55), 0x85);
    game.frame(456);
    assert.equal(mmu.readVramBankByte(0x8000), 0x42);
    assert.equal(mmu.readVramBankByte(0x8010), 0);
    assert.equal(mmu.readByte(0xff55), 0x85);

    mmu.writeByte(0xff55, 0x00); // Start a one-block GDMA using the current addresses.
    game.frame(32);
    assert.equal(mmu.readVramBankByte(0x8010), 0x43);
    assert.equal(mmu.readByte(0xff55), 0xff);
});

test('HDMA waits through VBlank and skips HBlank while the CPU is halted', () => {
    const game = loadCgb([0x76]);
    const { cpu, mmu, ppu } = game;
    prepareDma(mmu);
    mmu.writeByte(0xff55, 0x80);
    game.frame(144 * 456);
    assert.equal(ppu.mode, 1);
    assert.equal(cpu.halted, true);
    assert.equal(mmu.readVramBankByte(0x8000), 0);
    mmu.writeByte(0xffff, 1);
    game.frame(4560);
    assert.equal(cpu.halted, false);
    assert.equal(mmu.readVramBankByte(0x8000), 0);
    game.frame(252 + 32);
    assert.equal(mmu.readVramBankByte(0x8000), 0x42);
});

test('HDMA started with the LCD off copies one aligned block and waits', () => {
    const game = loadCgb();
    const { cpu, mmu } = game;
    mmu.writeByte(0xff40, 0);
    prepareDma(mmu, 0xc000, 0x8800);
    mmu.writeByte(0xff52, 0x0f); // Ignore the low nibble of the source.
    mmu.writeByte(0xff53, 0x68); // Ignore the top three destination bits.
    mmu.writeByte(0xff54, 0x0f); // Ignore the low nibble of the destination.

    const pc = cpu.pc;
    mmu.writeByte(0xff55, 0x83);
    game.frame(32);
    assert.equal(cpu.pc, pc);
    assert.equal(mmu.readVramBankByte(0x8800), 0x42);
    assert.equal(mmu.readByte(0xff55), 0x02);

    game.frame(4);
    assert.equal(cpu.pc, pc + 1);
    game.frame(456);
    assert.equal(mmu.readVramBankByte(0x8810), 0);
    assert.equal(mmu.readByte(0xff55), 0x02);
});

test('GDMA stalls the CPU and keeps block duration fixed across speeds', () => {
    for (const doubleSpeed of [false, true]) {
        const game = loadCgb();
        const { cpu, mmu } = game;
        game.doubleSpeed = doubleSpeed;
        mmu.writeByte(0xff40, 0);
        prepareDma(mmu);
        const pc = cpu.pc;
        mmu.writeByte(0xff55, 1);
        game.frame(32);
        assert.equal(mmu.readByte(0xff55), 0);
        assert.equal(mmu.readVramBankByte(0x8010), 0);
        assert.equal(cpu.pc, pc);
        game.frame(32);
        assert.equal(mmu.readByte(0xff55), 0xff);
        assert.equal(mmu.readVramBankByte(0x8010), 0x43);
        assert.equal(cpu.pc, pc);
    }
});

test('STOP consumes the KEY1 request and double speed advances DIV twice as fast as the LCD', () => {
    const game = loadCgb([0x10, 0]);
    const { cpu, mmu, ppu } = game;
    mmu.writeByte(0xff4d, 1);
    assert.equal(mmu.readByte(0xff4d), 0x7f);
    game.frame(4);
    assert.equal(cpu.pc, 0x102);
    assert.equal(mmu.readByte(0xff4d), 0xfe);
    assert.equal(mmu.readByte(0xff04), 0);
    assert.ok(game.speedSwitchDots > 0);
    game.frame(game.speedSwitchDots);
    assert.equal(cpu.pc, 0x102);

    ppu.reset();
    mmu.writeByte(0xff07, 0x05);
    game.frame(456);
    assert.equal(cpu.pc, 0x102 + 228);
    assert.equal(mmu.readByte(0xff04), 3);
    assert.equal(mmu.readByte(0xff05), 57);
    assert.equal(ppu.line, 1);
    assert.equal(ppu.modeClock, 0);
});
