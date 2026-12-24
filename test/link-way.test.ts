import { describe, expect, it } from 'vitest';
import { linkWayFor } from '../src/link-way.js';

describe('linkWayFor', () => {
  it.each([
    ['+233244123456', true, 'text'],
    ['+233244123456', false, 'text'],
    ['0244123456', true, 'text'],
    ['+12025550147', true, 'page'],
    ['+447700900123', true, 'page'],
    ['+12025550147', false, 'none'],
    ['', true, 'page'],
    [undefined, false, 'none'],
  ])('%s with the demo page %s goes by %s', (phone, onDemoPage, expected) => {
    expect(linkWayFor(phone, onDemoPage)).toBe(expected);
  });
});
