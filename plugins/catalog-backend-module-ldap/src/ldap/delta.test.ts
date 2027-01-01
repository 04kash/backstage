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

import { DefaultLdapVendor } from './vendors';
import { LdapClient } from './client';
import { rdnValue, readLdapDeltaEntities, sparseEntityForDn } from './delta';

describe('ldap delta helpers', () => {
  it('parses RDN values', () => {
    expect(rdnValue('uid=alice,ou=people,dc=example,dc=org')).toBe('alice');
    expect(rdnValue('cn=engineering,ou=groups,dc=example,dc=org')).toBe(
      'engineering',
    );
  });

  it('builds sparse delete entities', () => {
    expect(
      sparseEntityForDn('uid=alice,ou=people,dc=example,dc=org', 'User'),
    ).toMatchObject({
      kind: 'User',
      metadata: { name: 'alice' },
    });
  });

  it('reads a user DN into an entity using configured filter and attributes', async () => {
    const search = jest.fn().mockResolvedValue({
      searchEntries: [
        {
          dn: 'uid=alice,ou=people,dc=example,dc=org',
          uid: 'alice',
          cn: 'Alice',
          mail: 'alice@example.org',
          entryUUID: 'uuid-1',
          memberOf: ['cn=engineering,ou=groups,dc=example,dc=org'],
        },
      ],
    });
    const client = {
      getVendor: async () => DefaultLdapVendor,
      search,
    } as unknown as LdapClient;

    const { entities, missing } = await readLdapDeltaEntities(
      client,
      'uid=alice,ou=people,dc=example,dc=org',
      {
        users: [
          {
            dn: 'ou=people,dc=example,dc=org',
            options: {
              scope: 'sub',
              filter: '(uid=*)',
              attributes: ['uid', 'cn', 'mail', 'memberOf', 'entryUUID'],
            },
            map: {
              rdn: 'uid',
              name: 'uid',
              displayName: 'cn',
              email: 'mail',
              memberOf: 'memberOf',
            },
          },
        ],
        groups: [],
        kindHint: 'user',
      },
    );

    expect(missing).toBe(false);
    expect(entities).toHaveLength(1);
    expect(entities[0]).toMatchObject({
      kind: 'User',
      metadata: { name: 'alice' },
      spec: { memberOf: ['engineering'] },
    });
    expect(search).toHaveBeenCalledWith(
      'uid=alice,ou=people,dc=example,dc=org',
      expect.objectContaining({
        scope: 'base',
        filter: '(uid=*)',
        attributes: ['uid', 'cn', 'mail', 'memberOf', 'entryUUID'],
      }),
    );
  });

  it('reports missing when the configured filter excludes the entry', async () => {
    const client = {
      getVendor: async () => DefaultLdapVendor,
      search: jest.fn().mockResolvedValue({ searchEntries: [] }),
    } as unknown as LdapClient;

    const { entities, missing } = await readLdapDeltaEntities(
      client,
      'uid=service,ou=people,dc=example,dc=org',
      {
        users: [
          {
            dn: 'ou=people,dc=example,dc=org',
            options: {
              scope: 'sub',
              filter: '(&(uid=*)(!(uid=service)))',
              attributes: ['uid', 'cn'],
            },
            map: {
              rdn: 'uid',
              name: 'uid',
              displayName: 'cn',
              memberOf: 'memberOf',
            },
          },
        ],
        groups: [],
        kindHint: 'user',
      },
    );

    expect(missing).toBe(true);
    expect(entities).toEqual([]);
  });

  it('splits group members into users and nested group children', async () => {
    const search = jest
      .fn()
      .mockResolvedValueOnce({
        searchEntries: [
          {
            dn: 'cn=engineering,ou=groups,dc=example,dc=org',
            cn: 'engineering',
            entryUUID: 'group-1',
            member: [
              'uid=alice,ou=people,dc=example,dc=org',
              'cn=frontend,ou=groups,dc=example,dc=org',
            ],
            memberOf: ['cn=company,ou=groups,dc=example,dc=org'],
          },
        ],
      })
      .mockResolvedValueOnce({
        searchEntries: [
          {
            dn: 'uid=alice,ou=people,dc=example,dc=org',
            uid: 'alice',
            cn: 'Alice',
            entryUUID: 'user-1',
            memberOf: ['cn=engineering,ou=groups,dc=example,dc=org'],
          },
        ],
      });

    const client = {
      getVendor: async () => DefaultLdapVendor,
      search,
    } as unknown as LdapClient;

    const { entities, missing } = await readLdapDeltaEntities(
      client,
      'cn=engineering,ou=groups,dc=example,dc=org',
      {
        users: [
          {
            dn: 'ou=people,dc=example,dc=org',
            options: {
              scope: 'sub',
              filter: '(uid=*)',
              attributes: ['uid', 'cn', 'memberOf', 'entryUUID'],
            },
            map: {
              rdn: 'uid',
              name: 'uid',
              displayName: 'cn',
              memberOf: 'memberOf',
            },
          },
        ],
        groups: [
          {
            dn: 'ou=groups,dc=example,dc=org',
            options: {
              scope: 'sub',
              filter: '(cn=*)',
              attributes: ['cn', 'member', 'memberOf', 'entryUUID'],
            },
            map: {
              rdn: 'cn',
              name: 'cn',
              displayName: 'cn',
              members: 'member',
              memberOf: 'memberOf',
            },
          },
        ],
        kindHint: 'group',
      },
    );

    expect(missing).toBe(false);
    expect(entities).toHaveLength(2);
    expect(entities[0]).toMatchObject({
      kind: 'Group',
      metadata: { name: 'engineering' },
      spec: {
        members: ['alice'],
        children: ['frontend'],
        parent: 'company',
      },
    });
    expect(entities[1]).toMatchObject({
      kind: 'User',
      metadata: { name: 'alice' },
      spec: { memberOf: ['engineering'] },
    });
  });
});
