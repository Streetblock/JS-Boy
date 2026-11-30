import assert from 'node:assert/strict';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

const RAM_ENABLE = 0x0000;
const RAM = 0xa000;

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

function loadCartridge(type) {
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData() {},
        }),
    });
    const rom = new Uint8Array(32 * 1024);
    rom[0x147] = type;
    rom[0x149] = 0x02; // 8 KiB of battery-backed RAM.
    game.loadRom(rom);
    return game;
}

for (const [name, type] of [['MBC1', 0x03], ['MBC3', 0x10]]) {
    test(`${name} ignores a write after $0B disables RAM, including across a reload`, () => {
        const game = loadCartridge(type);
        const { mmu } = game;
        mmu.writeByte(RAM_ENABLE, 0x0a);
        mmu.writeByte(RAM, 0x42);
        mmu.writeByte(RAM_ENABLE, 0x0b);
        mmu.writeByte(RAM, 0x99);
        const lockedRead = mmu.readByte(RAM);
        mmu.writeByte(RAM_ENABLE, 0x1a); // Any high nibble is valid.
        const liveValue = mmu.readByte(RAM);
        game.stop(); // Flush the save through the normal cartridge path.

        const reopened = loadCartridge(type);
        reopened.mmu.writeByte(RAM_ENABLE, 0x0a);
        assert.equal(reopened.mmu.readByte(RAM), 0x42, 'the original value survived the reload');
        assert.equal(liveValue, 0x42, 'the original value survived the locked write');
        assert.equal(lockedRead, 0xff, 'RAM is inaccessible while locked');
    });
}
