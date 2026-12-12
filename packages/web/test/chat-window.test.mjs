import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatRowRegistry, firstVisibleRowIndex, placeholderHeight, shouldMountRow, visitVisibleRows } from '../src/components/chat/rowWindow.ts';

test('offscreen rows retain their measured height and interacted rows remain mounted', () => {
  const visible = new Set(['run:1']);
  const pinned = new Set(['run:3']);
  const heights = new Map([['run:2', 218]]);
  assert.equal(shouldMountRow(true, 'run:1', visible, pinned), true);
  assert.equal(shouldMountRow(true, 'run:2', visible, pinned), false);
  assert.equal(shouldMountRow(true, 'run:3', visible, pinned), true);
  assert.equal(shouldMountRow(false, 'run:2', visible, pinned), true);
  assert.equal(placeholderHeight(heights, 'run:2'), 218);
  assert.equal(placeholderHeight(heights, 'run:4'), 140);
});


test('ordered visible-row lookup handles dynamic heights and uses logarithmic probes', () => {
  const bottoms = [50, 180, 181, 600];
  const find = top => firstVisibleRowIndex(bottoms.length, top, index => bottoms[index]);
  assert.equal(find(-1), 0);
  assert.equal(find(49), 0);
  assert.equal(find(50), 1);
  assert.equal(find(180), 2);
  assert.equal(find(600), 4);
  assert.equal(firstVisibleRowIndex(0, 0, () => { throw new Error('must not read'); }), 0);
  let reads = 0;
  assert.equal(firstVisibleRowIndex(10000, 87654, index => { reads++; return (index + 1) * 10; }), 8765);
  assert.ok(reads <= 14, `expected logarithmic reads, got ${reads}`);
});

test('viewport visits only intersecting rows, even in a long history', () => {
  let reads = 0;
  const visited = [];
  visitVisibleRows(10000, 87654, 87750, index => {
    reads++;
    return { top: index * 10, bottom: (index + 1) * 10 };
  }, index => visited.push(index));
  assert.deepEqual(visited, [8765, 8766, 8767, 8768, 8769, 8770, 8771, 8772, 8773, 8774, 8775]);
  assert.ok(reads <= 27, `expected binary seek plus visible rows, got ${reads}`);
});

test('row observers stay shared while rows are registered incrementally', () => {
  const priorIntersection = globalThis.IntersectionObserver;
  const priorResize = globalThis.ResizeObserver;
  const intersections = [], resizers = [];
  class Intersection {
    constructor(callback, options) { this.callback = callback; this.options = options; this.observed = new Set(); this.disconnected = false; intersections.push(this); }
    observe(node) { this.observed.add(node); }
    unobserve(node) { this.observed.delete(node); }
    disconnect() { this.disconnected = true; this.observed.clear(); }
  }
  class Resize {
    constructor(callback) { this.callback = callback; this.observed = new Set(); this.disconnected = false; resizers.push(this); }
    observe(node) { this.observed.add(node); }
    unobserve(node) { this.observed.delete(node); }
    disconnect() { this.disconnected = true; this.observed.clear(); }
  }
  globalThis.IntersectionObserver = Intersection;
  globalThis.ResizeObserver = Resize;
  try {
    const root = {}, a = {}, b = {}, c = {}, seen = [], heights = [], pinned = new Set(['b']);
    let layouts = 0;
    const registry = createChatRowRegistry(() => root, (key, height) => heights.push([key, height]), () => layouts++, key => pinned.has(key));
    const stopA = registry.observe(a, 'a', value => seen.push(['a', value]));
    const stopB = registry.observe(b, 'b', value => seen.push(['b', value]));
    assert.equal(intersections.length, 1);
    assert.equal(resizers.length, 1);
    assert.equal(intersections[0].options.root, root);
    intersections[0].callback([{ target: a, isIntersecting: true }, { target: b, isIntersecting: true }]);
    resizers[0].callback([{ target: a, contentRect: { height: 214 } }]);
    assert.deepEqual(heights, [['a', 214]]);
    intersections[0].callback([{ target: a, isIntersecting: false }, { target: b, isIntersecting: false }]);
    assert.equal(resizers[0].observed.has(a), false);
    assert.equal(resizers[0].observed.has(b), true);
    stopA();
    const stopC = registry.observe(c, 'c', value => seen.push(['c', value]));
    assert.equal(intersections.length, 1, 'adding or removing rows must not recreate observers');
    assert.deepEqual(seen, [['a', true], ['b', true], ['a', false], ['b', false]]);
    assert.ok(layouts >= 3);
    stopB(); stopC();
    assert.equal(intersections[0].disconnected, true);
    assert.equal(resizers[0].disconnected, true);
  } finally {
    if (priorIntersection === undefined) delete globalThis.IntersectionObserver; else globalThis.IntersectionObserver = priorIntersection;
    if (priorResize === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = priorResize;
  }
});
