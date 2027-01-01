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

import { mockServices } from '@backstage/backend-test-utils';
import { ConfigReader } from '@backstage/config';
import { Attribute, Change, Client } from 'ldapts';
import { LDAP_CHANGE_TOPIC, LdapChangeEvent } from '../types';
import { OpenLdapAccesslogEventPublisher } from './OpenLdapAccesslogEventPublisher';

const LDAP_URL = process.env.LDAP_POC_URL ?? 'ldap://127.0.0.1:1389';
const BIND_DN = 'cn=admin,dc=example,dc=org';
const BIND_SECRET = 'admin';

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

describe('OpenLDAP accesslog PoC integration', () => {
  it('publishes a change hint after a live LDAP modify', async () => {
    if (!(await ldapAvailable())) {
      throw new Error(
        `OpenLDAP PoC is not reachable at ${LDAP_URL}. Start the docker compose harness first.`,
      );
    }

    const published: Array<{ topic: string; eventPayload: LdapChangeEvent }> =
      [];
    const events = {
      publish: async (params: {
        topic: string;
        eventPayload: LdapChangeEvent;
      }) => {
        published.push(params);
      },
      subscribe: jest.fn(),
    };

    const [publisher] = OpenLdapAccesslogEventPublisher.fromConfig({
      config: new ConfigReader({
        events: {
          modules: {
            ldapOpenldap: {
              providerId: 'default',
              target: LDAP_URL,
              bind: { dn: BIND_DN, secret: BIND_SECRET },
              accesslogDn: 'cn=accesslog',
              userBaseDns: ['ou=people,dc=example,dc=org'],
              groupBaseDns: ['ou=groups,dc=example,dc=org'],
              schedule: {
                frequency: { seconds: 5 },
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

    // Bootstrap cursor past existing history.
    await publisher.pollOnce();
    expect(published).toHaveLength(0);

    const stamp = Date.now().toString();
    const client = new Client({ url: LDAP_URL });
    await client.bind(BIND_DN, BIND_SECRET);
    await client.modify(
      'uid=alice,ou=people,dc=example,dc=org',
      new Change({
        operation: 'replace',
        modification: new Attribute({
          type: 'cn',
          values: [`Alice PoC ${stamp}`],
        }),
      }),
    );
    await client.unbind();

    const count = await publisher.pollOnce();
    expect(count).toBeGreaterThanOrEqual(1);

    const aliceEvents = published.filter(
      e =>
        e.topic === LDAP_CHANGE_TOPIC &&
        e.eventPayload.dn === 'uid=alice,ou=people,dc=example,dc=org' &&
        e.eventPayload.operation === 'modify',
    );
    expect(aliceEvents.length).toBeGreaterThanOrEqual(1);
    expect(aliceEvents[0].eventPayload).toMatchObject({
      providerId: 'default',
      objectClass: 'user',
      operation: 'modify',
    });
  });

  it('publishes a rename hint after a live LDAP modrdn', async () => {
    if (!(await ldapAvailable())) {
      throw new Error(
        `OpenLDAP PoC is not reachable at ${LDAP_URL}. Start the docker compose harness first.`,
      );
    }

    const published: Array<{ topic: string; eventPayload: LdapChangeEvent }> =
      [];
    const events = {
      publish: async (params: {
        topic: string;
        eventPayload: LdapChangeEvent;
      }) => {
        published.push(params);
      },
      subscribe: jest.fn(),
    };

    const [publisher] = OpenLdapAccesslogEventPublisher.fromConfig({
      config: new ConfigReader({
        events: {
          modules: {
            ldapOpenldap: {
              providerId: 'default',
              target: LDAP_URL,
              bind: { dn: BIND_DN, secret: BIND_SECRET },
              accesslogDn: 'cn=accesslog',
              userBaseDns: ['ou=people,dc=example,dc=org'],
              groupBaseDns: ['ou=groups,dc=example,dc=org'],
              schedule: {
                frequency: { seconds: 5 },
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

    await publisher.pollOnce();

    const oldDn = 'uid=bob,ou=people,dc=example,dc=org';
    const newRdn = 'uid=bob.renamed';
    const newDn = 'uid=bob.renamed,ou=people,dc=example,dc=org';

    const client = new Client({ url: LDAP_URL });
    await client.bind(BIND_DN, BIND_SECRET);
    try {
      await client.modifyDN(oldDn, newRdn);

      let found: LdapChangeEvent | undefined;
      for (let attempt = 0; attempt < 20 && !found; attempt++) {
        await publisher.pollOnce();
        found = published
          .map(e => e.eventPayload)
          .find(
            e =>
              e.operation === 'rename' &&
              e.dn === newDn &&
              e.previousDn === oldDn,
          );
        if (!found) {
          await new Promise(r => setTimeout(r, 50));
        }
      }

      expect(found).toMatchObject({
        operation: 'rename',
        providerId: 'default',
        dn: newDn,
        previousDn: oldDn,
        objectClass: 'user',
      });
    } finally {
      try {
        await client.modifyDN(newDn, 'uid=bob');
      } catch {
        // Best-effort restore for later tests.
      }
      await client.unbind();
    }
  });
});
