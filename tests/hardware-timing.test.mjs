import assert from 'node:assert/strict';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

function loadProgram(program = []) {
    let draws = 0;
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
            putImageData() { draws++; },
        }),
    });
    const rom = new Uint8Array(32768);
    rom.set(program, 0x100);
    game.loadRom(rom);
    return { game, draws: () => draws };
}

test('the first EI takes effect after a second EI', () => {
    const { game: { cpu, mmu } } = loadProgram([0xfb, 0xfb, 0x04]); // EI; EI; INC B
    mmu.writeByte(0xffff, 1);
    mmu.writeByte(0xff0f, 1);
    cpu.step();
    assert.equal(cpu.ime, false);
    cpu.step();
    assert.equal(cpu.step(), 20);
    assert.equal(cpu.pc, 0x40);
    assert.equal(mmu.readWord(cpu.sp), 0x102);
    assert.equal(cpu.b, 0);
});

test('OAM DMA copies one byte per M-cycle and blocks CPU access to the source bus', () => {
    const { game: { cpu, mmu } } = loadProgram();
    const routine = [0xe0, 0x46, 0xfa, 0x00, 0xc0, 0x77]; // LDH [DMA],A; LD A,[$c000]; LD [HL],A
    routine.forEach((byte, index) => mmu.writeByte(0xff80 + index, byte));
    cpu.pc = 0xff80;
    cpu.a = 0xc0;
    cpu.hl = 0xc000;
    mmu.writeByte(0xc000, 0x51);
    mmu.writeByte(0xc09f, 0x52);
    cpu.step();
    assert.equal(mmu.memory[0xfe00], 0);
    assert.equal(mmu.memory[0xfe9f], 0);
    cpu.step();
    assert.equal(cpu.a, 0xff);
    assert.equal(mmu.memory[0xfe00], 0x51);
    cpu.step();
    assert.equal(mmu.readByte(0xc000), 0x51);
    mmu.step(640 - 16 - 8);
    assert.equal(mmu.isOamDmaActive(), true);
    assert.equal(mmu.memory[0xfe9f], 0);
    mmu.step(4);
    assert.equal(mmu.memory[0xfe9f], 0x52);
    assert.equal(mmu.readCpuByte(0xc000), 0xff);
    mmu.step(4);
    assert.equal(mmu.readCpuByte(0xc000), 0x51);
});

test('DMG keeps the other memory bus and I/O accessible during OAM DMA', () => {
    const { game: { mmu } } = loadProgram([0x3c]);
    mmu.writeByte(0xff40, 0);
    mmu.writeByte(0x8000, 0x42);
    mmu.writeByte(0xff46, 0x80);
    mmu.step(8);
    assert.equal(mmu.readCpuByte(0x100), 0x3c);
    mmu.writeCpuByte(0xddff, 0x51);
    assert.equal(mmu.readCpuByte(0xfdff), 0x51);
    mmu.writeCpuByte(0xff42, 0x15);
    assert.equal(mmu.readCpuByte(0xff42), 0x15);
    assert.equal(mmu.readCpuByte(0xfe00), 0xff);

    mmu.writeCpuByte(0xff46, 0xc0);
    mmu.step(8);
    assert.equal(mmu.readCpuByte(0x8000), 0x42);
    assert.equal(mmu.readCpuByte(0x100), 0xff);
    assert.equal(mmu.readCpuByte(0xddff), 0xff);
});

test('OAM DMA starts in the second M-cycle and a restart lets the previous copy finish one more byte', () => {
    const { game: { mmu } } = loadProgram();
    mmu.writeByte(0xff40, 0);
    mmu.writeByte(0xfe00, 0x11);
    mmu.writeByte(0xc000, 0x21);
    mmu.writeByte(0xc001, 0x22);
    mmu.writeByte(0xd000, 0x31);
    mmu.writeByte(0xff46, 0xc0);
    mmu.step(4);
    assert.equal(mmu.readCpuByte(0xfe00), 0x11);
    mmu.step(4);
    assert.equal(mmu.readCpuByte(0xfe00), 0xff);
    assert.equal(mmu.memory[0xfe00], 0x21);

    mmu.writeByte(0xff46, 0xd0);
    mmu.step(4);
    assert.equal(mmu.memory[0xfe01], 0x22);
    mmu.step(4);
    assert.equal(mmu.memory[0xfe00], 0x31);
});

test('LCD disable resets LY and mode, and re-enable draws scanline 0 before entering VBlank', () => {
    const { game: { mmu, ppu }, draws } = loadProgram();
    mmu.writeByte(0xff40, 0);
    assert.equal(mmu.readByte(0xff41) & 3, 0);
    assert.equal(mmu.readByte(0xff44), 0);
    mmu.writeByte(0xff41, 0x03);
    mmu.writeByte(0xff44, 99);
    assert.equal(mmu.readByte(0xff41) & 3, 0);
    assert.equal(mmu.readByte(0xff44), 0);
    ppu.step(70224);
    assert.equal(draws(), 1); // The display stays blank until LCD restarts.
    mmu.writeByte(0xff0f, 0);
    mmu.writeByte(0xff40, 0x91);
    ppu.step(80);
    assert.equal(mmu.readByte(0xff41) & 3, 3);
    assert.equal(mmu.readByte(0xff44), 0);
    assert.equal(mmu.readByte(0xff0f) & 1, 0);
    ppu.step(456);
    assert.equal(mmu.readByte(0xff44), 1);
    ppu.step(143 * 456);
    assert.equal(mmu.readByte(0xff41) & 3, 1);
    assert.equal(mmu.readByte(0xff0f) & 1, 1);
    assert.equal(draws(), 1); // LCD blanks the first frame after enable.
    ppu.step(70224);
    assert.equal(draws(), 2);
});

test('EI followed by a bugged HALT pushes the HALT address', () => {
    const { game: { cpu, mmu } } = loadProgram([0xfb, 0x76]); // EI; HALT
    mmu.writeByte(0xffff, 1);
    mmu.writeByte(0xff0f, 1);
    cpu.step();
    cpu.step();
    assert.equal(cpu.step(), 20);
    assert.equal(cpu.pc, 0x40);
    assert.equal(mmu.readWord(cpu.sp), 0x101);
    cpu.step();
    assert.equal(cpu.pc, 0x41);
});

test('pushing the high return-address byte to IE can cancel interrupt dispatch', () => {
    const { game: { cpu, mmu } } = loadProgram();
    cpu.pc = 0x235;
    cpu.sp = 0;
    cpu.ime = true;
    mmu.writeByte(0xffff, 4);
    mmu.writeByte(0xff0f, 4);
    assert.equal(cpu.step(), 20);
    assert.equal(cpu.pc, 0);
    assert.equal(cpu.sp, 0xfffe);
    assert.equal(mmu.readByte(0xffff), 2);
    assert.equal(mmu.readByte(0xfffe), 0x35);
    assert.equal(mmu.readByte(0xff0f) & 0x1f, 4);
    assert.equal(cpu.ime, false);
});

test('offscreen sprites use OAM slots and a visible window and sprite extend the transfer', () => {
    const { game: { mmu, ppu } } = loadProgram();
    mmu.writeByte(0xff40, 0);
    for (let i = 0; i < 11; i++) {
        mmu.writeByte(0xfe00 + 4 * i, 16);
        mmu.writeByte(0xfe01 + 4 * i, i === 10 ? 8 : 168);
    }
    mmu.writeByte(0xff4b, 167); // Window starts immediately beyond the right edge.
    mmu.writeByte(0xff40, 0xb3);
    ppu.step(77);
    assert.equal(ppu.mode, 3);
    ppu.step(172);
    assert.equal(ppu.mode, 0); // The eleventh sprite was not selected.

    mmu.writeByte(0xfe00, 0); // Free a slot for the sprite at screen x=0.
    mmu.writeByte(0xff4b, 7); // Window starts at screen x=0.
    ppu.step(204 + 80);
    ppu.step(172 + 6 + 11 - 1);
    assert.equal(ppu.mode, 3);
    ppu.step(1);
    assert.equal(ppu.mode, 0);
});
