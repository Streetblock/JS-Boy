import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

const romDirectory = process.env.JSBOY_MOONEYE_ROMS;
const dmg = [
    'acceptance/oam_dma_start',
    'acceptance/oam_dma_restart',
    'acceptance/oam_dma_timing',
    'acceptance/oam_dma/basic',
    'acceptance/oam_dma/reg_read',
    'acceptance/interrupts/ie_push',
    'acceptance/ppu/intr_2_0_timing',
    'acceptance/ppu/intr_2_mode0_timing',
    'acceptance/ppu/intr_2_mode0_timing_sprites',
    'acceptance/ppu/intr_2_mode3_timing',
    'acceptance/ppu/intr_2_oam_ok_timing',
    'acceptance/ppu/stat_irq_blocking',
    'acceptance/ppu/stat_lyc_onoff',
    'acceptance/oam_dma/sources-GS',
    'acceptance/ppu/hblank_ly_scx_timing-GS',
    'acceptance/ppu/intr_1_2_timing-GS',
    'acceptance/ppu/lcdon_timing-GS',
    'acceptance/ppu/lcdon_write_timing-GS',
    'acceptance/ppu/vblank_stat_intr-GS',
];

function displayMessage(mmu) {
    // On failure Mooneye prints the assertion into bank zero of the BG tile map.
    const rows = [];
    for (let y = 0; y < 18; y++) {
        let row = '';
        for (let x = 0; x < 20; x++) {
            const address = 0x9800 + 32 * y + x;
            const tile = mmu.memory[address];
            row += tile >= 32 && tile < 127 ? String.fromCharCode(tile) : ' ';
        }
        if (row.trim()) rows.push(row.trim());
    }
    return rows.join(' / ');
}

for (const [model, paths] of Object.entries({ DMG: dmg })) {
    for (const path of paths) {
        test(`Mooneye ${model} ${path}`, { skip: !romDirectory && 'Set JSBOY_MOONEYE_ROMS to the extracted suite' }, t => {
            const rom = new Uint8Array(readFileSync(join(romDirectory, path + '.gb')));
            const game = new GameBoy({
                getContext: () => ({
                    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
                    putImageData() {},
                }),
            });
            t.mock.method(console, 'log', () => {});
            game.loadRom(rom);
            game.isRunning = true;
            t.after(() => game.stop());
            const { cpu, mmu } = game;
            for (let frame = 0; frame < 600; frame++) {
                game.frame();
                // Both outcomes terminate with LD B,B followed by a JR to itself.
                if (mmu.readByte(cpu.pc) !== 0x18 || mmu.readByte(cpu.pc + 1) !== 0xfe ||
                    mmu.readByte(cpu.pc - 1) !== 0x40) continue;
                assert.deepEqual([cpu.b, cpu.c, cpu.d, cpu.e, cpu.h, cpu.l], [3, 5, 8, 13, 21, 34], displayMessage(mmu));
                return;
            }
            assert.fail(`No completion signature after 600 frames (PC ${cpu.pc.toString(16)}). ${displayMessage(mmu)}`);
        });
    }
}
