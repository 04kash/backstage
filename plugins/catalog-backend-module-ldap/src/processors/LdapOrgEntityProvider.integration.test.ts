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

import { LoggerService } from '@backstage/backend-plugin-api';
import { ConfigReader } from '@backstage/config';
import { Attribute, Change, Client } from 'ldapts';
import { LdapOrgEntityProvider } from './LdapOrgEntityProvider';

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

describe('LdapOrgEntityProvider live OpenLDAP PoC', () => {
  it('applies a delta from a live change hint', async () => {
    if (!(await ldapAvailable())) {
      throw new Error(
        `OpenLDAP PoC is not reachable at ${LDAP_URL}. Start the docker compose harness first.`,
      );
    }

    const stamp = Date.now().toString();
    const client = new Client({ url: LDAP_URL });
    await client.bind(BIND_DN, BIND_SECRET);
    await client.modify(
      'uid=bob,ou=people,dc=example,dc=org',
      new Change({
        operation: 'replace',
        modification: new Attribute({
          type: 'cn',
          values: [`Bob PoC ${stamp}`],
        }),
      }),
    );
    await client.unbind();

    const connection = {
      applyMutation: jest.fn(),
      refresh: jest.fn(),
    };
    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn().mockReturnThis(),
    } as unknown as LoggerService;

    const [provider] = LdapOrgEntityProvider.fromConfig(
      new ConfigReader({
        catalog: {
          providers: {
            ldapOrg: {
              default: {
                target: LDAP_URL,
                bind: { dn: BIND_DN, secret: BIND_SECRET },
                users: {
                  dn: 'ou=people,dc=example,dc=org',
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
                  dn: 'ou=groups,dc=example,dc=org',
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
      }),
      {
        logger,
        schedule: 'manual',
      },
    );

    await provider.connect(connection);
    await provider.onEvent({
      topic: 'ldap.change',
      eventPayload: {
        operation: 'modify',
        providerId: 'default',
        dn: 'uid=bob,ou=people,dc=example,dc=org',
        objectClass: 'user',
      },
    });

    expect(connection.applyMutation).toHaveBeenCalledWith({
      type: 'delta',
      added: [
        expect.objectContaining({
          locationKey: 'ldap-org-provider:default',
          entity: expect.objectContaining({
            kind: 'User',
            metadata: expect.objectContaining({ name: 'bob' }),
            spec: expect.objectContaining({
              profile: expect.objectContaining({
                displayName: `Bob PoC ${stamp}`,
              }),
            }),
          }),
        }),
      ],
      removed: [],
    });
  });

  it('applies rename and filter-miss deltas against live OpenLDAP', async () => {
    if (!(await ldapAvailable())) {
      throw new Error(
        `OpenLDAP PoC is not reachable at ${LDAP_URL}. Start the docker compose harness first.`,
      );
    }

    const oldDn = 'uid=bob,ou=people,dc=example,dc=org';
    const newRdn = 'uid=bob.renamed';
    const newDn = 'uid=bob.renamed,ou=people,dc=example,dc=org';

    const client = new Client({ url: LDAP_URL });
    await client.bind(BIND_DN, BIND_SECRET);

    const connection = {
      applyMutation: jest.fn(),
      refresh: jest.fn(),
    };
    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn().mockReturnThis(),
    } as unknown as LoggerService;

    const providerConfig = new ConfigReader({
      catalog: {
        providers: {
          ldapOrg: {
            default: {
              target: LDAP_URL,
              bind: { dn: BIND_DN, secret: BIND_SECRET },
              users: {
                dn: 'ou=people,dc=example,dc=org',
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
                dn: 'ou=groups,dc=example,dc=org',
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

    try {
      await client.modifyDN(oldDn, newRdn);

      const [provider] = LdapOrgEntityProvider.fromConfig(providerConfig, {
        logger,
        schedule: 'manual',
      });
      await provider.connect(connection);
      await provider.onEvent({
        topic: 'ldap.change',
        eventPayload: {
          operation: 'rename',
          providerId: 'default',
          dn: newDn,
          previousDn: oldDn,
          objectClass: 'user',
        },
      });

      expect(connection.applyMutation).toHaveBeenCalledWith({
        type: 'delta',
        added: [
          expect.objectContaining({
            entity: expect.objectContaining({
              kind: 'User',
              metadata: expect.objectContaining({ name: 'bob.renamed' }),
            }),
          }),
        ],
        removed: [
          expect.objectContaining({
            entity: expect.objectContaining({
              kind: 'User',
              metadata: expect.objectContaining({ name: 'bob' }),
            }),
          }),
        ],
      });

      // Filter-miss: entry exists but is excluded by the provider filter.
      const [strictProvider] = LdapOrgEntityProvider.fromConfig(
        new ConfigReader({
          catalog: {
            providers: {
              ldapOrg: {
                default: {
                  target: LDAP_URL,
                  bind: { dn: BIND_DN, secret: BIND_SECRET },
                  users: {
                    dn: 'ou=people,dc=example,dc=org',
                    options: {
                      filter: '(&(uid=*)(!(uid=bob.renamed)))',
                      scope: 'sub',
                    },
                    map: {
                      rdn: 'uid',
                      name: 'uid',
                      displayName: 'cn',
                      email: 'mail',
                      memberOf: 'memberOf',
                    },
                  },
                  groups: {
                    dn: 'ou=groups,dc=example,dc=org',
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
        }),
        {
          logger,
          schedule: 'manual',
        },
      );
      const strictConnection = {
        applyMutation: jest.fn(),
        refresh: jest.fn(),
      };
      await strictProvider.connect(strictConnection);
      await strictProvider.onEvent({
        topic: 'ldap.change',
        eventPayload: {
          operation: 'modify',
          providerId: 'default',
          dn: newDn,
          objectClass: 'user',
        },
      });

      expect(strictConnection.applyMutation).toHaveBeenCalledWith({
        type: 'delta',
        added: [],
        removed: [
          expect.objectContaining({
            entity: expect.objectContaining({
              kind: 'User',
              metadata: expect.objectContaining({ name: 'bob.renamed' }),
            }),
          }),
        ],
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
