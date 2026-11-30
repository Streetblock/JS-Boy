import assert from 'node:assert/strict';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

// Supply a browser callback after enough time has elapsed for one DMG frame.
globalThis.window = { addEventListener() {} };
globalThis.document = { querySelectorAll: () => [] };
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });
Object.defineProperty(globalThis, 'performance', { value: { now: () => 0 }, configurable: true });
let animationCallback;
globalThis.requestAnimationFrame = callback => { animationCallback = callback; return 1; };
globalThis.cancelAnimationFrame = () => { animationCallback = null; };

function runFirstFrame(game) {
    game.run();
    animationCallback(17);
}

const canvas = {
    getContext: () => ({
        createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
        putImageData() {},
    }),
};

function makeRom(program, vblankHandler = []) {
    const rom = new Uint8Array(32768); // ROM-only cartridge
    rom.set([0xc3, 0x50, 0x01], 0x100); // JP $0150, past the cartridge header
    rom.set(program, 0x150);
    rom.set(vblankHandler, 0x40);
    return rom;
}

test('loading a cartridge restores the DMG I/O state at entry', () => {
    const game = new GameBoy(canvas);
    const rom = makeRom([0x18, 0xfe]);
    function checkEntry() {
        assert.equal(game.cpu.pc, 0x100);
        assert.equal(game.cpu.f, rom[0x14d] === 0 ? 0x80 : 0xb0);
        assert.equal(game.cpu.ime, false);
        assert.equal(game.mmu.readByte(0xff00), 0xcf, 'JOYP');
        assert.equal(game.mmu.readByte(0xff05), 0, 'TIMA');
        assert.equal(game.mmu.readByte(0xff06), 0, 'TMA');
        assert.equal(game.mmu.readByte(0xff07), 0xf8, 'TAC');
        assert.equal(game.mmu.readByte(0xff40), 0x91, 'LCDC');
        assert.equal(game.mmu.readByte(0xff41), 0x85, 'STAT');
        assert.equal(game.mmu.readByte(0xff44), 0, 'LY');
        assert.equal(game.mmu.readByte(0xff46), 0xff, 'DMA');
        assert.equal(game.mmu.readByte(0xff47), 0xfc, 'BGP');
        assert.equal(game.mmu.readByte(0xff0f), 0xe1, 'IF');
        assert.equal(game.mmu.readByte(0xffff), 0, 'IE');
    }
    game.loadRom(rom);
    checkEntry();
    game.ppu.step(52);
    assert.equal(game.mmu.readByte(0xff41), 0x85, 'LY already reads zero at the end of VBlank');
    assert.equal(game.mmu.readByte(0xff44), 0);
    game.ppu.step(4);
    assert.equal(game.mmu.readByte(0xff41), 0x86, 'the first visible scanline begins');
    runFirstFrame(game);
    game.stop();
    game.mmu.writeByte(0xff00, 0xf0);
    assert.equal(game.mmu.readByte(0xff00), 0xff, 'JOYP with neither button group selected');
    game.mmu.writeByte(0xff00, 0x10);
    assert.equal(game.mmu.readByte(0xff00), 0xdf, 'JOYP with only the action buttons selected');
    game.mmu.writeByte(0xff00, 0x20);
    assert.equal(game.mmu.readByte(0xff00), 0xef, 'JOYP with only the directions selected');
    game.mmu.writeByte(0xff05, 0x12);
    game.mmu.writeByte(0xff06, 0x34);
    game.mmu.writeByte(0xff07, 0x07);
    game.mmu.writeByte(0xff40, 0);
    game.mmu.writeByte(0xff46, 0xc0);
    game.mmu.writeByte(0xff0f, 0);
    game.mmu.writeByte(0xffff, 0x1f);
    rom[0x14d] = 0x12;
    game.loadRom(rom);
    checkEntry();
});

test('a ROM waiting on LY sees line 144, VBlank mode and an interrupt request', () => {
    const game = new GameBoy(canvas);
    game.loadRom(makeRom([
        0xf3, 0xaf, 0xe0, 0x0f,             // DI / XOR A / LDH [IF],A
        0xf0, 0x44, 0xfe, 144, 0x30, 0xfa,  // Wait for LY below 144.
        0xf0, 0x44, 0xfe, 144, 0x20, 0xfa,  // Wait until LY == 144.
        0xea, 0x00, 0xc0,                   // Record LY at $C000.
        0xf0, 0x41, 0xea, 0x01, 0xc0,       // Record STAT at $C001.
        0xf0, 0x0f, 0xea, 0x02, 0xc0,       // Record IF at $C002.
        0x18, 0xfe,                         // Idle.
    ]));
    runFirstFrame(game);
    assert.equal(game.mmu.readByte(0xc000), 144, 'ROM reached VBlank within its first frame');
    assert.equal(game.mmu.readByte(0xc001) & 3, 1, 'STAT reported VBlank mode');
    assert.equal(game.mmu.readByte(0xc002) & 1, 1, 'PPU requested the VBlank interrupt');
});

test('the first VBlank interrupt wakes HALT and returns control to the ROM', () => {
    const game = new GameBoy(canvas);
    game.loadRom(makeRom([
        0xf3, 0xaf, 0xe0, 0x0f,             // DI / clear any pending IF
        0x3e, 0xe1, 0xea, 0xff, 0xff,       // Enable VBlank; IE bits 5–7 have no effect.
        0xfb, 0x00, 0x76,                   // EI / NOP / HALT
        0x3e, 0x42, 0xea, 0x01, 0xc0,       // Record return from HALT at $C001.
        0x18, 0xfe,
    ], [
        0xf0, 0x44, 0xea, 0x00, 0xc0,       // VBlank vector records LY at $C000.
        0xd9,                               // RETI
    ]));
    runFirstFrame(game);
    assert.equal(game.mmu.readByte(0xc000), 144, 'VBlank vector ran on the first VBlank line');
    assert.equal(game.mmu.readByte(0xc001), 0x42, 'ROM resumed after HALT');
});
