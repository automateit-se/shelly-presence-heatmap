import { test } from 'node:test';
import assert from 'node:assert/strict';
import { device } from './sim.mjs';

const cellsOf = (m) => JSON.parse(m.payload.msg);
const last = (d, sub) => d.sent.filter((m) => m.topic.endsWith('/' + sub)).at(-1);

test('time per cell from live tracking, published every 5 minutes', () => {
  const d = device();
  // one person still at x 0.2 m, y 1.2 m (column 8, row 2) for 10 s, a position every second
  for (let i = 0; i <= 10; i++) {
    d.track([{ id: 1, x: 0.2, y: 1.2, z: 0 }]);
    d.advance(1);
  }
  // two people for 3 s: one at the far left edge (column 0), one at the far right (column 15), row 15
  for (let i = 0; i <= 3; i++) {
    d.track([{ x: -3.9, y: 7.9 }, { x: 3.9, y: 7.6 }]);
    d.advance(1);
  }
  d.advance(300);
  const m = last(d, 'cells');
  assert.equal(m.topic, '9999/obj/shelly/presence/cells');
  const c = cellsOf(m);
  assert.deepEqual(c.g, [16, 16]);
  // the time since the previous position goes to each current one: 10 s in cell 2 × 16 + 7 (x is mirrored, as in the
  // Shelly app: 0.2 m to the sensor's right is just left of the middle), then 4 s for each of the two (the first of
  // their events takes the 1 s step from the single person's last one)
  assert.equal(c.c[String(2 * 16 + 7)], 10);
  assert.equal(c.c[String(15 * 16 + 0)], 4);
  assert.equal(c.c[String(15 * 16 + 15)], 4);
  assert.equal(m.payload.value, 18);
  assert.equal(m.qos, 1);
  assert.equal(m.retain, false);
  // the next period starts from zero
  d.advance(300);
  assert.deepEqual(cellsOf(last(d, 'cells')).c, {});
  assert.equal(last(d, 'cells').payload.value, 0);
});

test('a long gap counts at most 5 s; no_track ends a stay', () => {
  const d = device();
  d.track([{ x: 0.1, y: 0.1 }]);
  d.advance(60); // one minute without events: at most 5 s
  d.track([{ x: 0.1, y: 0.1 }]);
  d.advance(2);
  d.noTrack();
  d.advance(30);
  d.track([{ x: 0.1, y: 0.1 }]); // first position after no_track: nothing counted
  d.advance(300);
  assert.equal(last(d, 'cells').payload.value, 5);
});

test('positions outside the grid are not counted', () => {
  const d = device();
  d.track([{ x: 0, y: 0.5 }]);
  d.advance(1);
  d.track([{ x: 4.2, y: 1 }, { x: 0, y: 8.1 }, { x: -4.01, y: 1 }, { x: 0, y: -0.1 }, { x: 0, y: 0.5 }]);
  d.advance(300);
  assert.equal(last(d, 'cells').payload.value, 1);
});

test('without MQTT the sums are kept for the next period', () => {
  const d = device({ connected: false });
  d.track([{ x: 1, y: 1 }]);
  d.advance(4);
  d.track([{ x: 1, y: 1 }]);
  d.advance(300);
  assert.equal(d.sent.length, 0);
  d.connected = true;
  d.advance(300);
  assert.equal(last(d, 'cells').payload.value, 4);
});

test('the shape: grid, sensor and the enabled zones with their cells and colours', () => {
  const d = device({
    zones: {
      200: { id: 200, name: 'Rum', enable: true, color: [255, 255, 255], area: [[-8, 16, 8, 0]] },
      201: { id: 201, name: 'Ö', enable: true, color: [245, 196, 0], area: [[-3, 7, 1, 11], [1, 8, 2, 9]] },
      202: { id: 202, name: 'Avstängd', enable: false, color: [0, 0, 255], area: [[0, 0, 1, 1]] },
      203: { id: 203, name: null, color: [1, 2, 3], area: [[0, 0, 1, 1]] },
    },
  });
  d.advance(11);
  const m = last(d, 'shape');
  assert.equal(m.topic, '9999/obj/shelly/presence/shape');
  const s = JSON.parse(m.payload.msg);
  assert.deepEqual(s.g, [16, 16]);
  assert.equal(s.cell, 0.5);
  assert.equal(s.unit, 's');
  assert.deepEqual(s.origin, [8, 0]);
  // x mirrored like the positions, so the zones and the cells line up as in the Shelly app
  assert.deepEqual(s.zones, [
    { name: 'Rum', color: '#ffffff', rects: [[16, 16, 0, 0]] },
    { name: 'Ö', color: '#f5c400', rects: [[11, 7, 7, 11], [7, 8, 6, 9]] },
    { name: 'Zon 203', color: '#010203', rects: [[8, 0, 7, 1]] },
  ]);
  assert.equal(m.payload.value, 3);
  // and not again while nothing changes: IoT Open keeps the latest
  d.advance(6 * 3600);
  assert.equal(d.shapes().length, 1);
});

const zone = (name, area, color = [10, 20, 30]) => ({ name, enable: true, color, area });

test('the shape again when a zone is redrawn, added or removed: within 10 s, or at once on config_changed', () => {
  const zones = { 200: zone('Rum', [[-8, 16, 8, 0]]), 201: zone('Ö', [[-3, 7, 1, 11]]) };
  const d = device({ zones });
  assert.equal(d.shapes().length, 1);
  // redrawn (no event, as for a change the device does not announce): found by the revision check
  zones[201] = zone('Ö', [[-3, 7, 2, 11]]);
  d.configChanged('presencezone:201', false);
  d.advance(9);
  assert.equal(d.shapes().length, 1);
  d.advance(2);
  assert.equal(d.shapes().length, 2);
  assert.deepEqual(JSON.parse(d.shapes()[1].payload.msg).zones[1].rects, [[11, 7, 6, 11]]); // x -3 … 2, mirrored
  // added, with its event: at once
  zones[202] = zone('Bord', [[0, 0, 2, 2]]);
  d.configChanged('presencezone:202');
  assert.equal(d.shapes().length, 3);
  assert.equal(d.shapes()[2].payload.value, 3);
  // removed
  delete zones[201];
  d.configChanged('presence');
  assert.deepEqual(JSON.parse(d.shapes()[3].payload.msg).zones.map((z) => z.name), ['Rum', 'Bord']);
});

test('a change that does not touch the zones sends nothing', () => {
  const d = device({ zones: { 200: zone('Rum', [[-8, 16, 8, 0]]) } });
  d.configChanged('sys'); // e.g. the LED brightness: the revision moves
  d.configChanged('presencezone:200'); // saved without a change
  d.advance(60);
  assert.equal(d.shapes().length, 1);
});

test('a changed shape while MQTT is down is sent when it is back', () => {
  const zones = { 200: zone('Rum', [[-8, 16, 8, 0]]) };
  const d = device({ zones });
  d.connected = false;
  zones[200] = zone('Rum', [[-8, 16, 4, 0]]);
  d.configChanged();
  assert.equal(d.shapes().length, 1);
  d.connected = true;
  d.reconnect();
  assert.equal(d.shapes().length, 2);
  // and not a third time
  d.reconnect();
  d.advance(60);
  assert.equal(d.shapes().length, 2);
});

test('a start without MQTT: the shape when it connects', () => {
  const d = device({ connected: false, zones: { 200: zone('Rum', [[-8, 16, 8, 0]]) } });
  d.advance(30);
  assert.equal(d.shapes().length, 0);
  d.connected = true;
  d.reconnect();
  assert.equal(d.shapes().length, 1);
});

test('live tracking is asked for at once and kept going', () => {
  const d = device();
  assert.equal(d.calls.filter((c) => c === 'Presence.LiveTrack').length, 1);
  d.advance(120);
  assert.equal(d.calls.filter((c) => c === 'Presence.LiveTrack').length, 3);
});

test('without an MQTT prefix it says so and sends nothing', () => {
  const d = device({ prefix: '' });
  assert.ok(d.printed.some((s) => s.includes('MQTT prefix')));
  d.track([{ x: 0, y: 1 }]);
  d.advance(1);
  d.track([{ x: 0, y: 1 }]);
  d.advance(400);
  assert.equal(d.sent.length, 0);
});

test('settings from the KVS: known keys of the right type', () => {
  const d = device({ kvs: JSON.stringify({ PERIOD_S: 60, MAX_GAP_S: 'x', COLS: -1, NEW: 1 }) });
  d.track([{ x: 0, y: 1 }]);
  d.advance(2);
  d.track([{ x: 0, y: 1 }]);
  d.advance(60);
  // published after a minute, not five
  assert.equal(last(d, 'cells').payload.value, 2);
  // the grid is still 16 wide (COLS -1 was refused)
  assert.deepEqual(JSON.parse(last(d, 'cells').payload.msg).g, [16, 16]);
});

test('a KVS value stored as an object, and one that is not JSON', () => {
  const a = device({ kvs: { PERIOD_S: 30 } });
  a.track([{ x: 0, y: 1 }]);
  a.advance(1);
  a.track([{ x: 0, y: 1 }]);
  a.advance(30);
  assert.equal(last(a, 'cells').payload.value, 1);
  const b = device({ kvs: '{nope' });
  assert.ok(b.printed.some((s) => s.includes('not JSON')));
  b.advance(300);
  assert.ok(last(b, 'cells'));
});

test('FLIP_X off: x as the sensor counts it, for positions and zones alike', () => {
  const d = device({ kvs: JSON.stringify({ FLIP_X: false }), zones: { 200: { name: 'Ö', color: [1, 2, 3], area: [[-3, 7, 1, 11]] } } });
  d.track([{ x: 0.2, y: 1.2 }]);
  d.advance(1);
  d.track([{ x: 0.2, y: 1.2 }]);
  d.advance(300);
  assert.deepEqual(cellsOf(last(d, 'cells')).c, { [String(2 * 16 + 8)]: 1 });
  assert.deepEqual(JSON.parse(last(d, 'shape').payload.msg).zones[0].rects, [[5, 7, 9, 11]]);
});

test('MQTT connected but not taking the sums: they are kept for the next period', () => {
  const d = device();
  d.track([{ x: 0, y: 1 }]);
  d.advance(2);
  d.track([{ x: 0, y: 1 }]);
  d.refuse = true;
  d.advance(300);
  assert.equal(d.sent.filter((m) => m.topic.endsWith('/cells')).length, 0);
  d.refuse = false;
  d.advance(300);
  assert.equal(last(d, 'cells').payload.value, 2);
});

test('a shape MQTT does not take is sent again on reconnect', () => {
  const d = device({ zones: { 200: { name: 'A', area: [[0, 0, 1, 1]] } } });
  const before = d.shapes().length;
  d.refuse = true;
  d.zones[200] = { name: 'B', area: [[0, 0, 1, 1]] };
  d.configChanged();
  d.refuse = false;
  assert.equal(d.shapes().length, before);
  d.reconnect();
  assert.equal(JSON.parse(d.shapes().at(-1).payload.msg).zones[0].name, 'B');
});

test('short visits: what rounding leaves is carried over, so the cells always add up to the total', () => {
  const d = device();
  const sum = (m) => Object.values(cellsOf(m).c).reduce((a, b) => a + b, 0);
  const visit = () => {
    d.track([{ x: 0, y: 1 }]);
    d.advance(0.25);
    d.track([{ x: 0, y: 3 }]);
    d.advance(0.25);
    d.track([{ x: 0, y: 1 }]);
    d.noTrack();
  };
  visit(); // 0.25 s in each of two cells
  d.advance(300);
  assert.equal(last(d, 'cells').payload.value, sum(last(d, 'cells')));
  assert.equal(last(d, 'cells').payload.value, 0);
  visit(); // now 0.5 s in each: counted
  d.advance(300);
  assert.equal(last(d, 'cells').payload.value, 2);
  assert.equal(sum(last(d, 'cells')), 2);
});

test('an object without a usable position is not counted', () => {
  const d = device();
  d.track([{ x: 0, y: 1 }]);
  d.advance(1);
  d.track([{ y: 1 }, { x: 'a', y: 1 }, { x: 0, y: 1 }]);
  d.advance(300);
  assert.deepEqual(Object.keys(cellsOf(last(d, 'cells')).c), [String(2 * 16 + 8)]);
  assert.equal(last(d, 'cells').payload.value, 1);
});

test('settings outside their range, or not whole where they must be, are refused', () => {
  const d = device({ kvs: JSON.stringify({ PERIOD_S: 1, COLS: 16.5, ROWS: 500, CELL_M: 0.01, X_MIN: -6 }) });
  d.track([{ x: 0, y: 1 }]);
  d.advance(1);
  d.track([{ x: 0, y: 1 }]);
  d.advance(297);
  assert.equal(d.sent.filter((m) => m.topic.endsWith('/cells')).length, 0); // PERIOD_S 1 refused: still 300 s
  d.advance(2);
  assert.deepEqual(cellsOf(last(d, 'cells')).g, [16, 16]);
  // X_MIN -6 is allowed: the sensor's column moves 2 to the left
  assert.deepEqual(Object.keys(cellsOf(last(d, 'cells')).c), [String(2 * 16 + 6)]);
});
