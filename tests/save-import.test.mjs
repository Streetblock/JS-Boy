import assert from 'node:assert/strict';
import test from 'node:test';
import { configureEmulatorHooks } from '../lib/emulator.js';

test('rejecting an empty save import preserves persisted cartridge RAM', async t => {
    t.after(() => configureEmulatorHooks({ updateDebugInfo() {}, setSaveStatus() {} }));
    class Element extends EventTarget {
        classList = { add() {}, remove() {} };
        getContext() {
            return {
                createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
                fillRect() {},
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
    window.setTimeout = () => 0;
    const globals = {
        window,
        document,
        localStorage: {
            getItem: key => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, value),
        },
        requestAnimationFrame: () => 1,
        FileReader: class {
            readAsArrayBuffer(file) {
                this.onload({ target: { result: file.bytes.buffer } });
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

    await import('../app.js');
    document.dispatchEvent(new Event('DOMContentLoaded'));

    function upload(id, name, bytes) {
        const input = document.getElementById(id);
        input.files = [{ name, bytes }];
        input.dispatchEvent(new Event('change'));
    }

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
