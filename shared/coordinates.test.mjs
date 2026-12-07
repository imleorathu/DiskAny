import test from 'node:test';
import assert from 'node:assert/strict';
import { computeVideoContentRect, mapPointerToRemote } from '../desktop/ui/coordinates.mjs';

test('mapPointerToRemote handles horizontal letterboxing (16:9 video in wider box)', () => {
  const rect = { left: 100, top: 50, width: 1000, height: 400 };
  const content = computeVideoContentRect(rect, 1920, 1080);
  // 400 * (16/9) = 711.111... centered in 1000 -> left offset ~144.444
  assert.ok(Math.abs(content.height - 400) < 0.01);
  assert.ok(Math.abs(content.width - 711.111) < 0.1);
  assert.ok(Math.abs(content.left - 244.444) < 0.1);

  // Center of element maps to exact (0.5, 0.5)
  const center = mapPointerToRemote(600, 250, rect, 1920, 1080);
  assert.ok(Math.abs(center.x - 0.5) < 0.001);
  assert.ok(Math.abs(center.y - 0.5) < 0.001);

  // Left letterbox bar clamps cleanly to x = 0
  const leftBar = mapPointerToRemote(110, 250, rect, 1920, 1080);
  assert.equal(leftBar.x, 0);
});

test('mapPointerToRemote handles vertical letterboxing (16:9 video in taller box)', () => {
  const rect = { left: 0, top: 0, width: 800, height: 800 };
  const content = computeVideoContentRect(rect, 1600, 900);
  assert.equal(content.width, 800);
  assert.equal(content.height, 450);
  assert.equal(content.top, 175);

  const topEdge = mapPointerToRemote(400, 175, rect, 1600, 900);
  assert.equal(topEdge.x, 0.5);
  assert.equal(topEdge.y, 0);
});
