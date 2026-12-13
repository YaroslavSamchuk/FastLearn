import test from 'node:test';
import assert from 'node:assert/strict';
import { computePopoverPosition } from './popoverPosition.ts';

function overlapsVertically(
  top: number,
  height: number,
  anchorTop: number,
  anchorBottom: number
): boolean {
  const bottom = top + height;
  return bottom > anchorTop && top < anchorBottom;
}

test('computePopoverPosition keeps top placement strictly above selected text with gap', () => {
  const pos = computePopoverPosition({
    anchorCenterX: 200,
    anchorTop: 320,
    anchorBottom: 344,
    preferredPlacement: 'top',
    popoverWidth: 340,
    popoverHeight: 144,
    viewportLeft: 0,
    viewportTop: 0,
    viewportWidth: 390,
    viewportHeight: 844,
    headerBottom: 56,
    gap: 10
  });

  assert.equal(pos.placement, 'top');
  assert.equal(pos.top + 144 <= 310, true);
  assert.equal(overlapsVertically(pos.top, 144, 320, 344), false);
});

test('computePopoverPosition clamps maxHeight instead of sliding bottom popover onto selected text', () => {
  // Short viewport where natural height (170) exceeds both above (138) and below (150),
  // previously `min(desiredTop, bottomSafeMax - rect.height)` slid the popover upward over the text!
  const pos = computePopoverPosition({
    anchorCenterX: 200,
    anchorTop: 210,
    anchorBottom: 238,
    preferredPlacement: 'bottom',
    popoverWidth: 340,
    popoverHeight: 170,
    viewportLeft: 0,
    viewportTop: 0,
    viewportWidth: 390,
    viewportHeight: 410,
    headerBottom: 56,
    gap: 10
  });

  assert.equal(pos.placement, 'bottom');
  assert.equal(pos.top >= 248, true);
  assert.equal(pos.maxHeight <= 410 - 10 - 248, true);
  assert.equal(overlapsVertically(pos.top, pos.maxHeight, 210, 238), false);
});

test('computePopoverPosition clamps top popover above wrapped multi-line 30-char highlight without overlap', () => {
  // Wrapped 2-line selection (30 chars spanning lines at Y 210..268) in constrained viewport
  const pos = computePopoverPosition({
    anchorCenterX: 190,
    anchorTop: 210,
    anchorBottom: 268,
    preferredPlacement: 'top',
    popoverWidth: 340,
    popoverHeight: 160,
    viewportLeft: 0,
    viewportTop: 0,
    viewportWidth: 390,
    viewportHeight: 390,
    headerBottom: 56,
    gap: 10
  });

  assert.equal(pos.placement, 'top');
  assert.equal(pos.top >= 62, true);
  assert.equal(pos.top + pos.maxHeight <= 200, true);
  assert.equal(overlapsVertically(pos.top, pos.maxHeight, 210, 268), false);
});

test('computePopoverPosition flips below when highlight sits near top header', () => {
  const pos = computePopoverPosition({
    anchorCenterX: 220,
    anchorTop: 90,
    anchorBottom: 116,
    preferredPlacement: 'top',
    popoverWidth: 340,
    popoverHeight: 144,
    viewportLeft: 0,
    viewportTop: 0,
    viewportWidth: 800,
    viewportHeight: 700,
    headerBottom: 56,
    gap: 10
  });

  assert.equal(pos.placement, 'bottom');
  assert.equal(pos.top, 126);
  assert.equal(overlapsVertically(pos.top, 144, 90, 116), false);
});
