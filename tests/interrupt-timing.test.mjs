import assert from 'node:assert/strict';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });

function loadNopRom() {
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
            putImageData() {},
        }),
    });
    game.loadRom(new Uint8Array(32768)); // Opcode $00 (NOP) at every interrupt vector.
    return game;
}

const interrupts = [
    ['VBlank', 0x01, 0x40],
    ['LCD STAT', 0x02, 0x48],
    ['Timer', 0x04, 0x50],
    ['Serial', 0x08, 0x58],
    ['Joypad', 0x10, 0x60],
];

for (const [name, mask, vector] of interrupts) {
    test(`${name} interrupt entry takes 20 T-cycles and its first NOP brings the total to 24`, () => {
        const { cpu, mmu } = loadNopRom();
        const returnAddress = cpu.pc;
        const initialStack = cpu.sp;
        cpu.ime = true;
        mmu.writeByte(0xffff, mask); // Enable just this source.
        mmu.writeByte(0xff0f, 0x1f); // Other pending requests must survive entry.

        const entryCycles = cpu.step();
        assert.equal(entryCycles, 20);
        assert.equal(cpu.pc, vector, 'the handler has not executed yet');
        assert.equal(cpu.sp, initialStack - 2);
        assert.equal(mmu.readWord(cpu.sp), returnAddress);
        assert.equal(cpu.ime, false);
        assert.equal(mmu.readByte(0xff0f) & 0x1f, 0x1f & ~mask);

        const nopCycles = cpu.step();
        assert.equal(nopCycles, 4);
        assert.equal(entryCycles + nopCycles, 24);
        assert.equal(cpu.pc, vector + 1);
    });
}

test('the timer advances during interrupt entry before the first handler instruction', () => {
    const game = loadNopRom();
    game.cpu.ime = true;
    game.mmu.writeByte(0xffff, 1);
    game.mmu.writeByte(0xff0f, 1);
    game.mmu.writeByte(0xff07, 0x05); // TIMA increments every 16 T-cycles.
    game.isRunning = true;

    game.frame(20);
    assert.equal(game.cpu.pc, 0x40);
    assert.equal(game.mmu.readByte(0xff05), 1);
    game.frame(4);
    assert.equal(game.cpu.pc, 0x41);
});
