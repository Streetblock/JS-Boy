import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { assertBlarggRamPassed, runTestCartridge } from './rom-fixture.mjs';

const romDirectory = process.env.JSBOY_TEST_ROMS;
const roms = [
    'instr_timing/instr_timing.gb',
    'mem_timing/individual/01-read_timing.gb',
    'mem_timing/individual/02-write_timing.gb',
    'mem_timing/individual/03-modify_timing.gb',
];

for (const path of roms) {
    test(`Blargg ${path}`, { skip: !romDirectory && 'Set JSBOY_TEST_ROMS to the gb-test-roms checkout' }, t => {
        const rom = new Uint8Array(readFileSync(join(romDirectory, path)));
        const game = runTestCartridge(t, rom);
        let serial = '';
        t.mock.method(console, 'log', message => {
            if (message.startsWith('Serial: ')) serial += message.slice(8);
        });
        for (let frame = 0; frame < 600 && !/Passed|Failed/.test(serial); frame++) game.frame();
        assert.match(serial, /Passed/, `Unexpected result: ${serial || '(no serial output)'}`);
    });
}

test('Blargg interrupt entry at normal and double speed', { skip: !romDirectory && 'Set JSBOY_TEST_ROMS to the gb-test-roms checkout' }, t => {
    const rom = new Uint8Array(readFileSync(join(romDirectory, 'interrupt_time/interrupt_time.gb')));
    const game = runTestCartridge(t, rom);

    assertBlarggRamPassed(game);
});
