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

test('a timer reload during opcode fetch preempts the instruction and saves its address', () => {
    const { cpu, mmu, timer } = loadNopRom();
    mmu.writeByte(0xff80, 0xe0); // LDH [TAC],A
    mmu.writeByte(0xff81, 0x07);
    mmu.writeByte(0xff82, 0x04); // INC B must wait until the interrupt returns.
    mmu.writeByte(0xff04, 0);
    mmu.writeByte(0xff05, 0xff);
    mmu.writeByte(0xff07, 0x04);
    timer.step(512); // Disabling TAC now produces a falling edge.
    mmu.writeByte(0xffff, 0x04);
    mmu.writeByte(0xff0f, 0);
    cpu.pc = 0xff80;
    cpu.a = 0;
    cpu.ime = true;
    const previousB = cpu.b;

    assert.equal(cpu.step(), 12);
    assert.equal(mmu.readByte(0xff05), 0);
    assert.equal(mmu.readByte(0xff0f) & 4, 0);
    assert.equal(cpu.step(), 20);
    assert.equal(cpu.pc, 0x50);
    assert.equal(cpu.b, previousB);
    assert.equal(mmu.readWord(cpu.sp), 0xff82);
});
