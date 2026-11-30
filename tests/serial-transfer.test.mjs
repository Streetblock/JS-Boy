import assert from 'node:assert/strict';
import test from 'node:test';
import { runTestCartridge } from './rom-fixture.mjs';

const SB = 0xff01;
const SC = 0xff02;
const DIV = 0xff04;
const IF = 0xff0f;

function serialGame(t, color = false) {
    const rom = new Uint8Array(32768);
    if (color) rom[0x143] = 0xc0;
    const game = runTestCartridge(t, rom);
    game.cpu.pc = 0xc000; // Execute NOPs in WRAM so each CPU step takes exactly four T-cycles.
    return game;
}

test('DMG shifts one bit at a time and requests IF.3 on the eighth bit', t => {
    const game = serialGame(t);
    const { mmu } = game;
    assert.equal(mmu.readByte(SC), 0x7e);
    mmu.writeByte(DIV, 0);
    mmu.writeByte(IF, 1); // Keep the pending VBlank request through the serial transfer.
    mmu.writeByte(SB, 0x80);
    mmu.writeByte(SC, 0x83); // Bit 1 reads high but cannot request CGB speed on DMG.
    assert.equal(mmu.readByte(SC), 0xff);
    game.frame(508);
    assert.equal(mmu.readByte(SB), 0x80);
    game.frame(4);
    assert.equal(mmu.readByte(SB), 0x01);
    game.frame(7 * 512 - 4);
    assert.equal(mmu.readByte(SB), 0x7f);
    assert.equal(mmu.readByte(SC), 0xff);
    assert.equal(mmu.readByte(IF) & 0x1f, 1);
    game.frame(4);
    assert.equal(mmu.readByte(SB), 0xff);
    assert.equal(mmu.readByte(SC), 0x7f);
    assert.equal(mmu.readByte(IF) & 0x1f, 9);
});

test('an external transfer waits for a peer and can be cancelled or restarted', t => {
    const game = serialGame(t);
    const { mmu } = game;
    mmu.writeByte(IF, 0);
    mmu.writeByte(SB, 0x34);
    mmu.writeByte(SC, 0x80);
    game.frame(8192);
    assert.equal(mmu.readByte(SB), 0x34);
    assert.equal(mmu.readByte(SC), 0xfe);
    assert.equal(mmu.readByte(IF) & 8, 0);

    mmu.writeByte(SC, 0);
    assert.equal(mmu.readByte(SC), 0x7e);
    mmu.writeByte(DIV, 0);
    mmu.writeByte(SC, 0x81);
    game.frame(512);
    assert.equal(mmu.readByte(SB), 0x69);
    mmu.writeByte(SC, 1); // Abort a partially sent internal transfer.
    game.frame(4096);
    assert.equal(mmu.readByte(SB), 0x69);
    assert.equal(mmu.readByte(IF) & 8, 0);
    mmu.writeByte(SC, 0x81);
    game.frame(4092);
    assert.equal(mmu.readByte(SC) & 0x80, 0x80);
    game.frame(4);
    assert.equal(mmu.readByte(SB), 0xff);
    assert.equal(mmu.readByte(IF) & 8, 8);
});

test('writing SC during the high half-cycle shifts the final edge of the old clock', t => {
    const game = serialGame(t);
    const { mmu } = game;
    mmu.writeByte(DIV, 0);
    mmu.writeByte(IF, 0);
    mmu.writeByte(SB, 0);
    mmu.writeByte(SC, 0x81);
    game.frame(256);
    assert.equal(mmu.readByte(SB), 0);
    mmu.writeByte(SC, 0);
    assert.equal(mmu.readByte(SB), 1);
    assert.equal(mmu.readByte(IF) & 8, 0);

    mmu.writeByte(SC, 0x81);
    game.frame(256);
    mmu.writeByte(SC, 0x81);
    assert.equal(mmu.readByte(SB), 3);
    game.frame(256);
    game.loadRom(new Uint8Array(32768));
    assert.equal(mmu.readByte(SB), 0);
    assert.equal(mmu.readByte(SC), 0x7e);
});

test('resetting DIV clocks the serial edge when its divider tap was high', t => {
    const game = serialGame(t);
    const { mmu } = game;
    mmu.writeByte(DIV, 0);
    mmu.writeByte(SB, 0x30);
    mmu.writeByte(SC, 0x81);
    game.frame(256 + 128);
    assert.equal(mmu.readByte(SB), 0x30);
    mmu.writeByte(DIV, 0);
    assert.equal(mmu.readByte(SB), 0x61);
    mmu.writeByte(DIV, 0);
    assert.equal(mmu.readByte(SB), 0x61);
});

test('native CGB serial rates follow bit 1 of SC and the CPU double-speed clock', t => {
    const game = serialGame(t, true);
    const { mmu } = game;
    assert.equal(mmu.readByte(SC), 0x7f);
    mmu.writeByte(SC, 0);
    assert.equal(mmu.readByte(SC), 0x7c);

    for (const doubleSpeed of [false, true]) {
        game.doubleSpeed = doubleSpeed;
        for (const fast of [false, true]) {
            const control = fast ? 0x83 : 0x81;
            const bitDots = (fast ? 16 : 512) / (doubleSpeed ? 2 : 1);
            const machineCycleDots = doubleSpeed ? 2 : 4;
            mmu.writeByte(DIV, 0);
            mmu.writeByte(IF, 0);
            mmu.writeByte(SB, 0x42);
            mmu.writeByte(SC, control);
            game.frame(bitDots);
            assert.equal(mmu.readByte(SB), 0x85);
            game.frame(7 * bitDots - machineCycleDots);
            assert.equal(mmu.readByte(SC), 0x7c | control);
            assert.equal(mmu.readByte(IF) & 8, 0);
            game.frame(machineCycleDots);
            assert.equal(mmu.readByte(SB), 0xff);
            assert.equal(mmu.readByte(SC), 0x7c | (control & 3));
            assert.equal(mmu.readByte(IF) & 8, 8);
        }
    }
});
