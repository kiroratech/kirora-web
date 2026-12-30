import { expect, it } from 'vitest';
import { gradientColorAt } from '../src/in-app/dom.js';

const blackToWhite = [
  { color: '#000000', at: 0 },
  { color: '#FFFFFF', at: 100 },
];
/** The colour at `x`, `y` of a gradient drawn 200 by 100 on red. */
const colorAt = (angle: number, stops: typeof blackToWhite, x: number, y: number) =>
  gradientColorAt({ angle, stops }, '#FF0000', 200, 100, x, y);

it('finds the colour of a gradient at a point, as CSS draws it', () => {
  // 90 runs from left to right, and 0 from the bottom up.
  expect(colorAt(90, blackToWhite, 0, 50)).toBe('#000000');
  expect(colorAt(90, blackToWhite, 100, 0)).toBe('#808080');
  expect(colorAt(0, blackToWhite, 100, 0)).toBe('#ffffff');
  // At an angle, it still ends in the corners.
  expect(colorAt(45, blackToWhite, 200, 0)).toBe('#ffffff');
  expect(colorAt(45, blackToWhite, 0, 100)).toBe('#000000');
});

it('mixes only the two stops around the point', () => {
  const stops = [
    { color: '#0000FF', at: 20 },
    { color: '#00FF00', at: 60 },
    { color: '#FFFFFF', at: 80 },
  ];
  expect(colorAt(90, stops, 10, 50)).toBe('#0000ff');
  expect(colorAt(90, stops, 80, 50)).toBe('#008080');
  expect(colorAt(90, stops, 190, 50)).toBe('#ffffff');
});

it('shows the colour under a gradient that is see-through', () => {
  const stops = [
    { color: '#0000FF00', at: 0 },
    { color: '#0000FF', at: 100 },
  ];
  expect(colorAt(90, stops, 0, 50)).toBe('#ff0000');
  expect(colorAt(90, stops, 100, 50)).toBe('#800080');
});
