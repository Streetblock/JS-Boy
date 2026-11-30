import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { assertBlarggRamPassed, runTestCartridge } from './rom-fixture.mjs';

const romDirectory = process.env.JSBOY_TEST_ROMS;
const models = ['DMG', 'CGB'];

for (const model of models) {
    test(`${model} initializes the boot sound registers and preserves wave RAM across APU power-off`, t => {
        const rom = new Uint8Array(32768);
        if (model === 'CGB') rom[0x143] = 0xc0;
        const { mmu, apu } = runTestCartridge(t, rom);
        const registers = [0xff11, 0xff12, 0xff24, 0xff25, 0xff26];
        assert.deepEqual(registers.map(address => mmu.readByte(address)), [0xbf, 0xf3, 0x77, 0xf3, 0xf1]);
        mmu.writeByte(0xff14, 0x40); // Enable the boot pulse's length counter without retriggering.
        apu.step(63 * 16384); // 63 length clocks at 256 Hz.
        assert.equal(mmu.readByte(0xff26) & 1, 1);
        apu.step(16384);
        assert.equal(mmu.readByte(0xff26) & 1, 0);

        mmu.writeByte(0xff26, 0x80);
        mmu.writeByte(0xff24, 0x73);
        mmu.writeByte(0xff25, 0xa3);
        mmu.writeByte(0xff30, 0x37);
        mmu.writeByte(0xff26, 0x80); // Already on.
        assert.equal(mmu.readByte(0xff24), 0x73);
        assert.equal(mmu.readByte(0xff25), 0xa3);

        mmu.writeByte(0xff26, 0);
        assert.equal(mmu.readByte(0xff26), 0x70);
        assert.equal(mmu.readByte(0xff30), 0x37);
        mmu.writeByte(0xff24, 0xff);
        mmu.writeByte(0xff25, 0xff);
        mmu.writeByte(0xff30, 0xc8);
        mmu.writeByte(0xff26, 0x80);
        assert.equal(mmu.readByte(0xff26), 0xf0);
        assert.equal(mmu.readByte(0xff24), 0);
        assert.equal(mmu.readByte(0xff25), 0);
        assert.equal(mmu.readByte(0xff30), 0xc8);
    });

    for (const name of ['01-registers', '11-regs after power']) {
        test(`Blargg ${model} sound: ${name}`, { skip: !romDirectory && 'Set JSBOY_TEST_ROMS to the gb-test-roms checkout' }, t => {
            const path = join(romDirectory, `${model.toLowerCase()}_sound`, 'rom_singles', name + '.gb');
            const rom = new Uint8Array(readFileSync(path));
            const game = runTestCartridge(t, rom);
            assert.equal(game.hardwareMode, model);
            assertBlarggRamPassed(game);
        });
    }
}
