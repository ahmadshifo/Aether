// Sizes for the stacked quick-question deck on Home, from the width it gets.
// Every phone gets the same fanned stack (Samsung Galaxy A53 is 384 dp wide, an iPhone 16 is 393 dp):
// the cards always fit across the screen and overlap, and each one shows enough of its edge to tap.
export function deckLayout(available: number, count: number, fontScale = 1) {
  const text = Math.min(Math.max(fontScale, 1), 1.6);
  const cardWidth = Math.round(Math.min(156, Math.max(112, available * 0.38)));
  const room = Math.max(0, available - cardWidth);
  // Spread the cards over the free room, but keep them overlapping on wide screens.
  const step = Math.floor(Math.min(cardWidth - 28, room / Math.max(1, count - 1)));
  // Larger text needs taller cards, not a different layout.
  return { cardWidth, step, cardHeight: Math.round(176 * text) };
}
