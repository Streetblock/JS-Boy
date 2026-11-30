import { GameBoy } from '../lib/emulator.js';

export function runTestCartridge(t, rom) {
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
            putImageData() {},
        }),
    });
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
