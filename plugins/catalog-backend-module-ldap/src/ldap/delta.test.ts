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

  it('reads a user DN into an entity', async () => {
    const client = {
      getVendor: async () => DefaultLdapVendor,
      search: jest.fn().mockResolvedValue({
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
      }),
    } as unknown as LdapClient;

    const { entities, missing } = await readLdapDeltaEntities(
      client,
      'uid=alice,ou=people,dc=example,dc=org',
      {
        users: [
          {
            dn: 'ou=people,dc=example,dc=org',
            options: { scope: 'sub', filter: '(uid=*)' },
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
  });
});
