import assert from 'node:assert/strict';
import test from 'node:test';
import { runTestCartridge } from './rom-fixture.mjs';

function makeRom({ title = '', oldLicensee = 0, newLicensee = '', cgbFlag } = {}) {
    const rom = new Uint8Array(0x8000);
    rom.set(Buffer.from(title, 'ascii'), 0x134);
    if (cgbFlag !== undefined) rom[0x143] = cgbFlag;
    rom.set(Buffer.from(newLicensee, 'ascii'), 0x144);
    rom[0x14b] = oldLicensee;
    rom[0x14d] = rom.subarray(0x134, 0x14d).reduce((sum, byte) => (sum - byte - 1) & 0xff, 0);
    return rom;
}

function assertEntry(game, hardwareMode, { af, bc, de, hl }) {
    assert.equal(game.hardwareMode, hardwareMode);
    assert.deepEqual(
        [game.cpu.af, game.cpu.bc, game.cpu.de, game.cpu.hl],
        [af, bc, de, hl],
    );
    assert.equal(game.cpu.sp, 0xfffe);
    assert.equal(game.cpu.pc, 0x0100);
    assert.equal(game.cpu.ime, false);
}

test('CGB compatibility boot uses the licensed cartridge title sum', t => {
    const cases = [
        { header: { title: 'C', oldLicensee: 0x08, newLicensee: '01' }, b: 0, hl: 0x007c },
        { header: { title: 'C', oldLicensee: 0x33, newLicensee: '11' }, b: 0, hl: 0x007c },
        { header: { title: 'A', oldLicensee: 0x01 }, b: 0x41, hl: 0x007c },
        // The 16th title byte contributes when the header has no CGB flag.
        { header: { title: '\0'.repeat(15) + 'C', oldLicensee: 0x01 }, b: 0x43, hl: 0x991a },
        // The new Nintendo licensee selects the title sum, which wraps to one byte.
        { header: { title: 'XXXP', oldLicensee: 0x33, newLicensee: '01' }, b: 0x58, hl: 0x991a },
    ];
    const game = runTestCartridge(t, makeRom(), { model: 'CGB' });
    assertEntry(game, 'CGB-DMG', { af: 0x1180, bc: 0, de: 0x0008, hl: 0x007c });

    for (const { header, b, hl } of cases) {
        game.loadRom(makeRom(header));
        assertEntry(game, 'CGB-DMG', { af: 0x1180, bc: b << 8, de: 0x0008, hl });
    }
});

test('the explicit CGB model selects the cartridge startup mode on each load', t => {
    const monochromeRom = makeRom();
    const game = runTestCartridge(t, monochromeRom, { model: 'CGB' });
    game.loadRom(makeRom({ cgbFlag: 0xc0 }));
    assertEntry(game, 'CGB', { af: 0x1180, bc: 0, de: 0xff56, hl: 0x000d });
    game.mmu.writeByte(0xff4d, 1);
    assert.equal(game.mmu.readByte(0xff4d), 0x7f, 'native CGB can request double speed');
    game.loadRom(monochromeRom);
    assertEntry(game, 'CGB-DMG', { af: 0x1180, bc: 0, de: 0x0008, hl: 0x007c });
    game.mmu.writeByte(0xff4d, 1);
    assert.equal(game.mmu.readByte(0xff4d), 0xff, 'compatibility mode locks KEY1');
});

test('automatic startup keeps DMG and native CGB cartridge defaults', t => {
    const game = runTestCartridge(t, makeRom());
    assertEntry(game, 'DMG', { af: 0x01b0, bc: 0x0013, de: 0x00d8, hl: 0x014d });
    assert.equal(game.mmu.readByte(0xff00), 0xcf, 'DMG selects both groups at boot');
    game.loadRom(makeRom({ cgbFlag: 0x80 }));
    assertEntry(game, 'CGB', { af: 0x1180, bc: 0, de: 0xff56, hl: 0x000d });
});

test('cartridge loads reset the joypad selection for each startup mode', t => {
    const monochromeRom = makeRom();
    const cgbRom = makeRom({ cgbFlag: 0x80 });
    const game = runTestCartridge(t, monochromeRom, { model: 'CGB' });
    const { mmu } = game;
    assert.equal(mmu.readByte(0xff00), 0xff, 'compatibility boot selects neither group');
    mmu.writeByte(0xff00, 0x10);
    assert.equal(mmu.readByte(0xff00), 0xdf, 'games can select the action group');
    game.loadRom(monochromeRom);
    assert.equal(mmu.readByte(0xff00), 0xff, 'reloading restores the compatibility selection');

    game.loadRom(cgbRom);
    assert.equal(mmu.readByte(0xff00), 0xcf, 'native CGB selects both groups at boot');
    game.loadRom(monochromeRom);
    assert.equal(mmu.readByte(0xff00), 0xff, 'switching back restores the compatibility selection');
});

test('CGB compatibility preserves the VRAM bank lock and resets its scratch registers', t => {
    const rom = makeRom();
    const game = runTestCartridge(t, rom, { model: 'CGB' });
    const { mmu } = game;
    mmu.writeByte(0xff4f, 1);
    assert.equal(mmu.readByte(0xff4f), 0xfe, 'VBK is locked to bank 0');

    mmu.writeByte(0xff72, 0x5a);
    mmu.writeByte(0xff73, 0xa5);
    mmu.writeByte(0xff75, 0x53);
    assert.equal(mmu.readByte(0xff72), 0x5a);
    assert.equal(mmu.readByte(0xff73), 0xa5);
    assert.equal(mmu.readByte(0xff75), 0xdf, 'only bits 4 to 6 are writable');

    game.loadRom(rom);
    assert.equal(mmu.readByte(0xff72), 0);
    assert.equal(mmu.readByte(0xff73), 0);
    assert.equal(mmu.readByte(0xff75), 0x8f);
});
