// Starts, stops and reports on staging (OCT-355), so it doesn't bill while nobody tests. Invoked by
// hand (`aws lambda invoke`), by the Discord slash command (OCT-356), and daily by a schedule (`enforce`).
// Its role reaches only the services in SERVICE_COUNTS, this database and these two parameters (power.tf).
//
//   { "action": "status" }   what is running now, and whether staging is up
//   { "action": "stop" }     services to 0 tasks, then stop the database
//   { "action": "start" }    start the database and wait for it, then the API until /health answers,
//                            then the other services until each runs its normal count. Takes minutes:
//                            invoke it asynchronously (--invocation-type Event)
//                            A `stop` meanwhile cancels it and what it started is put back
//   { "action": "enforce" }  re-stop a database AWS restarted on its own after 7 days stopped
//
// The AWS SDK v3 ships with the Node.js Lambda runtime; nothing is bundled.
import { DescribeServicesCommand, ECSClient, UpdateServiceCommand } from '@aws-sdk/client-ecs';
import {
  DescribeDBInstancesCommand,
  RDSClient,
  StartDBInstanceCommand,
  StopDBInstanceCommand,
} from '@aws-sdk/client-rds';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { runStart } from './start.mjs';

const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const CLUSTER = env('CLUSTER');
const DB_INSTANCE = env('DB_INSTANCE');
/** The services and their normal task counts, from Terraform: { "api": 1, ... }. */
const COUNTS = JSON.parse(env('SERVICE_COUNTS'));
const IMAGE_TAG_PARAMETER = env('IMAGE_TAG_PARAMETER');
/** "running" or "stopped": what staging is meant to be, so `enforce` knows. */
const STATE_PARAMETER = env('STATE_PARAMETER');
const HEALTH_URL = env('HEALTH_URL');

const ecs = new ECSClient({});
const rds = new RDSClient({});
const ssm = new SSMClient({});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));

export async function handler(event = {}, context) {
  const action = event.action;
  log('power_action', { action });
  switch (action) {
    case 'status':
      return status();
    case 'stop':
      return stop();
    case 'start':
      return start(context);
    case 'enforce':
      return enforce();
    default:
      throw new Error(`Unknown action "${action}": use status, start, stop or enforce`);
  }
}

async function services() {
  const { services: found = [] } = await ecs.send(
    new DescribeServicesCommand({ cluster: CLUSTER, services: Object.keys(COUNTS) }),
  );
  return Object.keys(COUNTS).map((name) => {
    const service = found.find((s) => s.serviceName === name);
    return {
      name,
      running: service?.runningCount ?? 0,
      desired: service?.desiredCount ?? 0,
      normal: COUNTS[name],
    };
  });
}

async function database() {
  const { DBInstances: [instance] = [] } = await rds.send(
    new DescribeDBInstancesCommand({ DBInstanceIdentifier: DB_INSTANCE }),
  );
  return instance?.DBInstanceStatus ?? 'unknown';
}

async function health() {
  try {
    const response = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(5000) });
    return response.status;
  } catch {
    return null;
  }
}

async function parameter(name) {
  try {
    return (await ssm.send(new GetParameterCommand({ Name: name }))).Parameter?.Value ?? null;
  } catch {
    return null;
  }
}

const setIntent = (value) =>
  ssm.send(new PutParameterCommand({ Name: STATE_PARAMETER, Value: value, Overwrite: true }));

async function status() {
  const [list, db, healthStatus, imageTag, intent] = await Promise.all([
    services(),
    database(),
    health(),
    parameter(IMAGE_TAG_PARAMETER),
    parameter(STATE_PARAMETER),
  ]);
  const allDown = list.every((s) => s.desired === 0 && s.running === 0);
  const allUp = list.every((s) => s.desired === s.normal && s.running === s.normal);
  let state;
  if (allDown && db === 'stopped') state = 'stopped';
  else if (allUp && db === 'available' && healthStatus === 200) state = 'running';
  else if (intent === 'running') state = 'starting';
  else if (intent === 'stopped') state = 'stopping';
  else state = 'half up';
  return { state, intent, database: db, health: healthStatus, imageTag, services: list };
}

async function scale(to, names = Object.keys(COUNTS)) {
  for (const name of names) {
    const desiredCount = to === 'normal' ? COUNTS[name] : 0;
    await ecs.send(new UpdateServiceCommand({ cluster: CLUSTER, service: name, desiredCount }));
  }
}

async function stopDatabase() {
  const db = await database();
  if (db !== 'available') return db;
  await rds.send(new StopDBInstanceCommand({ DBInstanceIdentifier: DB_INSTANCE }));
  return 'stopping';
}

async function stop() {
  await setIntent('stopped');
  // Services first, so nothing is mid-query when the database goes.
  await scale('zero');
  const db = await stopDatabase();
  log('power_stopped', { database: db });
  return status();
}

/** The steps are in start.mjs. A `stop` run meanwhile cancels it: the result then has `cancelled`. */
async function start(context) {
  return runStart({
    io: {
      setIntent,
      intent: () => parameter(STATE_PARAMETER),
      database,
      startDatabase: () => rds.send(new StartDBInstanceCommand({ DBInstanceIdentifier: DB_INSTANCE })),
      stopDatabase,
      scale,
      health,
      status,
    },
    names: Object.keys(COUNTS),
    left: () => (context?.getRemainingTimeInMillis?.() ?? 900_000) - 20_000,
    sleep,
    log,
  });
}

/** Daily: if staging is meant to be stopped, keep it stopped (AWS restarts RDS after 7 days). */
async function enforce() {
  if ((await parameter(STATE_PARAMETER)) !== 'stopped') return { enforced: false, reason: 'meant to run' };
  const list = await services();
  if (list.some((s) => s.desired !== 0)) await scale('zero');
  const db = await stopDatabase();
  log('power_enforced', { database: db });
  return { enforced: true, database: db };
}
