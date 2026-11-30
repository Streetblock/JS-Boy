import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { romSha256 } from '../lib/rom-sha256.js';

test('ROM digests match SHA-256 for byte views on both sides of block and padding boundaries', () => {
    const bytes = Uint8Array.from({ length: 32_775 }, (_, i) => (i * 31) ^ (i >>> 5));
    for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 32_768]) {
        const rom = bytes.subarray(7, 7 + length);
        const expected = createHash('sha256').update(rom).digest('hex');
        assert.equal(romSha256(rom), expected, `digest of ${length} bytes`);
    }
});
