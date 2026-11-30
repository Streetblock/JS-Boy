import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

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
        const game = new GameBoy({
            getContext: () => ({
                createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
                putImageData() {},
            }),
        });
        game.loadRom(rom);
        let serial = '';
        const serialTransfer = game.mmu.serialTransfer.bind(game.mmu);
        t.mock.method(game.mmu, 'serialTransfer', value => {
            if ((value & 0x81) === 0x81) serial += String.fromCharCode(game.mmu.memory[0xFF01]);
            // The guest still receives the serial interrupt and sees the normal register state.
            serialTransfer(value);
        });
        t.mock.method(console, 'log', () => {});
        game.isRunning = true;
        for (let frame = 0; frame < 600 && !/Passed|Failed/.test(serial); frame++) game.frame();
        game.stop();
        assert.match(serial, /Passed/, `Unexpected result: ${serial || '(no serial output)'}`);
    });
}

test('Blargg interrupt entry at normal and double speed', { skip: !romDirectory && 'Set JSBOY_TEST_ROMS to the gb-test-roms checkout' }, () => {
    const rom = new Uint8Array(readFileSync(join(romDirectory, 'interrupt_time/interrupt_time.gb')));
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
            putImageData() {},
        }),
    });
    game.loadRom(rom);
    game.isRunning = true;

    const ram = game.mmu.mbc.ram;
    for (let frame = 0; frame < 600; frame++) {
        game.frame();
        // Blargg reports this ROM's result via cartridge RAM.
        if (ram[1] === 0xde && ram[2] === 0xb0 && ram[3] === 0x61 && ram[0] < 0x80) {
            assert.equal(ram[0], 0, Buffer.from(ram.subarray(4, ram.indexOf(0, 4))).toString());
            game.stop();
            return;
        }
    }
    assert.fail('No final result in cartridge RAM');
});
