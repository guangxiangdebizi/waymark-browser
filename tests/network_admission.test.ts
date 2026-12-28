import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { clash, poolLab, type PoolLab } from './fixtures/poolLab.js';

const one = { nodes: [clash('US A|alpha.example')], checkEgress: false };
const two = { ...one, nodes: [clash('US A|alpha.example', 'US B|beta.example')], failover: 'same-region' };

async function start(t: TestContext, settings: object = one, options: Omit<PoolLab, 'web'> = {}) {
  const lab = await poolLab(settings, [], { web: {}, ...options });
  t.after(() => lab.done());
  await lab.pool.start();
  const join = async (profile: string, selector = 'auto') => {
    lab.pool.setRoute(profile, selector);
    await lab.pool.endpoint(profile);
    return lab.at(profile);
  };
  return { ...lab, join };
}

for (const rollback of [false, true]) {
  test('#60 a later account keeps its same-region failover' + (rollback ? ' after rolling back a change' : ''), async t => {
    let down = false;
    const { pool, join, at } = await start(t, two, { delays: name => down && name === 'US B' ? undefined : 10 });
    assert.equal(await join('owner', 'US A'), 'US A');
    assert.equal(await join('late'), 'US B');
    if (rollback) {
      const undo = pool.capture('late');
      await pool.reroute('late', 'US B');
      await undo();
      assert.equal(pool.routeOf('late'), 'auto');
    }
    down = true;
    await pool.start();
    await pool.endpoint('late');
    assert.deepEqual([at('owner'), at('late')], ['US A', 'US A']);
  });
}

test('#137 rest gives the node back but not the admission; changing choice does', async t => {
  const { join, at, pool } = await start(t);
  await join('anon-before');
  await pool.rest('anon-before');
  assert.equal(at('anon-before'), 'REJECT');
  assert.equal(await join('owner'), 'US A');
  await pool.endpoint('anon-before');
  assert.equal(at('anon-before'), 'US A');
  await assert.rejects(join('anon-new'), { code: 'EXIT_IN_USE' });
  await pool.rest('anon-before');
  await assert.rejects(join('anon-before', 'US A'), { code: 'EXIT_IN_USE' });
});

test('#137 lowering the limit keeps both incumbents but refuses another', async t => {
  const { join, at, set } = await start(t, { ...one, maxProfilesPerExit: 2, sharingPurpose: 'separate storage' });
  await join('a');
  await join('b');
  await set({ ...one, maxProfilesPerExit: 1 }, false);
  await assert.rejects(join('c'), { code: 'EXIT_IN_USE' });
  assert.deepEqual([at('a'), at('b'), at('c')], ['US A', 'US A', 'REJECT']);
});

for (const sameIp of [false, true]) {
  test('#137 simultaneous newcomers cannot take the same ' + (sameIp ? 'measured exit' : 'node'), async t => {
    const { pool, book, at } = await start(t, sameIp ? two : one);
    if (sameIp) book.noteNodes(pool.nodes().map(({ id: node }) => ({ node, ip: '203.0.113.9' })));
    pool.setRoute('a', 'US A');
    pool.setRoute('b', sameIp ? 'US B' : 'US A');
    const results = await Promise.allSettled(['a', 'b'].map(name => pool.endpoint(name)));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(results.find(r => r.status === 'rejected')?.reason.code, 'EXIT_IN_USE');
    assert.equal([at('a'), at('b')].filter(n => n === 'REJECT').length, 1);
  });
}

test('#137 an unsuccessful selector write cannot admit a newcomer', async t => {
  let refusing = true;
  const { pool, join, at } = await start(t, one, { refusesPoint: profile => profile === 'new' && refusing });
  await join('new');
  assert.notEqual(at('new'), 'US A');
  await join('owner');
  refusing = false;
  await pool.start();
  await assert.rejects(pool.endpoint('new'), { code: 'EXIT_IN_USE' });
  assert.equal(at('owner'), 'US A');
});

test('#137 a refusal is not converted to admission when settings are reloaded on restart', async t => {
  const first = await poolLab(one, [['owner', 'auto']], { web: {} });
  try {
    await first.pool.endpoint('owner');
    first.pool.setRoute('new', 'auto');
    await assert.rejects(first.pool.endpoint('new'), { code: 'EXIT_IN_USE' });
  } finally { await first.done(true); }
  const next = await poolLab(one, [['owner', 'auto'], ['new', 'auto']], { web: {}, dir: first.dir });
  t.after(() => next.done());
  await next.pool.endpoint('owner');
  await assert.rejects(next.pool.endpoint('new'), { code: 'EXIT_IN_USE' });
  assert.equal(next.at('owner'), 'US A');
  next.pool.setRoute('owner', undefined);
  await next.pool.endpoint('new');
  assert.equal(next.at('new'), 'US A');
});
