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
    game.mmu.writeByte(0xff26, 0x80);
    game.mmu.writeByte(0xff24, 0x77);
    game.mmu.writeByte(0xff25, 0x11); // Channel 1 at full volume on both sides.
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

function startSlowPulse(mmu) {
    mmu.writeByte(0xff26, 0x80);
    mmu.writeByte(0xff11, 0x80);
    mmu.writeByte(0xff12, 0xf0);
    mmu.writeByte(0xff14, 0x80); // Slow pulse on channel 1, steady across these samples.
    mmu.writeByte(0xff24, 0x77);
    mmu.writeByte(0xff25, 0x11);
}

test('NR50 scales each output and NR51 routes channels into the mono mix', t => {
    const { game } = soundFixture(t);
    const { mmu, apu } = game;
    apu.toggleMute();
    t.after(() => game.dispose());
    mmu.writeByte(0xff26, 0);
    startSlowPulse(mmu);

    function sample(routing, volume = 0x77) {
        mmu.writeByte(0xff24, volume);
        mmu.writeByte(0xff25, routing);
        apu.step(88); // One sample at the fixture's 48 kHz output rate.
        const output = new Float32Array(1);
        apu.scriptNode.onaudioprocess({ outputBuffer: { getChannelData: () => output } });
        return output[0];
    }
    const full = sample(0x11);
    assert.notEqual(full, 0);
    assert.equal(sample(0x01), full / 2);
    assert.equal(sample(0x10), full / 2);
    assert.equal(sample(0x10, 0x07), full / 16); // Left volume 0 means one-eighth gain.
    assert.equal(sample(0x01, 0x70), full / 16);
    assert.equal(sample(0x22), 0); // Only channel 2 is routed, and it is silent.
    assert.equal(sample(0), 0);
});

test('audio queued across NR52 power cycles keeps the silent interval in place', t => {
    const { game } = soundFixture(t);
    const { mmu, apu } = game;
    apu.toggleMute();
    t.after(() => game.dispose());

    mmu.writeByte(0xff26, 0);
    startSlowPulse(mmu);
    apu.step(128);
    mmu.writeByte(0xff26, 0);
    apu.step(144);
    startSlowPulse(mmu);
    apu.step(256);

    // At 48 kHz the three intervals produce 1, 2 and 3 samples in the same output block.
    const output = new Float32Array(6);
    apu.scriptNode.onaudioprocess({ outputBuffer: { getChannelData: () => output } });
    assert.deepEqual(Array.from(output, sample => sample !== 0), [true, false, false, true, true, true]);
});
