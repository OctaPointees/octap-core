// node --test infra/staging/power/start.test.mjs  (OCT-355): a `stop` during `start`, without AWS.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runStart } from './start.mjs';

const NAMES = ['api', 'mcp', 'worker', 'org-worker'];

/** A pretend staging. `on` runs code at a named point, such as a `stop` from someone else. */
function staging({ db = 'stopped', on = {}, startsIn = 2, reads = {} } = {}) {
  const s = { intent: 'stopped', db, up: new Set(), calls: [], startedDatabase: 0, left: 1 };
  let waits = 0;
  const at = (point) => on[point]?.(s);
  s.stop = () => {
    s.intent = 'stopped';
    s.up.clear();
    if (s.db === 'available') s.db = 'stopping';
  };
  const io = {
    setIntent: async (value) => void (s.intent = value),
    intent: async () => ('intent' in reads ? reads.intent : s.intent),
    database: async () => s.db,
    startDatabase: async () => {
      s.startedDatabase += 1;
      s.db = 'starting';
      waits = 0;
    },
    stopDatabase: async () => {
      if (s.db === 'available') s.db = 'stopping';
      return s.db;
    },
    scale: async (to, names) => {
      at(`before:${to}:${names[0]}`);
      for (const name of names) to === 'normal' ? s.up.add(name) : s.up.delete(name);
      s.calls.push(`${to}:${names.join(',')}`);
      at(`after:${to}:${names[0]}`);
    },
    health: async () => {
      const code = s.up.has('api') ? 200 : 503;
      at('health');
      return code;
    },
    status: async () => {
      const all = NAMES.every((n) => s.up.has(n));
      const result = { state: all ? 'running' : 'starting', intent: s.intent };
      at('status');
      return result;
    },
  };
  const sleep = async () => {
    at('sleep');
    if (s.db === 'starting' && ++waits >= startsIn) s.db = 'available';
    else if (s.db === 'stopping') s.db = 'stopped';
  };
  s.run = () => runStart({ io, names: NAMES, left: () => s.left, sleep, log: () => {} });
  return s;
}

const isOff = (s) => {
  assert.equal(s.intent, 'stopped');
  assert.deepEqual([...s.up], []);
  assert.ok(['stopping', 'stopped'].includes(s.db), s.db);
};

test('starts the database, then the API, then the rest', async () => {
  const s = staging();
  const result = await s.run();
  assert.equal(result.state, 'running');
  assert.equal(result.cancelled, undefined);
  assert.deepEqual(s.calls, ['normal:api', 'normal:mcp,worker,org-worker']);
  assert.equal(s.startedDatabase, 1);
});

test('waits for a database that is still stopping, then starts it', async () => {
  const s = staging({ db: 'stopping' });
  assert.equal((await s.run()).state, 'running');
  assert.equal(s.startedDatabase, 1);
});

test('a stop while the database starts: waits for it, stops it, starts no service', async () => {
  const s = staging({ startsIn: 4, on: { sleep: (x) => x.stop() } });
  assert.equal((await s.run()).cancelled, true);
  assert.deepEqual(s.calls, [`zero:${NAMES.join(',')}`]);
  isOff(s);
});

test('a stop while the database is stopping: never starts it', async () => {
  const s = staging({ db: 'stopping', on: { sleep: (x) => x.stop() } });
  assert.equal((await s.run()).cancelled, true);
  assert.equal(s.startedDatabase, 0);
  isOff(s);
});

for (const point of ['before:normal:api', 'after:normal:api', 'health', 'before:normal:mcp', 'after:normal:mcp'])
  test(`a stop at ${point} leaves staging off`, async () => {
    const s = staging({ on: { [point]: (x) => x.stop() } });
    assert.equal((await s.run()).cancelled, true);
    isOff(s);
  });

test('running out of time says what to do, and differs once someone ran stop', async () => {
  const slow = staging({ startsIn: 99 });
  slow.left = -1;
  await assert.rejects(slow.run(), /invoke start again/);
  const stopped = staging({ startsIn: 99, on: { sleep: (x) => (x.stop(), (x.left = -1)) } });
  await assert.rejects(stopped.run(), /Someone ran stop/);
});

test('a state that cannot be read does not cancel a start', async () => {
  assert.equal((await staging({ reads: { intent: null } }).run()).state, 'running');
});
