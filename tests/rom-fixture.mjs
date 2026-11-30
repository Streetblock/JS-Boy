import assert from 'node:assert/strict';
import { GameBoy } from '../lib/emulator.js';

export function runTestCartridge(t, rom, options) {
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
            putImageData() {},
        }),
    }, options);
    // Battery-backed test cartridges use Web Storage even without a browser.
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const saves = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
            getItem: key => saves.get(key) ?? null,
            setItem: (key, value) => saves.set(key, value),
        },
    });
    t.after(() => {
        try {
            game.stop();
        } finally {
            if (original) Object.defineProperty(globalThis, 'localStorage', original);
            else delete globalThis.localStorage;
        }
    });
    t.mock.method(console, 'log', () => {});
    game.loadRom(rom);
    game.isRunning = true;
    return game;
}

export function assertBlarggRamPassed(game, maxFrames = 600) {
    const ram = game.mmu.mbc.ram;
    for (let frame = 0; frame < maxFrames; frame++) {
        game.frame();
        // Blargg writes DE B0 61 at A001 and a status byte at A000 (80 while running).
        if (ram[1] !== 0xde || ram[2] !== 0xb0 || ram[3] !== 0x61 || ram[0] >= 0x80) continue;
        const end = ram.indexOf(0, 4);
        const text = Buffer.from(ram.subarray(4, end >= 0 ? end : ram.length)).toString();
        assert.equal(ram[0], 0, text);
        return;
    }
    assert.fail(`No final result in cartridge RAM after ${maxFrames} frames (PC ${game.cpu.pc.toString(16)})`);
}
