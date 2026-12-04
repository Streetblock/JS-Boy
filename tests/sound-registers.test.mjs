import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { assertBlarggRamPassed, runTestCartridge } from './rom-fixture.mjs';

const romDirectory = process.env.JSBOY_TEST_ROMS;
const sameSuiteDirectory = process.env.JSBOY_SAMESUITE_ROMS;
const models = ['DMG', 'CGB'];

const wave = Array.from({ length: 16 }, (_, i) => (i << 4) | (15 - i));

function startWave(mmu) {
    mmu.writeByte(0xff1a, 0); // Restore ordinary CPU access before reloading the pattern.
    wave.forEach((value, i) => mmu.writeByte(0xff30 + i, value));
    mmu.writeByte(0xff1a, 0x80);
    mmu.writeByte(0xff1c, 0x20);
    mmu.writeByte(0xff1d, 0xfc);
    mmu.writeByte(0xff1e, 0x87); // Period $7fc gives eight dots per sample.
}

test('DMG leaves both PCM registers unmapped', t => {
    const { mmu } = runTestCartridge(t, new Uint8Array(32768));
    for (const address of [0xff76, 0xff77]) {
        assert.equal(mmu.readByte(address), 0xff);
        mmu.writeByte(address, 0);
        assert.equal(mmu.readByte(address), 0xff);
    }
});

test('CGB PCM12 aligns the initial trigger and retrigger to the duty clock', t => {
    const rom = new Uint8Array(32768);
    rom[0x143] = 0xc0;
    const game = runTestCartridge(t, rom);
    const { mmu } = game;
    mmu.writeByte(0xff26, 0);
    mmu.writeByte(0xff26, 0x80);
    mmu.writeByte(0xff11, 0xc0); // 75% duty, high on steps 1–6.
    mmu.writeByte(0xff12, 0x80);
    mmu.writeByte(0xff13, 0xff); // Four dots per step.

    game.advanceDots(2);
    mmu.writeByte(0xff14, 0x87);
    game.advanceDots(12);
    assert.equal(mmu.readByte(0xff76), 0);
    game.advanceDots(2);
    assert.equal(mmu.readByte(0xff76), 8, 'unaligned initial trigger rises after 14 dots');

    game.advanceDots(20); // Step 6, aligned to the duty clock.
    mmu.writeByte(0xff14, 0x87);
    game.advanceDots(6);
    assert.equal(mmu.readByte(0xff76), 8);
    game.advanceDots(2);
    assert.equal(mmu.readByte(0xff76), 0, 'aligned retrigger preserves phase and reaches step 7 after eight dots');
});

test('CGB NR14 writes update the pulse period at a reload boundary', t => {
    const rom = new Uint8Array(32768);
    rom[0x143] = 0xc0;
    const game = runTestCartridge(t, rom);
    const { mmu } = game;

    // At 12.5% duty and a 16-dot period, step 7 starts at dot 120 and ends at dot 136.
    for (const [writeDot, pcmAtOldEdge] of [[120, 0x0f], [124, 0]]) {
        mmu.writeByte(0xff26, 0);
        mmu.writeByte(0xff26, 0x80);
        mmu.writeByte(0xff11, 0);
        mmu.writeByte(0xff12, 0xf8);
        mmu.writeByte(0xff13, 0xfc);
        mmu.writeByte(0xff14, 0x87);

        game.advanceComponents(writeDot);
        mmu.writeByte(0xff14, 0); // Lower the frequency without triggering again.
        game.advanceComponents(132 - writeDot);
        assert.equal(mmu.readByte(0xff76), 0x0f, 'the current PCM sample stays high');
        game.advanceComponents(4);
        assert.equal(mmu.readByte(0xff76), pcmAtOldEdge, `NR14 write at dot ${writeDot}`);
    }
});

test('CGB APU clocks length on natural and written DIV falling edges at either CPU speed', t => {
    const rom = new Uint8Array(32768);
    rom[0x143] = 0xc0;
    const game = runTestCartridge(t, rom);
    const { mmu } = game;

    function startPulse() {
        mmu.writeByte(0xff26, 0);
        mmu.writeByte(0xff04, 0);
        mmu.writeByte(0xff26, 0x80);
        mmu.writeByte(0xff11, 0x3f); // One length tick remaining.
        mmu.writeByte(0xff12, 0x80);
        mmu.writeByte(0xff14, 0xc0);
    }

    for (const doubleSpeed of [false, true]) {
        game.doubleSpeed = doubleSpeed;
        const halfPeriod = doubleSpeed ? 0x2000 : 0x1000;
        startPulse();
        mmu.writeByte(0xff04, 0xff);
        assert.equal(mmu.readByte(0xff26) & 1, 1, 'resetting DIV while low does not clock length');
        game.advanceComponents(halfPeriod * 2 - 4);
        assert.equal(mmu.readByte(0xff26) & 1, 1, 'the rising edge does not clock length');
        game.advanceComponents(4);
        assert.equal(mmu.readByte(0xff26) & 1, 0, 'length expires on a natural falling edge');

        startPulse();
        game.advanceComponents(halfPeriod);
        assert.equal(mmu.readByte(0xff26) & 1, 1);
        mmu.writeByte(0xff04, 0xff);
        assert.equal(mmu.readByte(0xff26) & 1, 0, 'resetting DIV while high clocks length');
    }
});

test('CGB noise startup timing depends on the prescaler and trigger phase', t => {
    const rom = new Uint8Array(32768);
    rom[0x143] = 0xc0;
    const game = runTestCartridge(t, rom);
    const { mmu } = game;

    // Both NR43 values select a 16-dot LFSR period. Only the first uses a nonzero divisor.
    for (const [nr43, phaseOffset, firstHigh] of [
        [0x09, 0, 116], [0x09, 4, 112],
        [0x18, 0, 112], [0x18, 4, 112],
    ]) {
        mmu.writeByte(0xff26, 0);
        mmu.writeByte(0xff26, 0x80);
        game.advanceComponents(40 + phaseOffset);
        mmu.writeByte(0xff21, 0xf0);
        game.advanceComponents(20);
        mmu.writeByte(0xff22, nr43);
        game.advanceComponents(20);
        mmu.writeByte(0xff23, 0x80);

        const context = `NR43=${nr43.toString(16)}, phase offset ${phaseOffset}`;
        game.advanceComponents(firstHigh - 4);
        assert.equal(mmu.readByte(0xff77), 0, context);
        game.advanceComponents(4);
        assert.equal(mmu.readByte(0xff77), 0xf0, context);
    }
});

for (const mode of ['CGB', 'CGB-DMG']) {
    test(`${mode} NR43 reloads the noise prescaler only on a counter tick`, t => {
        const rom = new Uint8Array(32768);
        if (mode === 'CGB') rom[0x143] = 0xc0;
        const game = runTestCartridge(t, rom, { model: 'CGB' });
        const { mmu } = game;
        assert.equal(game.hardwareMode, mode);

        // Counter 24 reloads at dot 204. Counter 25 clocks the LFSR and takes PCM low.
        for (const [writeDot, nextClock] of [[204, 220], [208, 212]]) {
            mmu.writeByte(0xff26, 0);
            mmu.writeByte(0xff04, 0);
            mmu.writeByte(0xff26, 0x80);
            mmu.writeByte(0xff21, 0xf0);
            mmu.writeByte(0xff22, 0x09); // Short LFSR with an 8-dot prescaler.
            mmu.writeByte(0xff23, 0x80);

            game.advanceComponents(writeDot);
            mmu.writeByte(0xff22, 0x0a); // Double the prescaler period during playback.
            assert.equal(mmu.readByte(0xff22), 0x0a);
            game.advanceComponents(nextClock - writeDot - 4);
            assert.equal(mmu.readByte(0xff77), 0xf0, `PCM still high after the write at dot ${writeDot}`);
            game.advanceComponents(4);
            assert.equal(mmu.readByte(0xff77), 0, `the next LFSR clock after the write at dot ${writeDot}`);
        }
    });

    test(`${mode} PCM12 holds the current pulse step after a duty write`, t => {
        const rom = new Uint8Array(32768);
        if (mode === 'CGB') rom[0x143] = 0xc0;
        const game = runTestCartridge(t, rom, { model: 'CGB' });
        const { mmu } = game;
        assert.equal(game.hardwareMode, mode);
        mmu.writeByte(0xff26, 0);
        mmu.writeByte(0xff04, 0);
        mmu.writeByte(0xff26, 0x80);

        // Both pulses start with 75% duty. Their first step is high.
        for (const [duty, envelope, period, control, volume] of [
            [0xff11, 0xff12, 0xff13, 0xff14, 0x50],
            [0xff16, 0xff17, 0xff18, 0xff19, 0xa0],
        ]) {
            mmu.writeByte(duty, 0xc0);
            mmu.writeByte(envelope, volume);
            mmu.writeByte(period, 0xff); // Four dots per step.
            mmu.writeByte(control, 0xc7);
        }
        game.advanceComponents(12); // The first step starts after the startup delay.
        assert.equal(mmu.readByte(0xff76), 0xa5);

        mmu.writeByte(0xff11, 0x3f); // 12.5% duty and one length tick remaining.
        mmu.writeByte(0xff16, 0x3f);
        assert.equal(mmu.readByte(0xff11), 0x3f);
        assert.equal(mmu.readByte(0xff16), 0x3f);
        assert.equal(mmu.readByte(0xff76), 0xa5, 'both pulses hold the previous output');
        game.advanceComponents(4);
        assert.equal(mmu.readByte(0xff76), 0, 'the next step uses the new duty');

        game.advanceComponents(8192 - 16 - 4);
        assert.equal(mmu.readByte(0xff26) & 3, 3);
        game.advanceComponents(4);
        assert.equal(mmu.readByte(0xff26) & 3, 0, 'the duty writes also loaded both length counters');
    });

    test(`${mode} NR12 and NR22 clock live volumes before the first APU reset`, t => {
        const rom = new Uint8Array(32768);
        if (mode === 'CGB') rom[0x143] = 0xc0;
        const game = runTestCartridge(t, rom, { model: 'CGB' });
        const { mmu } = game;

        // Start both pulses at volume zero with the DAC enabled and a high duty step.
        for (const [duty, envelope, period, control] of [
            [0xff11, 0xff12, 0xff13, 0xff14],
            [0xff16, 0xff17, 0xff18, 0xff19],
        ]) {
            mmu.writeByte(duty, 0xc0);
            mmu.writeByte(envelope, 0x08);
            mmu.writeByte(period, 0xff);
            mmu.writeByte(control, 0x87);
        }
        game.advanceComponents(12);
        assert.equal(mmu.readByte(0xff76), 0);
        mmu.writeByte(0xff12, 0x08);
        mmu.writeByte(0xff17, 0x08);
        assert.equal(mmu.readByte(0xff76), 0x11);
    });

    test(`${mode} PCM12 follows pulse duty, envelope and channel length`, t => {
        const rom = new Uint8Array(32768);
        if (mode === 'CGB') rom[0x143] = 0xc0;
        const game = runTestCartridge(t, rom, { model: 'CGB' });
        const { mmu } = game;
        assert.equal(game.hardwareMode, mode);
        assert.equal(mmu.readByte(0xff76), 0, 'the boot chime has decayed');
        mmu.writeByte(0xff26, 0);
        mmu.writeByte(0xff04, 0);
        mmu.writeByte(0xff26, 0x80);

        // Both pulses have 50% duty and a 16-dot period per step.
        mmu.writeByte(0xff11, 0x80);
        mmu.writeByte(0xff12, 0x71); // Channel 1 starts at volume 7 and decays.
        mmu.writeByte(0xff13, 0xfc);
        mmu.writeByte(0xff14, 0x87);
        mmu.writeByte(0xff16, 0xbf); // Channel 2 has one length tick remaining.
        mmu.writeByte(0xff17, 0xc0);
        mmu.writeByte(0xff18, 0xfc);
        mmu.writeByte(0xff19, 0xc7);
        assert.equal(mmu.readByte(0xff76), 0, 'both pulse outputs start at zero');

        game.advanceComponents(84); // Four dots before the fifth step, including the startup delay.
        assert.equal(mmu.readByte(0xff76), 0, 'both outputs stay low until the fifth step');
        game.advanceComponents(4);
        assert.equal(mmu.readByte(0xff76), 0xc7, '50% duty rises on step five');

        const readPulsePeriod = () => Array.from({ length: 8 }, () => {
            game.advanceComponents(16);
            return mmu.readByte(0xff76);
        });
        const initial = readPulsePeriod();
        assert.deepEqual(initial, [0xc7, 0xc7, 0xc7, 0, 0, 0, 0, 0xc7]);
        mmu.writeByte(0xff76, 0xff);
        assert.equal(mmu.readByte(0xff76), initial.at(-1), 'PCM12 ignores writes');

        game.advanceComponents(65536); // One envelope tick and enough time for channel 2 to expire.
        const later = readPulsePeriod();
        assert.deepEqual(new Set(later), new Set([0, 6]));
        mmu.writeByte(0xff12, 0); // Disable the channel 1 DAC.
        assert.deepEqual(new Set(readPulsePeriod()), new Set([0]));
    });

    test(`${mode} PCM34 follows the wave latch and noise before the mixer`, t => {
        const rom = new Uint8Array(32768);
        if (mode === 'CGB') rom[0x143] = 0xc0;
        const game = runTestCartridge(t, rom, { model: 'CGB' });
        const { mmu } = game;
        assert.equal(mmu.readByte(0xff77), 0);
        mmu.writeByte(0xff26, 0);
        mmu.writeByte(0xff26, 0x80);
        startWave(mmu);
        mmu.writeByte(0xff21, 0x90); // Constant noise volume 9.
        mmu.writeByte(0xff22, 0x08); // Short LFSR, clocked every eight dots.
        mmu.writeByte(0xff23, 0x80);
        assert.equal(mmu.readByte(0xff77), 0, 'both outputs start at zero');

        game.advanceComponents(16);
        assert.equal(mmu.readByte(0xff77), 0x0f, 'first wave fetch plays the low nibble');
        game.advanceComponents(8);
        assert.equal(mmu.readByte(0xff77), 1, 'next wave fetch plays the following high nibble');
        mmu.writeByte(0xff3f, 0xbc);
        assert.equal(mmu.readByte(0xff77), 1, 'a RAM write leaves the current sample latched');
        game.advanceComponents(8);
        assert.equal(mmu.readByte(0xff77), 12, 'another fetch sees the new RAM byte');
        mmu.writeByte(0xff1c, 0x40);
        assert.equal(mmu.readByte(0xff77), 6, 'NR32 shifts the digital value right by one');
        mmu.writeByte(0xff1c, 0x60);
        assert.equal(mmu.readByte(0xff77), 3, 'NR32 shifts the digital value right by two');
        mmu.writeByte(0xff1c, 0);
        assert.equal(mmu.readByte(0xff77), 0, 'NR32 can mute the wave output');

        for (let step = 0; step < 16 && mmu.readByte(0xff77) === 0; step++) game.advanceComponents(8);
        assert.equal(mmu.readByte(0xff77), 0x90, 'the noise LFSR clocks volume into the high nibble');
        mmu.writeByte(0xff1c, 0x20);
        const mixed = mmu.readByte(0xff77);
        mmu.writeByte(0xff24, 0x77);
        mmu.writeByte(0xff25, 0xff);
        assert.equal(mmu.readByte(0xff77), mixed, 'master volume and routing do not affect PCM');
        mmu.writeByte(0xff77, 0xff);
        assert.equal(mmu.readByte(0xff77), mixed, 'PCM34 ignores writes');

        mmu.writeByte(0xff1a, 0);
        assert.equal(mmu.readByte(0xff77), mixed & 0xf0, 'wave DAC off clears only its nibble');
        mmu.writeByte(0xff26, 0);
        assert.equal(mmu.readByte(0xff76), 0);
        assert.equal(mmu.readByte(0xff77), 0);
    });
}

for (const model of models) {
    test(`${model} initializes the boot sound registers and preserves wave RAM across APU power-off`, t => {
        const rom = new Uint8Array(32768);
        if (model === 'CGB') rom[0x143] = 0xc0;
        const game = runTestCartridge(t, rom);
        const { mmu } = game;
        const registers = [0xff11, 0xff12, 0xff24, 0xff25, 0xff26];
        assert.deepEqual(registers.map(address => mmu.readByte(address)), [0xbf, 0xf3, 0x77, 0xf3, 0xf1]);
        mmu.writeByte(0xff14, 0x40); // Enable the boot pulse's length counter without retriggering.
        game.advanceComponents(63 * 16384); // 63 length clocks at 256 Hz.
        assert.equal(mmu.readByte(0xff26) & 1, 1);
        game.advanceComponents(16384);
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
        const game = runTestCartridge(t, rom);
        const { mmu } = game;
        mmu.writeByte(0xff26, 0);
        mmu.writeByte(0xff04, 0);
        mmu.writeByte(0xff26, 0x80);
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
        game.advanceComponents(8188); // One machine cycle before the first length clock.
        for (const [, , control] of channels) mmu.writeByte(control, 0x40);
        assert.equal(mmu.readByte(0xff26), 0xff);
        game.advanceComponents(4);
        assert.equal(mmu.readByte(0xff26), 0xf0);

        for (const [length, , control] of channels) {
            mmu.writeByte(control, 0);
            mmu.writeByte(length, 0xff);
            mmu.writeByte(control, 0xc0); // Enable takes 1 to 0, then trigger reloads.
            mmu.writeByte(control, 0xc0); // Retrigger with a running counter.
        }
        game.advanceComponents(62 * 16384);
        assert.equal(mmu.readByte(0xff26), 0xff);
        game.advanceComponents(16384);
        assert.equal(mmu.readByte(0xff26), 0xf4); // 63 ticks for pulse and noise.
        game.advanceComponents(191 * 16384);
        assert.equal(mmu.readByte(0xff26), 0xf4);
        game.advanceComponents(16384);
        assert.equal(mmu.readByte(0xff26), 0xf0); // 255 ticks for wave.
    });

    test(`${model} sweep uses the trigger frequency for both overflow checks`, t => {
        const rom = new Uint8Array(32768);
        if (model === 'CGB') rom[0x143] = 0xc0;
        const game = runTestCartridge(t, rom);
        const { mmu } = game;
        mmu.writeByte(0xff26, 0);
        mmu.writeByte(0xff04, 0); // Start from a known divider phase.
        mmu.writeByte(0xff26, 0x80);
        mmu.writeByte(0xff12, 0x08); // Channel 1 DAC on.
        mmu.writeByte(0xff10, 0x11); // Add half of the current frequency each sweep tick.
        mmu.writeByte(0xff13, 0x56);
        mmu.writeByte(0xff14, 0x85);
        assert.equal(mmu.readByte(0xff26) & 1, 0, '0x556 overflows on trigger');

        mmu.writeByte(0xff13, 0x55);
        mmu.writeByte(0xff14, 0x85);
        assert.equal(mmu.readByte(0xff26) & 1, 1, '0x555 + 0x2aa fits');
        mmu.writeByte(0xff13, 0);
        mmu.writeByte(0xff14, 0); // CPU writes change the pitch while the sweep keeps its shadow.
        game.advanceComponents(3 * 8192 - 4); // Just before sequencer step 2.
        assert.equal(mmu.readByte(0xff26) & 1, 1);
        game.advanceComponents(4);
        if (model === 'CGB') {
            assert.equal(mmu.readByte(0xff26) & 1, 1, 'channel still active at the sweep step');
            game.advanceComponents(4);
            assert.equal(mmu.readByte(0xff26) & 1, 1, 'second calculation is still pending');
            game.advanceComponents(4);
        }
        assert.equal(mmu.readByte(0xff26) & 1, 0, 'second calculation overflows');
    });

    test(`${model} clearing sweep negate disables channel 1 only after a subtraction`, t => {
        const rom = new Uint8Array(32768);
        if (model === 'CGB') rom[0x143] = 0xc0;
        const { mmu } = runTestCartridge(t, rom);
        mmu.writeByte(0xff12, 0x08);
        mmu.writeByte(0xff10, 0x19); // Subtract, shift 1.
        mmu.writeByte(0xff14, 0x84); // Trigger performs a subtraction, even before the first tick.
        assert.equal(mmu.readByte(0xff26) & 1, 1);
        mmu.writeByte(0xff10, 0x11);
        assert.equal(mmu.readByte(0xff26) & 1, 0);

        mmu.writeByte(0xff10, 0x18); // Subtract, shift 0.
        mmu.writeByte(0xff14, 0x84); // Retrigger clears the history; shift 0 skips the calculation.
        mmu.writeByte(0xff10, 0x10);
        assert.equal(mmu.readByte(0xff26) & 1, 1);
    });

    test(`${model} redirects active wave RAM accesses and holds the fetched sample`, t => {
        const rom = new Uint8Array(32768);
        if (model === 'CGB') rom[0x143] = 0xc0;
        const { mmu, apu } = runTestCartridge(t, rom);
        startWave(mmu);

        apu.step(13);
        assert.equal(apu.ch3.getSample(), -1, 'digital zero until the first fetch');
        apu.step(1);
        assert.equal(apu.ch3.getSample(), 1, 'first fetch plays the low nibble of byte 0');

        apu.step(8); // Byte 1 is fetched at dot 22. The DMG access window spans two dots.
        assert.equal(mmu.readByte(0xff3f), wave[1]);
        mmu.writeByte(0xff3f, 0xa5);
        assert.equal(apu.ch3.getSample(), 1 / 7.5 - 1, 'the high nibble stays latched after the write');
        apu.step(1);
        assert.equal(mmu.readByte(0xff30), 0xa5);
        apu.step(1);
        assert.equal(mmu.readByte(0xff3f), model === 'DMG' ? 0xff : 0xa5);
        mmu.writeByte(0xff3f, 0xbc);
        apu.step(6); // Dot 30 fetches the new low nibble of the same byte.
        assert.equal(apu.ch3.getSample(), (model === 'DMG' ? 5 : 12) / 7.5 - 1);
        mmu.writeByte(0xff1e, 0x87);
        assert.equal(apu.ch3.getSample(), (model === 'DMG' ? 10 : 11) / 7.5 - 1, 'retrigger plays the buffered high nibble');

        mmu.writeByte(0xff1a, 0);
        assert.equal(mmu.readByte(0xff31), model === 'DMG' ? 0xa5 : 0xbc);
        assert.equal(mmu.readByte(0xff3f), wave[15]);
    });

    test(`${model} retrigger at a pending wave fetch respects the model's RAM behavior`, t => {
        const rom = new Uint8Array(32768);
        if (model === 'CGB') rom[0x143] = 0xc0;
        const { mmu, apu } = runTestCartridge(t, rom);
        for (const [dots, dmgPrefix] of [
            [36, [wave[2]]],         // Two dots before fetching byte 2.
            [100, wave.slice(4, 8)], // Two dots before fetching byte 6.
            [98, []],                // Four dots before the same fetch.
        ]) {
            startWave(mmu);
            apu.step(dots);
            mmu.writeByte(0xff1e, 0x87);
            mmu.writeByte(0xff1a, 0);
            const expected = wave.slice();
            if (model === 'DMG') expected.splice(0, dmgPrefix.length, ...dmgPrefix);
            const actual = wave.map((_, i) => mmu.readByte(0xff30 + i));
            assert.deepEqual(actual, expected, `retrigger at dot ${dots}`);
        }
    });

    for (const name of [
        '01-registers', '02-len ctr', '03-trigger', '04-sweep', '05-sweep details',
        '06-overflow on trigger', '07-len sweep period sync', '08-len ctr during power',
        '09-wave read while on', '10-wave trigger while on', '11-regs after power',
        model === 'CGB' ? '12-wave' : '12-wave write while on',
    ]) {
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

const sameSuiteRoms = [
    ['channel_1/channel_1_duty', 16],
    ['channel_1/channel_1_duty_delay', 16],
    ['channel_1/channel_1_freq_change_timing-cgbDE', 2],
    ['channel_1/channel_1_nrx2_glitch', 2],
    ['channel_1/channel_1_sweep', 18],
    ['channel_1/channel_1_sweep_restart', 18],
    ['channel_1/channel_1_sweep_restart_2', 16],
    ['channel_2/channel_2_duty', 16],
    ['channel_2/channel_2_duty_delay', 16],
    ['channel_2/channel_2_nrx2_glitch', 2],
    ['channel_4/channel_4_delay', 4],
    ['channel_4/channel_4_freq_change', 8],
    ['channel_4/channel_4_frequency_alignment', 18],
    ['div_write_trigger', 16],
    ['div_write_trigger_10', 16],
];

for (const [name, resultRows] of sameSuiteRoms) {
    test(`SameSuite CGB ${basename(name)}`, { skip: !sameSuiteDirectory && 'Set JSBOY_SAMESUITE_ROMS to the directory containing apu/' }, t => {
        const path = join(sameSuiteDirectory, 'apu', `${name}.gb`);
        const rom = new Uint8Array(readFileSync(path));
        const game = runTestCartridge(t, rom);
        assert.equal(game.hardwareMode, 'CGB');
        const { cpu, mmu } = game;

        const maxFrames = 600;
        for (let frame = 0; frame < maxFrames; frame++) {
            game.frame();
            // SameSuite ends with LD B,B followed by HALT and a register signature.
            if (!cpu.halted || mmu.readByte(cpu.pc - 2) !== 0x40 || mmu.readByte(cpu.pc - 1) !== 0x76) continue;

            // These tests store rows of eight register reads starting at C000.
            const samples = Array.from({ length: resultRows }, (_, row) => {
                const address = 0xc000 + row * 8;
                const bytes = Array.from({ length: 8 }, (_, index) => mmu.readByte(address + index).toString(16).padStart(2, '0'));
                return `$${address.toString(16)}: ${bytes.join(' ')}`;
            });
            assert.deepEqual([cpu.b, cpu.c, cpu.d, cpu.e, cpu.h, cpu.l], [3, 5, 8, 13, 21, 34], samples.join('\n'));
            return;
        }
        assert.fail(`No completion signature after ${maxFrames} frames (PC ${cpu.pc.toString(16)}).`);
    });
}
