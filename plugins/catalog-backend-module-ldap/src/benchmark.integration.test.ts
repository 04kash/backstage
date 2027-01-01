/*
 * Copyright 2026 The Backstage Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Local PoC benchmark: event/delta path vs full LDAP sync.
 *
 * Requires the OpenLDAP docker harness on LDAP_POC_URL (default ldap://127.0.0.1:1389).
 *
 * Run:
 *   CI=1 yarn test plugins/catalog-backend-module-ldap/src/benchmark.integration.test.ts
 */

import { LoggerService } from '@backstage/backend-plugin-api';
import { mockServices, TestDatabases } from '@backstage/backend-test-utils';
import { entityEnvelopeSchemaValidator } from '@backstage/catalog-model';
import { ConfigReader } from '@backstage/config';
import {
  EntityProviderConnection,
  EntityProviderMutation,
} from '@backstage/plugin-catalog-node';
import { Attribute, Change, Client } from 'ldapts';
import { Knex } from 'knex';
import { performance } from 'node:perf_hooks';
// PoC benchmark reaches into catalog-backend DB helpers for SQL counting.
// eslint-disable-next-line @backstage/no-relative-monorepo-imports
import { DefaultProviderDatabase } from '../../catalog-backend/src/database/DefaultProviderDatabase';
// eslint-disable-next-line @backstage/no-relative-monorepo-imports
import { applyDatabaseMigrations } from '../../catalog-backend/src/database/migrations';
import { OpenLdapAccesslogEventPublisher } from '@backstage/plugin-events-backend-module-ldap-openldap';
import { LDAP_CHANGE_TOPIC, LdapChangeEvent } from './ldap';
import { LdapOrgEntityProvider } from './processors/LdapOrgEntityProvider';

jest.setTimeout(180_000);

const LDAP_URL = process.env.LDAP_POC_URL ?? 'ldap://127.0.0.1:1389';
const BIND_DN = 'cn=admin,dc=example,dc=org';
const BIND_SECRET = 'admin';
const USER_BASE = 'ou=people,dc=example,dc=org';
const GROUP_BASE = 'ou=groups,dc=example,dc=org';
const EXTRA_USERS = Number(process.env.LDAP_POC_BENCH_USERS ?? 500);
const ITERATIONS = Number(process.env.LDAP_POC_BENCH_ITERS ?? 5);
const POLL_SECONDS = 5; // matches PoC default schedule
const FULL_SYNC_SCHEDULE_MINUTES = Number(
  process.env.LDAP_POC_FULL_SYNC_MINUTES ?? 60,
);

const databases = TestDatabases.create({
  ids: ['SQLITE_3'],
  disableDocker: true,
});

type Stats = {
  label: string;
  latenciesMs: number[];
  sqlQueries: number[];
  entitiesWritten: number[];
};

function avg(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / Math.max(xs.length, 1);
}

function pct(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

function printStats(stats: Stats) {
  // eslint-disable-next-line no-console
  console.log(`\n=== ${stats.label} ===`);
  // eslint-disable-next-line no-console
  console.log(
    `latency_ms  avg=${avg(stats.latenciesMs).toFixed(1)}  p50=${pct(
      stats.latenciesMs,
      50,
    ).toFixed(1)}  p95=${pct(stats.latenciesMs, 95).toFixed(1)}`,
  );
  // eslint-disable-next-line no-console
  console.log(
    `sql_queries_per_change  avg=${avg(stats.sqlQueries).toFixed(1)}  p50=${pct(
      stats.sqlQueries,
      50,
    ).toFixed(1)}`,
  );
  // eslint-disable-next-line no-console
  console.log(
    `entities_written_per_change  avg=${avg(stats.entitiesWritten).toFixed(1)}`,
  );
}

function opsPerMin(queriesPerChange: number, changesPerMin: number): number {
  return queriesPerChange * changesPerMin;
}

async function ldapAvailable(): Promise<boolean> {
  const client = new Client({ url: LDAP_URL });
  try {
    await client.bind(BIND_DN, BIND_SECRET);
    await client.unbind();
    return true;
  } catch {
    try {
      await client.unbind();
    } catch {
      // ignore
    }
    return false;
  }
}

async function ensureExtraUsers(count: number) {
  const client = new Client({ url: LDAP_URL });
  await client.bind(BIND_DN, BIND_SECRET);
  for (let i = 0; i < count; i++) {
    const uid = `benchuser${String(i).padStart(3, '0')}`;
    const dn = `uid=${uid},${USER_BASE}`;
    try {
      await client.add(dn, {
        objectClass: ['inetOrgPerson', 'organizationalPerson', 'person'],
        uid,
        cn: `Bench User ${i}`,
        sn: `User${i}`,
        mail: `${uid}@example.org`,
      });
    } catch (error: any) {
      // 68 = already exists
      if (
        !String(error?.message ?? error).includes('Already Exists') &&
        error?.code !== 68
      ) {
        throw error;
      }
    }
  }
  await client.unbind();
}

function createQueryCounter(knex: Knex) {
  let count = 0;
  const onQuery = () => {
    count += 1;
  };
  knex.on('query', onQuery);
  return {
    reset: () => {
      count = 0;
    },
    read: () => count,
    dispose: () => {
      knex.off('query', onQuery);
    },
  };
}

function createDbConnection(
  db: DefaultProviderDatabase,
  providerId: string,
): EntityProviderConnection & { lastEntitiesWritten: number } {
  const validateEntityEnvelope = entityEnvelopeSchemaValidator();
  const connection = {
    lastEntitiesWritten: 0,
    async applyMutation(mutation: EntityProviderMutation) {
      if (mutation.type === 'full') {
        connection.lastEntitiesWritten = mutation.entities.length;
        for (const e of mutation.entities) {
          validateEntityEnvelope(e.entity);
        }
        const options = await db.prepareUnprocessedEntities({
          sourceKey: providerId,
          type: 'full',
          items: mutation.entities,
        });
        await db.transaction(async tx => {
          await db.replaceUnprocessedEntities(tx, options);
        });
      } else {
        connection.lastEntitiesWritten =
          mutation.added.length + mutation.removed.length;
        for (const e of mutation.added) {
          validateEntityEnvelope(e.entity);
        }
        const options = await db.prepareUnprocessedEntities({
          sourceKey: providerId,
          type: 'delta',
          added: mutation.added,
          removed: mutation.removed,
        });
        await db.transaction(async tx => {
          await db.replaceUnprocessedEntities(tx, options);
        });
      }
    },
    async refresh() {},
  };
  return connection;
}

function providerConfig() {
  return new ConfigReader({
    catalog: {
      providers: {
        ldapOrg: {
          default: {
            target: LDAP_URL,
            bind: { dn: BIND_DN, secret: BIND_SECRET },
            users: {
              dn: USER_BASE,
              options: { filter: '(uid=*)', scope: 'sub' },
              map: {
                rdn: 'uid',
                name: 'uid',
                displayName: 'cn',
                email: 'mail',
                memberOf: 'memberOf',
              },
            },
            groups: {
              dn: GROUP_BASE,
              options: { filter: '(cn=*)', scope: 'sub' },
              map: {
                rdn: 'cn',
                name: 'cn',
                displayName: 'cn',
                members: 'member',
              },
            },
            schedule: {
              frequency: { hours: 1 },
              timeout: { minutes: 15 },
            },
          },
        },
      },
    },
  });
}

describe('LDAP events PoC benchmark', () => {
  it('compares latency and catalog SQL load for delta vs full sync', async () => {
    if (!(await ldapAvailable())) {
      throw new Error(`OpenLDAP PoC not reachable at ${LDAP_URL}`);
    }

    await ensureExtraUsers(EXTRA_USERS);

    const knex = await databases.init('SQLITE_3');
    await applyDatabaseMigrations(knex);
    const db = new DefaultProviderDatabase({
      database: knex,
      logger: mockServices.logger.mock(),
    });
    const queryCounter = createQueryCounter(knex);

    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn().mockReturnThis(),
    } as unknown as LoggerService;

    const [fullProvider] = LdapOrgEntityProvider.fromConfig(providerConfig(), {
      logger,
      schedule: 'manual',
    });
    const fullConnection = createDbConnection(
      db,
      fullProvider.getProviderName(),
    );
    await fullProvider.connect(fullConnection);

    // Warm full sync so delta/full comparisons start from populated state.
    queryCounter.reset();
    await fullProvider.read({ logger });
    const warmEntities = fullConnection.lastEntitiesWritten;

    const published: LdapChangeEvent[] = [];
    const events = {
      publish: async (params: {
        topic: string;
        eventPayload: LdapChangeEvent;
      }) => {
        if (params.topic === LDAP_CHANGE_TOPIC) {
          published.push(params.eventPayload);
        }
      },
      subscribe: jest.fn(),
    };
    const publisher = OpenLdapAccesslogEventPublisher.fromConfig({
      config: new ConfigReader({
        events: {
          modules: {
            ldapOpenldap: {
              providerId: 'default',
              target: LDAP_URL,
              bind: { dn: BIND_DN, secret: BIND_SECRET },
              accesslogDn: 'cn=accesslog',
              userBaseDns: [USER_BASE],
              groupBaseDns: [GROUP_BASE],
              schedule: {
                frequency: { seconds: POLL_SECONDS },
                timeout: { seconds: 30 },
              },
            },
          },
        },
      }),
      events: events as any,
      logger: mockServices.logger.mock(),
      scheduler: mockServices.scheduler.mock(),
    });
    expect(publisher).toBeDefined();
    await publisher!.pollOnce(); // bootstrap cursor
    // Allow OpenLDAP to advance past the bootstrapped watermark.
    await new Promise(r => setTimeout(r, 1100));

    const [deltaProvider] = LdapOrgEntityProvider.fromConfig(providerConfig(), {
      logger,
      schedule: 'manual',
    });
    const deltaConnection = createDbConnection(
      db,
      deltaProvider.getProviderName(),
    );
    await deltaProvider.connect(deltaConnection);

    const eventStats: Stats = {
      label: 'event_delta (pollOnce immediately after change)',
      latenciesMs: [],
      sqlQueries: [],
      entitiesWritten: [],
    };
    const fullStats: Stats = {
      label: 'full_sync (immediate read after change)',
      latenciesMs: [],
      sqlQueries: [],
      entitiesWritten: [],
    };

    for (let i = 0; i < ITERATIONS; i++) {
      const stamp = `${Date.now()}-${i}`;

      // --- Event / delta path ---
      published.length = 0;
      const client = new Client({ url: LDAP_URL });
      await client.bind(BIND_DN, BIND_SECRET);
      const t0 = performance.now();
      await client.modify(
        `uid=alice,${USER_BASE}`,
        new Change({
          operation: 'replace',
          modification: new Attribute({
            type: 'cn',
            values: [`Alice Bench ${stamp}`],
          }),
        }),
      );
      await client.unbind();

      queryCounter.reset();
      let found: LdapChangeEvent | undefined;
      for (let attempt = 0; attempt < 40 && !found; attempt++) {
        const n = await publisher!.pollOnce();
        found = published.find(
          e =>
            e.dn === `uid=alice,${USER_BASE}` &&
            e.operation === 'modify' &&
            e.providerId === 'default',
        );
        if (!found) {
          await new Promise(r => setTimeout(r, n > 0 ? 20 : 100));
        }
      }
      expect(found).toBeDefined();
      await deltaProvider.onEvent({
        topic: LDAP_CHANGE_TOPIC,
        eventPayload: found!,
      });
      const t1 = performance.now();
      eventStats.latenciesMs.push(t1 - t0);
      eventStats.sqlQueries.push(queryCounter.read());
      eventStats.entitiesWritten.push(deltaConnection.lastEntitiesWritten);

      // --- Full sync path ---
      const client2 = new Client({ url: LDAP_URL });
      await client2.bind(BIND_DN, BIND_SECRET);
      const t2 = performance.now();
      await client2.modify(
        `uid=bob,${USER_BASE}`,
        new Change({
          operation: 'replace',
          modification: new Attribute({
            type: 'cn',
            values: [`Bob Bench ${stamp}`],
          }),
        }),
      );
      await client2.unbind();

      queryCounter.reset();
      await fullProvider.read({ logger });
      const t3 = performance.now();
      fullStats.latenciesMs.push(t3 - t2);
      fullStats.sqlQueries.push(queryCounter.read());
      fullStats.entitiesWritten.push(fullConnection.lastEntitiesWritten);
    }

    printStats(eventStats);
    printStats(fullStats);

    const eventSql = avg(eventStats.sqlQueries);
    const fullSql = avg(fullStats.sqlQueries);
    const eventLat = avg(eventStats.latenciesMs);
    const fullLat = avg(fullStats.latenciesMs);

    const eventFreshnessMs = eventLat + (POLL_SECONDS * 1000) / 2;
    const scheduledFullFreshnessMs =
      (FULL_SYNC_SCHEDULE_MINUTES * 60 * 1000) / 2 + fullLat;

    // eslint-disable-next-line no-console
    console.log('\n=== Time-to-freshness (includes typical schedule wait) ===');
    // eslint-disable-next-line no-console
    console.log(
      `event_delta ≈ ${eventFreshnessMs.toFixed(
        0,
      )}ms (process ${eventLat.toFixed(0)}ms + ~${(
        (POLL_SECONDS * 1000) /
        2
      ).toFixed(0)}ms avg poll wait)`,
    );
    // eslint-disable-next-line no-console
    console.log(
      `scheduled_full_sync every ${FULL_SYNC_SCHEDULE_MINUTES}m ≈ ${(
        scheduledFullFreshnessMs / 1000
      ).toFixed(1)}s (avg wait ${
        (FULL_SYNC_SCHEDULE_MINUTES * 60) / 2
      }s + process ${fullLat.toFixed(0)}ms)`,
    );

    // eslint-disable-next-line no-console
    console.log('\n=== Catalog DB load projections (SQL queries / min) ===');
    for (const rate of [1, 10, 60]) {
      // eslint-disable-next-line no-console
      console.log(
        `changes_per_min=${rate}: event_delta=${opsPerMin(
          eventSql,
          rate,
        ).toFixed(0)}  full_sync_each_change=${opsPerMin(fullSql, rate).toFixed(
          0,
        )}`,
      );
    }
    // eslint-disable-next-line no-console
    console.log(
      `scheduled_full_sync_only (1 per ${FULL_SYNC_SCHEDULE_MINUTES}m, ≈${warmEntities} entities): ~${(
        fullSql / FULL_SYNC_SCHEDULE_MINUTES
      ).toFixed(1)} SQL queries/min average`,
    );
    // eslint-disable-next-line no-console
    console.log(
      `directory_size_entities_in_full_sync≈${warmEntities} (users+groups)`,
    );

    // Delta should touch far fewer catalog rows than a full replace.
    expect(avg(eventStats.entitiesWritten)).toBeLessThan(
      avg(fullStats.entitiesWritten) / 5,
    );
    expect(eventSql).toBeLessThanOrEqual(fullSql);
    // Freshness under normal schedules is the product benefit, not raw
    // process latency on tiny directories.
    expect(eventFreshnessMs).toBeLessThan(scheduledFullFreshnessMs / 10);

    queryCounter.dispose();
  });
});
