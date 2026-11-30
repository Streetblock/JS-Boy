import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runTestCartridge } from './rom-fixture.mjs';

const romDirectory = process.env.JSBOY_MOONEYE_ROMS;
const common = [
    'acceptance/oam_dma_start',
    'acceptance/oam_dma_restart',
    'acceptance/oam_dma_timing',
    // These instructions fetch operands or stack data as VRAM-to-OAM DMA ends.
    'acceptance/add_sp_e_timing',
    'acceptance/call_cc_timing',
    'acceptance/call_timing',
    'acceptance/jp_cc_timing',
    'acceptance/jp_timing',
    'acceptance/ld_hl_sp_e_timing',
    'acceptance/ret_cc_timing',
    'acceptance/ret_timing',
    'acceptance/reti_timing',
    'acceptance/oam_dma/basic',
    'acceptance/oam_dma/reg_read',
    'acceptance/interrupts/ie_push',
    'acceptance/timer/rapid_toggle',
    'acceptance/ppu/intr_2_0_timing',
    'acceptance/ppu/intr_2_mode0_timing',
    'acceptance/ppu/intr_2_mode0_timing_sprites',
    'acceptance/ppu/intr_2_mode3_timing',
    'acceptance/ppu/intr_2_oam_ok_timing',
    'acceptance/ppu/stat_irq_blocking',
    'acceptance/ppu/stat_lyc_onoff',
];
const dmg = [
    ...common,
    'acceptance/oam_dma/sources-GS',
    'acceptance/boot_div-dmgABCmgb',
    'acceptance/boot_hwio-dmgABCmgb',
    'acceptance/bits/unused_hwio-GS',
    'acceptance/serial/boot_sclk_align-dmgABCmgb',
    'acceptance/ppu/hblank_ly_scx_timing-GS',
    'acceptance/ppu/intr_1_2_timing-GS',
    'acceptance/ppu/lcdon_timing-GS',
    'acceptance/ppu/lcdon_write_timing-GS',
    'acceptance/ppu/vblank_stat_intr-GS',
];
const cgb = [...common, 'misc/ppu/vblank_stat_intr-C'];
const cgbDmg = [
    'misc/boot_regs-cgb',
    'misc/boot_hwio-C',
    'misc/boot_div-cgbABCDE',
    'misc/bits/unused_hwio-C',
];

function displayMessage(mmu) {
    // On failure Mooneye prints the assertion into bank zero of the BG tile map.
    const rows = [];
    for (let y = 0; y < 18; y++) {
        let row = '';
        for (let x = 0; x < 20; x++) {
            const address = 0x9800 + 32 * y + x;
            const tile = mmu.readVramBankByte(address, 0);
            row += tile >= 32 && tile < 127 ? String.fromCharCode(tile) : ' ';
        }
        if (row.trim()) rows.push(row.trim());
    }
    return rows.join(' / ');
}

for (const [mode, paths] of Object.entries({ DMG: dmg, CGB: cgb, 'CGB-DMG': cgbDmg })) {
    for (const path of paths) {
        test(`Mooneye ${mode} ${path}`, { skip: !romDirectory && 'Set JSBOY_MOONEYE_ROMS to the extracted suite' }, t => {
            const rom = new Uint8Array(readFileSync(join(romDirectory, path + '.gb')));
            if (mode === 'CGB') {
                // Select native color mode for these tests with monochrome headers.
                rom[0x143] = 0x80;
                rom[0x14d] = rom.subarray(0x134, 0x14d).reduce((sum, byte) => (sum - byte - 1) & 0xff, 0);
            }
            // Keep the original monochrome headers for the CGB compatibility tests.
            const options = mode === 'CGB-DMG' ? { model: 'CGB' } : undefined;
            const game = runTestCartridge(t, rom, options);
            assert.equal(game.hardwareMode, mode);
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
