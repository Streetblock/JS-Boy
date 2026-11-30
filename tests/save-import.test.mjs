import assert from 'node:assert/strict';
import test from 'node:test';
import { configureEmulatorHooks, getCurrentRomChecksum } from '../lib/emulator.js';
import { romSha256 } from '../lib/rom-sha256.js';

async function browserFixture(t) {
    t.after(() => configureEmulatorHooks({ updateDebugInfo() {}, setSaveStatus() {} }));
    let renders = 0;
    class Element extends EventTarget {
        classList = { add() {}, remove() {} };
        getContext() {
            return {
                createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
                fillRect() {},
                putImageData() { renders++; },
            };
        }
    }

    const elements = new Map();
    const document = new EventTarget();
    document.documentElement = {};
    document.querySelectorAll = () => [];
    document.getElementById = id => {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
    };

    const storage = new Map();
    const window = new EventTarget();
    window.location = new URL('http://localhost/');
    window.setTimeout = () => 0;
    const frames = new Map();
    let nextFrame = 0;
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    let reader;
    const globals = {
        window,
        document,
        alert() {},
        localStorage: {
            getItem: key => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, value),
        },
        requestAnimationFrame(callback) {
            frames.set(++nextFrame, callback);
            return nextFrame;
        },
        cancelAnimationFrame: id => frames.delete(id),
        FileReader: class {
            readAsArrayBuffer(file) {
                this.file = file;
                reader = this;
            }
            finish() {
                this.result = this.file.bytes.buffer;
                this.onload({ target: this });
            }
        },
    };
    for (const [key, value] of Object.entries(globals)) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
        t.after(() => {
            if (previous) Object.defineProperty(globalThis, key, previous);
            else delete globalThis[key];
        });
    }

    await import(`../app.js?test=${encodeURIComponent(t.name)}`);
    document.dispatchEvent(new Event('DOMContentLoaded'));

    function select(id, name, bytes) {
        const input = document.getElementById(id);
        input.files = [{ name, bytes, size: bytes.length }];
        reader = null;
        input.dispatchEvent(new Event('change'));
        assert.ok(reader, 'file reader started');
        return reader;
    }
    function upload(id, name, bytes) {
        select(id, name, bytes).finish();
    }
    function paint() {
        assert.equal(frames.size, 1, 'exactly one game has a frame scheduled');
        const [[id, callback]] = frames;
        frames.delete(id);
        const previousRenders = renders;
        clock += 20;
        callback(clock);
        assert.ok(renders > previousRenders, 'the running game presented a new frame');
        return callback;
    }
    return { document, window, storage, select, upload, paint };
}

test('rejecting an empty save import preserves persisted cartridge RAM', async t => {
    const { document, window, storage, upload } = await browserFixture(t);
    const rom = new Uint8Array(32768);
    rom[0x143] = 0x80;
    rom[0x147] = 3; // MBC1 with battery-backed RAM
    rom[0x149] = 3;
    upload('rom-input', 'test.gb', rom);
    upload('import-save-input', 'good.sav', Uint8Array.of(0x37));
    window.dispatchEvent(new Event('pagehide'));
    const [key] = [...storage.keys()].filter(key => key.startsWith('jsboy_save_'));
    const original = storage.get(key);
    assert.equal(atob(original).charCodeAt(0), 0x37);

    upload('import-save-input', 'empty.sav', new Uint8Array());
    assert.equal(document.getElementById('save-status').textContent, 'Die Save-Datei ist leer.');
    window.dispatchEvent(new Event('pagehide'));
    assert.equal(storage.get(key), original);
});

function saveReaderRom() {
    const rom = new Uint8Array(32768);
    rom[0x143] = 0x80;
    rom[0x147] = 3;
    rom[0x149] = 3;
    rom.set([0xc3, 0x50, 0x01], 0x100); // JP $0150
    rom.set([
        0x3e, 0x0a, 0xea, 0x00, 0x00,   // Enable cartridge RAM.
        0xfa, 0x00, 0xa0, 0x18, 0xfe,   // Read the save byte into A and loop.
    ], 0x150);
    return rom;
}

test('a rejected ROM switch preserves the game, its frames and its save identity', async t => {
    const { document, window, storage, upload, paint } = await browserFixture(t);
    const rom = saveReaderRom();
    upload('rom-input', 'current.gb', rom);
    const activeFrame = paint();
    const checksum = romSha256(rom);
    const saveKey = `jsboy_save_${checksum}`;
    upload('import-save-input', 'current.sav', Uint8Array.of(0x37));
    window.dispatchEvent(new Event('pagehide'));
    const saved = storage.get(saveKey);
    assert.equal(atob(saved).charCodeAt(0), 0x37);

    const unsupported = rom.slice();
    unsupported[0x147] = 5; // MBC2
    const candidate = rom.slice();
    candidate[0x134] = 0x42;
    const candidateSaveKey = `jsboy_save_${romSha256(candidate)}`;
    const oversized = btoa('\0'.repeat(0x8001)); // Too large for this mapper.
    storage.set(candidateSaveKey, oversized);
    for (const [name, bytes] of [
        ['unsupported.gb', unsupported],
        ['short.gb', rom.slice(0, 0x148)],
        ['broken-save.gb', candidate],
    ]) {
        upload('rom-input', name, bytes);
        assert.ok(document.getElementById('save-status').textContent.includes(name));
        assert.equal(document.getElementById('rom-title').textContent, 'Geladen: current.gb');
        assert.equal(getCurrentRomChecksum(), checksum);
        assert.equal(paint(), activeFrame, 'the original game kept its animation loop');
        assert.equal(storage.get(saveKey), saved);
    }
    assert.equal(storage.get(candidateSaveKey), oversized);

    // A successful reload of the same ROM must see the most recent unflushed save.
    upload('import-save-input', 'updated.sav', Uint8Array.of(0xa5));
    upload('rom-input', 'reloaded.gb', rom);
    assert.notEqual(paint(), activeFrame);
    assert.equal(document.getElementById('reg-af').textContent.slice(0, 2), 'A5');
    assert.equal(atob(storage.get(saveKey)).charCodeAt(0), 0xa5);
    assert.equal(document.getElementById('rom-title').textContent, 'Geladen: reloaded.gb');
});

test('a late file read cannot switch away from the most recent ROM selection', async t => {
    const { document, select, upload, paint } = await browserFixture(t);
    const rom = saveReaderRom();
    const older = select('rom-input', 'older.gb', rom);
    const candidate = rom.slice(0, 512); // An unpadded homebrew with a complete header and program.
    candidate.set([0x3e, 0x42, 0x18, 0xfe], 0x150); // LD A,$42; JR -2
    upload('rom-input', 'next.gb', candidate);
    const nextFrame = paint();
    assert.equal(document.getElementById('reg-af').textContent.slice(0, 2), '42');
    older.finish();
    assert.equal(document.getElementById('rom-title').textContent, 'Geladen: next.gb');
    assert.equal(getCurrentRomChecksum(), romSha256(candidate));
    assert.equal(paint(), nextFrame);
});
