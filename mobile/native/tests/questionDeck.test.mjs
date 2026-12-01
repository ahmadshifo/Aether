import test from 'node:test';
import assert from 'node:assert/strict';
import { deckLayout } from '../src/screens/questionDeckLayout.ts';

const fits = layout => layout.cardWidth + layout.step * 4;

test('Samsung Galaxy A53 (384 dp wide) gets the stacked deck, not a scrolling list', () => {
  const layout = deckLayout(384 - 40, 5);
  assert.ok(fits(layout) <= 344, 'all five cards fit across the screen');
  assert.ok(layout.step >= 40, 'each card shows enough of its edge to tap');
  assert.ok(layout.step < layout.cardWidth, 'cards overlap like a fanned stack');
});

test('narrow phones and iPhones both keep the deck inside the screen', () => {
  for (const width of [320, 360, 393, 402, 430]) {
    const layout = deckLayout(width - 40, 5);
    assert.ok(fits(layout) <= width - 40, `fits at ${width}`);
    assert.ok(layout.step >= 36, `tappable at ${width}`);
  }
});

test('wide screens do not spread the cards apart', () => {
  const layout = deckLayout(700, 5);
  assert.ok(layout.cardWidth <= 160);
  assert.ok(layout.step <= layout.cardWidth - 24);
});

test('larger text makes taller cards instead of dropping the deck', () => {
  assert.ok(deckLayout(344, 5, 1.5).cardHeight > deckLayout(344, 5, 1).cardHeight);
  assert.ok(fits(deckLayout(344, 5, 1.5)) <= 344);
});
