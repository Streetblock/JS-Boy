import assert from 'node:assert/strict';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });

const DIV = 0xff04;
const TIMA = 0xff05;
const TMA = 0xff06;
const TAC = 0xff07;
const IF = 0xff0f;
const TIMER_INTERRUPT = 0x04;

function loadTimerGame(modulo = 0) {
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData() {},
        }),
    });
    game.loadRom(new Uint8Array(32768)); // NOPs advance the CPU four T-cycles at a time.
    game.mmu.writeByte(DIV, 0);
    game.mmu.writeByte(IF, 0);
    game.mmu.writeByte(TMA, modulo);
    game.mmu.writeByte(TIMA, 0xff);
    game.mmu.writeByte(TAC, 0x05); // Enabled, one increment every 16 T-cycles.
    return game;
}

test('TIMA reaches 1 at T-cycle 32 after overflow while the CPU executes NOPs', () => {
    const game = loadTimerGame();
    game.isRunning = true;
    game.frame(16);
    assert.equal(game.mmu.readByte(TIMA), 0, 'overflow at cycle 16');
    assert.equal(game.mmu.readByte(IF) & TIMER_INTERRUPT, 0);
    game.frame(4);
    assert.equal(game.mmu.readByte(TIMA), 0, 'reload from TMA at cycle 20');
    assert.equal(game.mmu.readByte(IF) & TIMER_INTERRUPT, TIMER_INTERRUPT);
    game.frame(12);
    assert.equal(game.mmu.readByte(TIMA), 1, 'next increment at cycle 32');
});

test('TIMA reloads after four T-cycles and keeps the original divider phase', () => {
    const { timer, mmu } = loadTimerGame(0x42);
    timer.step(15);
    assert.equal(mmu.readByte(TIMA), 0xff);
    timer.step(1);
    assert.equal(mmu.readByte(TIMA), 0);
    timer.step(3);
    assert.equal(mmu.readByte(TIMA), 0);
    assert.equal(mmu.readByte(IF) & TIMER_INTERRUPT, 0);
    timer.step(1);
    assert.equal(mmu.readByte(TIMA), 0x42);
    assert.equal(mmu.readByte(IF) & TIMER_INTERRUPT, TIMER_INTERRUPT);
    timer.step(11);
    assert.equal(mmu.readByte(TIMA), 0x42);
    timer.step(1);
    assert.equal(mmu.readByte(TIMA), 0x43);
});

test('one 32-T-cycle timer step processes the overflow, reload and next increment', () => {
    const { timer, mmu } = loadTimerGame();
    timer.step(32);
    assert.equal(mmu.readByte(TIMA), 1);
    assert.equal(mmu.readByte(IF) & TIMER_INTERRUPT, TIMER_INTERRUPT);
});

test('successive overflows request interrupts every 16 T-cycles when TMA is $FF', () => {
    const { timer, mmu } = loadTimerGame(0xff);
    const requests = [];
    for (let cycle = 4; cycle <= 80; cycle += 4) {
        timer.step(4);
        if (mmu.readByte(IF) & TIMER_INTERRUPT) {
            requests.push(cycle);
            mmu.writeByte(IF, 0);
        }
    }
    assert.deepEqual(requests, [20, 36, 52, 68]);
});
