import assert from 'node:assert/strict';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

const BANK = 0x4000;
const RAM = 0xa000;

Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: () => null, setItem() {} },
});
Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: { getGamepads: () => [] },
});

function loadCartridge(t, type, ramSize) {
    const rom = new Uint8Array(32 * 1024);
    rom[0x147] = type;
    rom[0x149] = ramSize;
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData() {},
        }),
    });
    game.loadRom(rom);
    t.after(() => game.stop());
    return game;
}

for (const type of [0x1d, 0x1e]) {
    test(`MBC5 rumble type 0x${type.toString(16)} keeps RAM selected when its motor toggles`, t => {
        const game = loadCartridge(t, type, 0x05); // 64 KiB: eight RAM banks.
        const { mmu } = game;
        mmu.writeByte(0, 0x0a);
        mmu.writeByte(BANK, 0);
        mmu.writeByte(RAM, 0x31);
        mmu.writeByte(BANK, 7);
        mmu.writeByte(RAM, 0x72);
        assert.equal(game.isRumbling, false);

        mmu.writeByte(BANK, 0x0f); // Turn on the motor while bank 7 is selected.
        assert.equal(game.isRumbling, true);
        assert.equal(mmu.readByte(RAM), 0x72);
        mmu.writeByte(RAM, 0x7b);
        mmu.writeByte(BANK, 7);
        assert.equal(game.isRumbling, false);
        assert.equal(mmu.readByte(RAM), 0x7b);

        mmu.writeByte(BANK, 0x08);
        assert.equal(game.isRumbling, true);
        assert.equal(mmu.readByte(RAM), 0x31);
        mmu.writeByte(BANK, 0);
        assert.equal(game.isRumbling, false);
        assert.equal(mmu.readByte(RAM), 0x31);
    });
}

test('MBC5 rumble without RAM still switches its motor on and off', t => {
    const game = loadCartridge(t, 0x1c, 0);
    game.mmu.writeByte(BANK, 0x08);
    assert.equal(game.isRumbling, true);
    game.mmu.writeByte(BANK, 0);
    assert.equal(game.isRumbling, false);
});

for (const type of [0x1a, 0x1b]) {
    test(`MBC5 type 0x${type.toString(16)} uses bit 3 for RAM banks without rumbling`, t => {
        const game = loadCartridge(t, type, 0x04); // 128 KiB: sixteen RAM banks.
        const { mmu } = game;
        mmu.writeByte(0, 0x0a);
        mmu.writeByte(BANK, 7);
        mmu.writeByte(RAM, 0x77);
        mmu.writeByte(BANK, 15);
        assert.equal(game.isRumbling, false);
        mmu.writeByte(RAM, 0xff);
        mmu.writeByte(BANK, 7);
        assert.equal(mmu.readByte(RAM), 0x77);
        mmu.writeByte(BANK, 15);
        assert.equal(mmu.readByte(RAM), 0xff);
    });
}
