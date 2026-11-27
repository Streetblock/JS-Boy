import assert from 'node:assert/strict';
import test from 'node:test';
import { GameBoy, getCurrentRomChecksum } from '../lib/emulator.js';

const RAM = 0xa000;
const romA = new Uint8Array(32768);
romA.fill(1, 0x4000);
romA[0x147] = 0x03; // MBC1 with battery-backed RAM.
romA[0x149] = 0x02; // 8 KiB RAM.
const romB = romA.slice();
romB[514] = 126; // The old checksum gave this byte zero weight (514 % 257).
const legacyKey = 'jsboy_save_001ff942'; // Both ROMs used this key in the review.

test.beforeEach(() => {
    const storage = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
            getItem: key => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, value),
            removeItem: key => storage.delete(key),
        },
    });
});

function load(rom) {
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
            putImageData() {},
        }),
    });
    game.loadRom(rom);
    game.mmu.writeByte(0, 0x0a);
    return game;
}

function seedLegacySave() {
    // Prior versions stored a 32 KiB buffer for every MBC1 cartridge.
    const ram = Buffer.alloc(32 * 1024);
    ram[0] = 0x71;
    ram[1] = 0x72;
    localStorage.setItem(legacyKey, ram.toString('base64'));
}

test('ROMs differing only at byte 514 retain independent saves after reloading', () => {
    const first = load(romA);
    const firstId = getCurrentRomChecksum();
    first.mmu.writeByte(RAM, 0x11);
    first.stop();

    const second = load(romB);
    assert.notEqual(getCurrentRomChecksum(), firstId);
    assert.equal(second.mmu.readByte(RAM), 0);
    second.mmu.writeByte(RAM, 0x22);
    second.stop();

    assert.equal(load(romA.slice()).mmu.readByte(RAM), 0x11);
    assert.equal(getCurrentRomChecksum(), firstId);
    assert.equal(load(romB.slice()).mmu.readByte(RAM), 0x22);
});

test('a legacy save loads for the first matching ROM and stays isolated across later saves', () => {
    seedLegacySave();
    const first = load(romA);
    assert.equal(first.mmu.readByte(RAM), 0x71);
    assert.equal(first.mmu.readByte(RAM + 1), 0x72);
    first.stop(); // No writes: ownership must already survive a ROM switch.

    const second = load(romB);
    assert.equal(second.mmu.readByte(RAM), 0);
    second.mmu.writeByte(RAM, 0x22);
    second.stop();

    const reopened = load(romA);
    assert.equal(reopened.mmu.readByte(RAM), 0x71);
    reopened.mmu.writeByte(RAM + 1, 0x73);
    reopened.stop();
    const updated = load(romA);
    assert.equal(updated.mmu.readByte(RAM), 0x71);
    assert.equal(updated.mmu.readByte(RAM + 1), 0x73);
    assert.equal(load(romB).mmu.readByte(RAM), 0x22);
});

test('a current save takes precedence when the old storage key also exists', () => {
    const first = load(romA);
    first.mmu.writeByte(RAM, 0x44);
    first.stop();
    seedLegacySave();
    assert.equal(load(romA).mmu.readByte(RAM), 0x44);
});

test('an old save remains readable and isolated when the browser temporarily rejects writes', t => {
    seedLegacySave();
    const write = t.mock.method(localStorage, 'setItem', () => {
        throw new DOMException('Storage full', 'QuotaExceededError');
    });
    const first = load(romA);
    assert.equal(first.mmu.readByte(RAM), 0x71);
    assert.equal(load(romB).mmu.readByte(RAM), 0);
    write.mock.restore();

    first.mmu.writeByte(RAM, 0x33);
    first.stop();
    assert.equal(load(romB).mmu.readByte(RAM), 0);
    assert.equal(load(romA).mmu.readByte(RAM), 0x33);
    assert.equal(Buffer.from(localStorage.getItem(legacyKey), 'base64')[0], 0x71);
});

test('MBC3 recovers a clock-only legacy save with a signed checksum and keeps each ROM’s time', t => {
    t.mock.method(Date, 'now', () => Date.UTC(2020, 0, 1));
    const clockA = new Uint8Array(128 * 1024).fill(0xa0);
    clockA[0x147] = 0x0f; // MBC3 with timer and battery, no SRAM.
    clockA[0x148] = 0x02; // 128 KiB ROM.
    clockA[0x149] = 0;
    const clockB = clockA.slice();
    clockB[514] ^= 0xff;
    // Both ROMs produced the signed 32-bit checksum -1610686424.
    localStorage.setItem('jsboy_rtc_-60011fd8', JSON.stringify({
        rtcEpochMs: Date.now(), rtcOffsetSeconds: 0, rtcHalted: true, rtcHaltSeconds: 23, rtcDayCarry: 0,
    }));

    function openClock(rom) {
        const game = load(rom);
        game.mmu.writeByte(0x4000, 0x08); // Map the RTC seconds register at $A000.
        return game;
    }

    const first = openClock(clockA);
    assert.equal(first.mmu.readByte(RAM), 23);
    first.stop();
    const second = openClock(clockB);
    assert.equal(second.mmu.readByte(RAM), 0);
    second.mmu.writeByte(RAM, 12);
    second.stop();

    const reopened = openClock(clockA);
    assert.equal(reopened.mmu.readByte(RAM), 23);
    reopened.mmu.writeByte(RAM, 47);
    reopened.stop();
    assert.equal(openClock(clockA).mmu.readByte(RAM), 47);
    assert.equal(openClock(clockB).mmu.readByte(RAM), 12);
});
