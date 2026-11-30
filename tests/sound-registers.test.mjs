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

    test(`${model} length enable and retrigger on either side of the sequencer tick`, t => {
        const rom = new Uint8Array(32768);
        if (model === 'CGB') rom[0x143] = 0xc0;
        const { mmu, apu } = runTestCartridge(t, rom);
        const channels = [
            // Length, DAC and control registers for the two pulse channels, wave and noise.
            [0xff11, 0xff12, 0xff14],
            [0xff16, 0xff17, 0xff19],
            [0xff1b, 0xff1a, 0xff1e],
            [0xff20, 0xff21, 0xff23],
        ];
        for (const [length, dac, control] of channels) {
            mmu.writeByte(dac, 0x80);
            mmu.writeByte(length, 0xff); // One length tick remaining.
            mmu.writeByte(control, 0x80);
        }
        apu.step(8191); // One T-cycle before the first length clock.
        for (const [, , control] of channels) mmu.writeByte(control, 0x40);
        assert.equal(mmu.readByte(0xff26), 0xff);
        apu.step(1);
        assert.equal(mmu.readByte(0xff26), 0xf0);

        for (const [length, , control] of channels) {
            mmu.writeByte(control, 0);
            mmu.writeByte(length, 0xff);
            mmu.writeByte(control, 0xc0); // Enable takes 1 to 0, then trigger reloads.
            mmu.writeByte(control, 0xc0); // Retrigger with a running counter.
        }
        apu.step(62 * 16384);
        assert.equal(mmu.readByte(0xff26), 0xff);
        apu.step(16384);
        assert.equal(mmu.readByte(0xff26), 0xf4); // 63 ticks for pulse and noise.
        apu.step(191 * 16384);
        assert.equal(mmu.readByte(0xff26), 0xf4);
        apu.step(16384);
        assert.equal(mmu.readByte(0xff26), 0xf0); // 255 ticks for wave.
    });

    for (const name of ['01-registers', '03-trigger', '11-regs after power']) {
        test(`Blargg ${model} sound: ${name}`, { skip: !romDirectory && 'Set JSBOY_TEST_ROMS to the gb-test-roms checkout' }, t => {
            const path = join(romDirectory, `${model.toLowerCase()}_sound`, 'rom_singles', name + '.gb');
            const rom = new Uint8Array(readFileSync(path));
            const game = runTestCartridge(t, rom);
            assert.equal(game.hardwareMode, model);
            // 03-trigger takes about 1,010 frames to time all four channels.
            assertBlarggRamPassed(game, 1200);
        });
    }
}
