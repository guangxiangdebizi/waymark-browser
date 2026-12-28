import assert from 'node:assert/strict';
import test from 'node:test';
import { cookie } from './fixtures/syncComputer.js';
import { code, newest, pair } from './fixtures/syncPair.js';

/** The three storages side by side, each on its own. */
for (const kind of ['folder', 'webdav', 's3'] as const) {
  test(`#123 ${kind}: in 200 rounds of two computers opening at once exactly one gets the profile`, async t => {
    const { a, b } = await pair(t, kind);
    let first = 0;
    for (let round = 0; round < 200; round++) {
      // Who asks first changes from round to round.
      const order = round % 2 ? [a, b] : [b, a], results = await Promise.allSettled(order.map(computer => computer.open())), winners = order.filter((_, at) => results[at].status === 'fulfilled');
      assert.equal(winners.length, 1, `round ${round}: ${results.map(result => result.status === 'rejected' ? String(result.reason) : 'open').join(' | ')}`);
      const refused = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
      assert.equal(refused.reason.code, 'PROFILE_SYNC_LOCKED', String(refused.reason));
      const [winner] = winners;
      if (winner === a) first++;
      winner.write('Local Storage/leveldb/000003.log', `round ${round} on ${winner.name}`);
      winner.jar = [cookie('sid', `${winner.name}-${round}`)];
      await winner.close();
      assert.equal(winner.profile.problem, undefined);
    }
    const { standing, versions } = await newest(a);
    assert.notEqual(standing.kind, 'several', 'nobody ever wrote beside another');
    assert.equal(versions[0].gen, 200, 'every round is one version on top of the last');
    for (const computer of [a, b]) await computer.profile.catchUp();
    assert.deepEqual(a.content()['Local Storage/leveldb/000003.log'], b.content()['Local Storage/leveldb/000003.log']);
    t.diagnostic(`${kind}: ${first} of 200 rounds went to the first computer`);
  });

  test(`#123 ${kind}: two versions sent at once are both kept, one side is told, and a choice makes both computers the same again`, async t => {
    const { a, b } = await pair(t, kind);
    await a.open(); a.write('Local Storage/leveldb/000003.log', 'common'); a.jar = [cookie('sid', 'common')]; await a.close();
    await b.open(); await b.close();
    // Both go on without the other, as two computers do that were offline.
    for (const computer of [a, b]) { await computer.profile.openAnyway(); computer.write('Local Storage/leveldb/000003.log', `only ${computer.name}`); computer.jar = [cookie('sid', computer.name)]; computer.profile.save({ changed: true }); computer.profile.save({ held: undefined }); }
    const sent = await Promise.allSettled([a.profile.sendNow(), b.profile.sendNow()]), told = sent.filter(result => result.status === 'rejected') as PromiseRejectedResult[];
    assert.ok(told.length >= 1, 'at least one of them hears of it');
    for (const { reason } of told) code('SYNC_CONFLICT', 'several')(reason);
    const { standing, versions } = await newest(a);
    assert.equal(standing.kind, 'several');
    assert.deepEqual(versions.filter(version => version.gen === versions[0].gen).map(version => version.computer.name).sort(), ['DESK', 'LAPTOP'], 'nothing is lost');
    await assert.rejects(b.open(), code('SYNC_CONFLICT', 'several'));
    const chosen = versions.find(version => version.computer.name === 'LAPTOP' && version.gen === versions[0].gen)!;
    await a.profile.decide(chosen.id.slice(0, 8));
    await b.profile.catchUp();
    assert.equal(a.profile.now.base?.content, b.profile.now.base?.content, 'both have the version with the same content');
    await a.open(); await a.close();
    await b.open();
    assert.deepEqual(a.content(), b.content());
    assert.equal(Buffer.from(b.content()['Local Storage/leveldb/000003.log'], 'base64').toString(), 'only LAPTOP');
    await b.close();
    // The one that was not chosen can still be had.
    const other = (await newest(a)).versions.find(version => version.computer.name === 'DESK' && version.gen === chosen.gen)!;
    await a.profile.decide(other.id.slice(0, 8));
    assert.equal(Buffer.from(a.content()['Local Storage/leveldb/000003.log'], 'base64').toString(), 'only DESK');
  });
}

