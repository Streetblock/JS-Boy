import assert from 'node:assert/strict';
import test from 'node:test';
import { GameBoy } from '../lib/emulator.js';

function soundFixture(t) {
    const contexts = [];
    class AudioContext {
        state = 'running';
        sampleRate = 48000;
        currentTime = 0;
        destination = {};
        constructor() { contexts.push(this); }
        createGain() {
            return { gain: { setValueAtTime() {} }, connect() {}, disconnect: t.mock.fn() };
        }
        createScriptProcessor(bufferSize) {
            return { bufferSize, connect() {}, disconnect: t.mock.fn() };
        }
        async close() {
            assert.equal(this.state, 'running');
            this.state = 'closed';
        }
    }
    const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { AudioContext } });
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'window', original);
        else delete globalThis.window;
    });
    const game = new GameBoy({
        getContext: () => ({
            createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData() {},
        }),
    });
    game.loadRom(new Uint8Array(32768));
    return { game, contexts };
}

test('pausing preserves audio and disposing disconnects each node and closes the context once', async t => {
    const { game, contexts } = soundFixture(t);
    assert.equal(game.apu.toggleMute(), true);
    const { scriptNode, gainNode, audioCtx } = game.apu;
    game.stop();
    assert.equal(audioCtx.state, 'running');
    await game.dispose();
    await game.dispose();
    assert.equal(audioCtx.state, 'closed');
    assert.equal(scriptNode.onaudioprocess, null);
    assert.equal(scriptNode.disconnect.mock.callCount(), 1);
    assert.equal(gainNode.disconnect.mock.callCount(), 1);
    assert.equal(contexts.length, 1);
});

test('a failed save leaves the current audio session available for a retry', async t => {
    const { game } = soundFixture(t);
    game.apu.toggleMute();
    game.isRunning = true;
    const context = game.apu.audioCtx;
    const flush = t.mock.method(game, 'flushSave', () => { throw new Error('storage full'); });
    assert.throws(() => game.dispose(), /storage full/);
    assert.equal(game.isRunning, true);
    assert.equal(context.state, 'running');
    assert.equal(typeof game.apu.scriptNode.onaudioprocess, 'function');
    flush.mock.restore();
    await game.dispose();
    assert.equal(context.state, 'closed');
});

test('loading another cartridge resets its APU and opens the next context on demand', async t => {
    const { game, contexts } = soundFixture(t);
    game.apu.toggleMute();
    const old = game.apu;
    game.loadRom(new Uint8Array(32768));
    assert.equal(contexts[0].state, 'closed');
    assert.equal(old.scriptNode, null);
    assert.equal(game.apu, game.mmu.apu);
    assert.equal(game.apu.isMuted, true);
    assert.equal(game.apu.samplesQueued, 0);
    assert.equal(game.apu.audioCtx, null);
    await game.dispose();
    assert.equal(contexts.length, 1);
});

test('audio blocks keep their order across wraparound, bound backlog and zero-fill underruns', async t => {
    const { game } = soundFixture(t);
    const { apu } = game;
    apu.bufferSize = 4;
    apu.toggleMute();
    let next = 0;
    t.mock.method(apu.ch1, 'getSample', () => 4 * ++next);
    const pull = length => {
        const output = new Float32Array(length).fill(-1);
        apu.generateAudio({ outputBuffer: { getChannelData: () => output } });
        return [...output];
    };
    for (let i = 0; i < 6; i++) apu.generateSample();
    assert.deepEqual(pull(4), [1, 2, 3, 4]);
    for (let i = 0; i < 8; i++) apu.generateSample();
    assert.deepEqual(pull(6), [7, 8, 9, 10, 11, 12]);
    assert.deepEqual(pull(4), [13, 14, 0, 0]);
    await game.dispose();
    assert.deepEqual(pull(3), [0, 0, 0]);
});
