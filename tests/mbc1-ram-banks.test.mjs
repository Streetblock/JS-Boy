import assert from 'node:assert/strict';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

const RAM = 0xa000;
const BANK = 0x4000;
const MODE = 0x6000;
const rom = new Uint8Array(128 * 1024);
rom[0x147] = 0x03; // MBC1 with battery-backed RAM
rom[0x148] = 0x02; // 128 KiB ROM
rom[0x149] = 0x03; // Four 8 KiB RAM banks

test.beforeEach(() => {
    const saves = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
            getItem: key => saves.get(key) ?? null,
            setItem: (key, value) => saves.set(key, value),
        },
    });
});

function loadCartridge(cartridgeRom = rom) {
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
            putImageData() {},
        }),
    });
    game.loadRom(cartridgeRom);
    game.mmu.writeByte(0x0000, 0x0a); // Enable cartridge RAM.
    return game;
}

test('writing in mode 0 preserves the previously selected RAM bank across a save and reload', () => {
    const game = loadCartridge();
    game.mmu.writeByte(RAM, 0x11);
    game.mmu.writeByte(MODE, 1);
    game.mmu.writeByte(BANK, 1);
    game.mmu.writeByte(RAM, 0x22);
    game.mmu.writeByte(MODE, 0);
    game.mmu.writeByte(RAM, 0x33);
    game.stop(); // Flush the pending battery save before opening a new session.

    const { mmu } = loadCartridge();
    const bank0 = mmu.readByte(RAM);
    mmu.writeByte(MODE, 1);
    mmu.writeByte(BANK, 1);
    const bank1 = mmu.readByte(RAM);
    assert.deepEqual([bank0, bank1], [0x33, 0x22]);
});

test('mode 0 exposes RAM bank 0 while remembering bank selections for mode 1', t => {
    const game = loadCartridge();
    t.after(() => game.stop());
    const { mmu } = game;
    mmu.writeByte(MODE, 1);
    for (let bank = 0; bank < 4; bank++) {
        mmu.writeByte(BANK, bank);
        mmu.writeByte(RAM, 0x10 + bank);
    }
    mmu.writeByte(MODE, 0);
    assert.equal(mmu.readByte(RAM), 0x10);
    mmu.writeByte(MODE, 1);
    assert.equal(mmu.readByte(RAM), 0x13, 'mode changes retain the bank register');

    mmu.writeByte(MODE, 0);
    mmu.writeByte(BANK, 2);
    assert.equal(mmu.readByte(RAM), 0x10);
    mmu.writeByte(MODE, 1);
    assert.equal(mmu.readByte(RAM), 0x12, 'a bank selected in mode 0 takes effect in mode 1');
});

test('a 128 KiB ROM with 8 KiB RAM ignores unwired bank bits in both modes', t => {
    const smallCart = rom.slice();
    smallCart[0x149] = 0x02; // One RAM bank.
    smallCart[0x4000] = 0x5a; // First byte of ROM bank 1.
    const game = loadCartridge(smallCart);
    t.after(() => game.stop());
    const { mmu } = game;
    mmu.writeByte(RAM, 0x11);
    mmu.writeByte(BANK, 3);
    for (const mode of [0, 1]) {
        mmu.writeByte(MODE, mode);
        assert.equal(mmu.readByte(0x4000), 0x5a);
        assert.equal(mmu.readByte(RAM), 0x11);
    }
    mmu.writeByte(RAM, 0x22);
    mmu.writeByte(MODE, 0);
    assert.equal(mmu.readByte(RAM), 0x22);
});
