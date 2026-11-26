import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

function send(target, type, fields = {}) {
    const event = Object.assign(new Event(type, { cancelable: true }), fields);
    target.dispatchEvent(event);
}

function createControls() {
    const buttons = ['A', 'B'].map(key =>
        Object.assign(new EventTarget(), { dataset: { key } }));
    const contacts = new Map();
    globalThis.window = new EventTarget();
    globalThis.document = Object.assign(new EventTarget(), {
        querySelectorAll: () => buttons,
        elementFromPoint: x => buttons[x],
    });
    Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};

    function touch(button, type, ...identifiers) {
        const changedTouches = identifiers.map(identifier => ({
            identifier, target: button, clientX: buttons.indexOf(button), clientY: 0,
        }));
        for (const point of changedTouches) {
            if (type === 'touchstart') contacts.set(point.identifier, point);
            else contacts.delete(point.identifier);
        }
        const touches = [...contacts.values()];
        send(button, type, {
            changedTouches, touches,
            targetTouches: touches.filter(contact => contact.target === button),
        });
    }
    return { a: buttons[0], b: buttons[1], touch };
}

function startGame() {
    const game = new GameBoy({ getContext: () => ({
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    }) });
    const rom = new Uint8Array(32768);
    rom.set([0x18, 0xfe], 0x100); // Idle in a ROM-only cartridge.
    game.loadRom(rom);
    game.run();
    game.mmu.writeByte(0xff00, 0x10); // Select the action buttons.
    return game;
}

function pressed(game) {
    return ~game.mmu.readByte(0xff00) & 0x0f; // A = bit 0, B = bit 1.
}

test('lifting the last finger on the button releases A', () => {
    const { a, touch } = createControls();
    const game = startGame();
    touch(a, 'touchstart', 1);
    assert.equal(pressed(game), 1);
    touch(a, 'touchend', 1);
    assert.equal(pressed(game), 0);
    game.stop();
});

test('A stays pressed until its last contact ends or is cancelled', () => {
    const { a, touch } = createControls();
    const game = startGame();
    touch(a, 'touchstart', 1, 2);
    touch(a, 'touchcancel', 1);
    assert.equal(pressed(game), 1);
    touch(a, 'touchstart', 3);
    touch(a, 'touchend', 2);
    assert.equal(pressed(game), 1);
    touch(a, 'touchcancel', 3);
    assert.equal(pressed(game), 0);
    game.stop();
});

test('contacts on two buttons are released independently', () => {
    const { a, b, touch } = createControls();
    const game = startGame();
    touch(a, 'touchstart', 1);
    touch(b, 'touchstart', 2);
    assert.equal(pressed(game), 3);
    touch(a, 'touchend', 1);
    assert.equal(pressed(game), 2);
    touch(b, 'touchcancel', 2);
    assert.equal(pressed(game), 0);
    game.stop();
});

test('touch and keyboard can hold the same Game Boy button independently', () => {
    const { a, touch } = createControls();
    const game = startGame();
    touch(a, 'touchstart', 1);
    send(window, 'keydown', { code: 'KeyZ' });
    send(window, 'keyup', { code: 'KeyZ' });
    assert.equal(pressed(game), 1, 'the finger still holds A');
    send(window, 'keydown', { code: 'KeyZ' });
    touch(a, 'touchend', 1);
    assert.equal(pressed(game), 1, 'the keyboard still holds A');
    send(window, 'keyup', { code: 'KeyZ' });
    assert.equal(pressed(game), 0);
    game.stop();
});

test('losing focus releases all inputs and allows the next press', () => {
    const { a, touch } = createControls();
    const game = startGame();
    touch(a, 'touchstart', 1);
    send(window, 'keydown', { code: 'KeyX' });
    assert.equal(pressed(game), 3);
    send(window, 'blur');
    assert.equal(pressed(game), 0);
    send(window, 'keydown', { code: 'KeyX' });
    assert.equal(pressed(game), 2);
    game.stop();
});

for (const [device, down, up] of [
    ['keyboard', () => send(window, 'keydown', { code: 'KeyZ' }), () => send(window, 'keyup', { code: 'KeyZ' })],
    ['mouse', ({ a }) => send(a, 'mousedown', { button: 0 }), ({ a }) => send(a, 'mouseup', { button: 0 })],
    ['touch', ({ a, touch }) => touch(a, 'touchstart', 1), ({ a, touch }) => touch(a, 'touchend', 1)],
]) {
    test(`after a ROM switch only the running instance receives ${device} input`, () => {
        const controls = createControls();
        const previous = startGame();
        previous.stop();
        const current = startGame();
        down(controls);
        assert.equal(pressed(current), 1);
        assert.equal(pressed(previous), 0, 'the old cartridge saw a button press');
        assert.equal(previous.mmu.readByte(0xff0f) & 0x10, 0, 'the old cartridge received a joypad interrupt');
        up(controls);
        assert.equal(pressed(current), 0);
        current.stop();
    });
}

test('a touch ending after a ROM switch cannot release a new contact', () => {
    const { a, touch } = createControls();
    const oldGame = startGame();
    touch(a, 'touchstart', 1);
    oldGame.stop();
    assert.equal(pressed(oldGame), 0);

    const newGame = startGame();
    touch(a, 'touchstart', 2);
    touch(a, 'touchend', 1);
    assert.equal(pressed(newGame), 1);
    touch(a, 'touchend', 2);
    assert.equal(pressed(newGame), 0);
    newGame.stop();
});

test('stop releases held keys and restarting binds one keyboard listener', () => {
    const { a } = createControls();
    const game = startGame();
    send(window, 'keydown', { code: 'KeyZ' });
    assert.equal(pressed(game), 1);
    game.stop();
    assert.equal(pressed(game), 0);
    assert.equal(getEventListeners(window, 'keydown').length, 0);
    assert.equal(getEventListeners(a, 'touchstart').length, 0);
    assert.equal(getEventListeners(a, 'mousedown').length, 0);
    game.run();
    game.run();
    assert.equal(getEventListeners(window, 'keydown').length, 1);
    send(window, 'keydown', { code: 'KeyX' });
    assert.equal(pressed(game), 2);
    send(window, 'keyup', { code: 'KeyX' });
    assert.equal(pressed(game), 0);
    game.stop();
});
