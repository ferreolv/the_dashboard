const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

// Memory: a knowledge web built by hand. Ideas are dots, links say only "these belong together".
const html = fs.readFileSync(path.resolve(__dirname, '../../index.html'), 'utf8');
const start = html.indexOf('/* MEMORY_CORE_START */'), end = html.indexOf('/* MEMORY_CORE_END */');
assert.ok(start >= 0 && end > start, 'the memory helpers must be extractable');
const context = vm.createContext({});
vm.runInContext(html.slice(start, end) + ';this.api={memEmpty,memApply,memFromServer,memDegrees,memNeighbours,memSearch,memFromBank,memLayout,memWrap,memPlaceLabels,memLinkKey};', context);
const m = context.api;
const plain = v => JSON.parse(JSON.stringify(v));
const build = ops => ops.reduce(m.memApply, m.memEmpty());
const idea = (id, text, at = 1) => ({ op: 'idea', id, text, at });

test('ideas are written and rewritten in place; their birth date stays', () => {
  let web = build([idea('a', '  Geography  ', 10), idea('a', 'Geography of Africa', 20)]);
  assert.deepEqual(plain(web.ideas.a), { id: 'a', text: 'Geography of Africa', createdAt: 10, updatedAt: 20 });
  assert.equal(m.memApply(web, idea('b', '   ')), web, 'an empty idea changes nothing');
});

test('a link needs both ideas, exists once per pair whatever the order, and leaves with its idea', () => {
  let web = build([idea('a', 'Geography'), idea('b', 'The Nile flows north'), idea('c', 'Rivers'),
    { op: 'link', a: 'b', b: 'a', at: 2 }, { op: 'link', a: 'a', b: 'b', at: 3 }, { op: 'link', a: 'a', b: 'zz', at: 4 }, { op: 'link', a: 'a', b: 'a' }, { op: 'link', a: 'b', b: 'c', at: 5 }]);
  assert.deepEqual(Object.keys(web.links).sort(), ['a~b', 'b~c']);
  assert.deepEqual(plain(web.links['a~b']), { a: 'a', b: 'b', createdAt: 2 });
  assert.deepEqual(plain(m.memDegrees(web)), { a: 1, b: 2, c: 1 });
  assert.deepEqual(plain(m.memNeighbours(web, 'b')).sort(), ['a', 'c']);
  web = m.memApply(web, { op: 'unlink', a: 'c', b: 'b' });
  assert.deepEqual(Object.keys(web.links), ['a~b']);
  web = m.memApply(web, { op: 'forget', id: 'a' });
  assert.deepEqual(Object.keys(web.ideas).sort(), ['b', 'c']);
  assert.deepEqual(Object.keys(web.links), []);
});

test('the server copy reads back as the same web', () => {
  const web = build([idea('a', 'One'), idea('b', 'Two'), { op: 'link', a: 'a', b: 'b', at: 2 }]);
  const doc = { ideas: Object.values(web.ideas), links: Object.values(web.links), rev: 3 };
  assert.deepEqual(plain(m.memFromServer(doc)), plain(web));
});

test('finding an idea you have in mind: letters, accents and case ignored, best matches first', () => {
  const web = build([idea('p1', 'Paris rebuilt its sewers'), idea('p2', 'Parliament passed the act'), idea('p3', 'The Spanish compare'), idea('p4', 'Pärnu is in Estonia'), idea('h', 'Geography'),
    { op: 'link', a: 'p2', b: 'h' }, { op: 'link', a: 'p2', b: 'p4' }]);
  assert.deepEqual(plain(m.memSearch(web, 'PAR').map(i => i.id)), ['p2', 'p4', 'p1', 'p3']);
  assert.deepEqual(plain(m.memSearch(web, 'par', ['p2', 'p4']).map(i => i.id)), ['p1', 'p3']);
  assert.deepEqual(plain(m.memSearch(web, '  ')), []);
});

test('old Memory notes come in once as loose ideas, with the same ids on every device', () => {
  const bank = { topics: { 'Science › Medicine': [{ id: 'n1', text: 'Cholera spreads through dirty water', date: '2026-10-01' }, { id: 'n2', text: '  ' }], 'Music': [{ text: 'Bach wrote over 1,000 works' }, { id: 'n1', text: 'duplicate' }] } };
  const ops = m.memFromBank(bank, 99);
  assert.deepEqual(plain(ops.map(o => o.text)), ['Cholera spreads through dirty water', 'Bach wrote over 1,000 works']);
  assert.equal(ops[0].id, 'bank-n1');
  assert.match(ops[1].id, /^bank-[a-z0-9]+$/);
  assert.equal(ops[0].at, Date.parse('2026-10-01'));
  assert.deepEqual(plain(m.memFromBank(bank, 99)), plain(ops));
  assert.ok(ops.every(o => /^[A-Za-z0-9_-]{6,40}$/.test(o.id)), 'ids the server accepts');
});

test('the layout places linked ideas only, the same way every time, and keeps the web where it was', () => {
  let web = build([idea('hub1', 'Geography'), ...['a1', 'a2', 'a3', 'a4'].map(id => idea(id, id)), idea('loose', 'Loose idea'),
    ...['a1', 'a2', 'a3', 'a4'].map(id => ({ op: 'link', a: 'hub1', b: id }))]);
  const first = m.memLayout(web, {});
  assert.deepEqual(Object.keys(first).sort(), ['a1', 'a2', 'a3', 'a4', 'hub1']);
  assert.deepEqual(plain(m.memLayout(web, {})), plain(first), 'deterministic');
  Object.values(first).forEach(p => assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y)));
  const d = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
  ['a1', 'a2', 'a3', 'a4'].forEach(id => assert.ok(d(first[id], first.hub1) < 80, 'linked ideas sit near their hub'));
  assert.deepEqual(plain(m.memLayout(web, first)), plain(first), 'nothing new: nothing moves');
  web = [idea('b1', 'b1'), { op: 'link', a: 'b1', b: 'a1' }].reduce(m.memApply, web);
  const next = m.memLayout(web, first);
  assert.ok(d(next.b1, next.a1) < 90, 'a new idea settles beside the idea it was linked to');
  assert.deepEqual(plain(next.hub1), plain(first.hub1), 'the rest of the web stays exactly where it was');
  web = m.memApply(web, { op: 'link', a: 'a2', b: 'a4' });
  const pulled = m.memLayout(web, next, undefined, ['a2', 'a4']);
  assert.ok(d(pulled.a2, pulled.a4) < d(next.a2, next.a4), 'a new link between ideas already placed draws them together');
  assert.deepEqual(plain(pulled.a1), plain(next.a1));
});

test('labels: short lines or none, placed by importance without touching', () => {
  assert.deepEqual(plain(m.memWrap('The Nile flows north into the sea', 16, 3)), ['The Nile flows', 'north into the', 'sea']);
  assert.equal(m.memWrap('The Nile flows north into the Mediterranean every summer', 16, 2), null);
  assert.equal(m.memWrap('Antidisestablishmentarianism', 16, 2), null);
  const box = (x, y) => ({ box: { x, y, w: 50, h: 14 } });
  const placed = m.memPlaceLabels([box(10, 10), box(30, 12), box(10, 40), box(390, 10)], 400, 100);
  assert.deepEqual(plain(placed.map(p => [p.box.x, p.box.y])), [[10, 10], [10, 40]]);
});
