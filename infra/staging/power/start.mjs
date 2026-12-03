// What `start` does, in order, kept apart from AWS (index.mjs) so it can be tested without it.
//
// It takes minutes, so someone may run `stop` meanwhile. `start` re-reads what staging is meant to be
// before and after each step, and once it is "stopped", puts back whatever it started. Checking after
// a step closes the gap between a check and that step: a later `stop` comes after it and scales down
// itself.

/** The service that answers /health. The MCP server reads its sign-in metadata at boot, so it goes first. */
const FIRST = 'api';

export async function runStart({ io, names, left, sleep, log }) {
  await io.setIntent('running');

  const stopped = async () => (await io.intent()) === 'stopped';
  const putBack = async () => {
    await io.scale('zero', names);
    const database = await io.stopDatabase();
    log('power_start_cancelled', { database });
    return { ...(await io.status()), cancelled: true };
  };

  let db = await io.database();
  while (db !== 'available') {
    const cancelled = await stopped();
    // A database that is starting can't be stopped yet, so a cancelled start still waits for it.
    if (cancelled && (db === 'stopped' || db === 'stopping')) return putBack();
    if (left() < 0)
      throw new Error(
        cancelled
          ? `Someone ran stop, but the database is still ${db}; invoke stop again once it is available`
          : `The database is still ${db}; invoke start again to finish`,
      );
    if (db === 'stopped') await io.startDatabase();
    if (db === 'stopping') log('power_waiting', { database: db, note: 'it must stop before it can start' });
    await sleep(15_000);
    db = await io.database();
  }
  if (await stopped()) return putBack();
  log('power_database_available');

  // The API first: the MCP server fails at boot while Core can't answer its sign-in metadata.
  const first = names.filter((name) => name === FIRST);
  await io.scale('normal', first);
  for (;;) {
    if (await stopped()) return putBack();
    if ((await io.health()) === 200) break;
    if (left() < 0) throw new Error('The API is starting but /health is not 200 yet; check status later');
    await sleep(10_000);
  }
  log('power_api_healthy');

  if (await stopped()) return putBack();
  await io.scale(
    'normal',
    names.filter((name) => !first.includes(name)),
  );
  // Done when every service runs its normal count, so `start` answers "running", not "starting".
  for (;;) {
    if (await stopped()) return putBack();
    const result = await io.status();
    if (result.state === 'running' && result.intent !== 'stopped') {
      log('power_started', { state: result.state });
      return result;
    }
    if (left() < 0) throw new Error(`Staging is still ${result.state}; check status later`);
    await sleep(10_000);
  }
}
