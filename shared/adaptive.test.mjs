import test from 'node:test';
import assert from 'node:assert/strict';
import { AdaptiveQualityController } from '../desktop/ui/adaptive.mjs';

test('AdaptiveQualityController scales down on congestion and recovers when healthy', () => {
  const ctrl = new AdaptiveQualityController('auto');
  const initial = ctrl.currentParams().maxBitrate;

  const congested = ctrl.evaluate({ rttMs: 320, packetsLost: 18 });
  assert.ok(congested.maxBitrate < initial);

  const recovered = ctrl.evaluate({ rttMs: 25, packetsLost: 18 });
  assert.ok(recovered.maxBitrate > congested.maxBitrate);
});

test('AdaptiveQualityController honors fixed presets', () => {
  const ctrl = new AdaptiveQualityController('performance');
  const p = ctrl.evaluate({ rttMs: 500, packetsLost: 50 });
  assert.equal(p.preset, 'performance');
  assert.equal(p.maxFramerate, 60);
});
