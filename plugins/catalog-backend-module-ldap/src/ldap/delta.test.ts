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
import { rdnValue, readLdapDeltaEntry, sparseEntityForIdentity } from './delta';

describe('ldap delta helpers', () => {
  it('parses RDN values', () => {
    expect(rdnValue('uid=alice,ou=people,dc=example,dc=org')).toBe('alice');
  });

  it('builds sparse delete entities with an explicit catalog name', () => {
    expect(
      sparseEntityForIdentity(
        'User',
        'mapped-alice',
        'uid=alice,ou=people,dc=example,dc=org',
      ),
    ).toMatchObject({
      kind: 'User',
      metadata: { name: 'mapped-alice' },
    });
  });

  it('reads a user with configured filter/attributes into a mirror update', async () => {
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

    const result = await readLdapDeltaEntry(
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

    expect(result).toEqual(
      expect.objectContaining({
        missing: false,
        update: expect.objectContaining({
          kind: 'User',
          entity: expect.objectContaining({
            metadata: expect.objectContaining({ name: 'alice' }),
          }),
          userMemberOf: ['cn=engineering,ou=groups,dc=example,dc=org'],
        }),
      }),
    );
  });

  it('reports missing on filter drift', async () => {
    const client = {
      getVendor: async () => DefaultLdapVendor,
      search: jest.fn().mockResolvedValue({ searchEntries: [] }),
    } as unknown as LdapClient;

    const result = await readLdapDeltaEntry(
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

    expect(result).toEqual({ missing: true });
  });
});
