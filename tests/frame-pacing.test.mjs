import assert from 'node:assert/strict';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

const CLOCK_HZ = 4_194_304;
const VBLANK_COUNTER = 0xc000;

function createDisplay(t) {
    let now = 1000;
    let nextId = 0;
    const pending = new Map();
    t.mock.method(performance, 'now', () => now);
    globalThis.requestAnimationFrame = callback => {
        pending.set(++nextId, callback);
        return nextId;
    };
    globalThis.cancelAnimationFrame = id => pending.delete(id);
    globalThis.window = { addEventListener() {}, performance, requestAnimationFrame, cancelAnimationFrame };
    globalThis.document = { querySelectorAll: () => [] };
    Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });

    return {
        setTime(time) { now = time; },
        paint(time) {
            now = time;
            // Requests made by a callback are delivered at the next display refresh.
            for (const id of [...pending.keys()]) {
                const callback = pending.get(id);
                if (pending.delete(id)) callback(now);
            }
        },
        pending,
    };
}

function loadCounterRom() {
    let presented = 0;
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData() { presented++; },
        }),
    });
    const rom = new Uint8Array(32768);
    rom.set([0xc3, 0x50, 0x01], 0x100);     // JP $0150
    rom.set([
        0x21, 0x00, 0xc0,                   // HL points to the guest's VBlank counter.
        0xaf, 0xe0, 0x0f,                   // Clear the post-boot interrupt request.
        0x3e, 0x01, 0xea, 0xff, 0xff,       // Enable only VBlank.
        0xfb, 0x18, 0xfe,                   // EI, then loop on a 12-cycle instruction.
    ], 0x150);
    rom.set([0x34, 0xd9], 0x40);            // INC [HL], RETI
    game.loadRom(rom);

    let cycles = 0;
    const cpuStep = game.cpu.step.bind(game.cpu);
    game.cpu.step = () => {
        const executed = cpuStep();
        cycles += executed;
        return executed;
    };
    return { game, cycles: () => cycles, presented: () => presented };
}

for (const hz of [30, 60, 120, 144]) {
    test(`one second at ${hz} Hz advances the DMG clock and the ROM at hardware speed`, t => {
        const display = createDisplay(t);
        const { game, cycles, presented } = loadCounterRom();
        game.run();
        const initialCycles = cycles();
        const initialVBlanks = game.mmu.readByte(VBLANK_COUNTER);
        for (let frame = 1; frame <= hz; frame++) display.paint(1000 + frame * 1000 / hz);

        const elapsedCycles = cycles() - initialCycles;
        const vblanks = game.mmu.readByte(VBLANK_COUNTER) - initialVBlanks;
        t.diagnostic(`${elapsedCycles} T-cycles, ${vblanks} VBlanks`);
        // The core finishes the current instruction; its overshoot must not accumulate.
        assert.ok(Math.abs(elapsedCycles - CLOCK_HZ) <= 16, `expected one second, got ${elapsedCycles} T-cycles`);
        assert.equal(vblanks, 59);
        assert.equal(presented(), vblanks, 'canvas receives completed DMG pictures');
        game.stop();
    });
}

test('restarting after a pause keeps a single animation loop and excludes paused time', t => {
    const display = createDisplay(t);
    const { game, cycles } = loadCounterRom();
    game.run();
    display.paint(1000);
    display.paint(1020);
    game.stop();
    const stoppedAt = cycles();

    display.setTime(91_020); // No callbacks while the page is in the background.
    game.run();
    display.paint(91_020);
    const resumedAt = cycles();
    assert.equal(resumedAt, stoppedAt, 'resuming must not replay the paused interval');
    assert.equal(display.pending.size, 1, 'a callback from before stop must not create a second loop');
    display.paint(91_040);
    assert.ok(Math.abs(cycles() - resumedAt - CLOCK_HZ * 0.02) <= 16);
    game.stop();
});

test('a long gap between callbacks has bounded catch-up and leaves the next tick at normal speed', t => {
    const display = createDisplay(t);
    const { game, cycles } = loadCounterRom();
    game.run();
    display.paint(1020);
    const beforeGap = cycles();
    display.paint(2020);
    const afterGap = cycles();
    assert.ok(afterGap - beforeGap <= CLOCK_HZ * 0.1 + 16, 'catch up at most 100 ms');
    display.paint(2040);
    assert.ok(Math.abs(cycles() - afterGap - CLOCK_HZ * 0.02) <= 16, 'discard the excess backlog');
    game.stop();
});
