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

export interface Config {
  /**
   * Configuration for the OpenLDAP accesslog events module (PoC).
   */
  events?: {
    modules?: {
      /**
       * @visibility backend
       */
      ldapOpenldap?: {
        /**
         * LDAP provider id that catalog consumers should match.
         * @visibility backend
         */
        providerId: string;
        /**
         * LDAP URL, e.g. ldap://localhost:389
         * @visibility backend
         */
        target: string;
        /**
         * Bind credentials used to read cn=accesslog and optionally the DIT.
         * @visibility backend
         */
        bind: {
          /**
           * @visibility backend
           */
          dn: string;
          /**
           * @visibility secret
           */
          secret: string;
        };
        /**
         * Accesslog search base. Defaults to cn=accesslog.
         * @visibility backend
         */
        accesslogDn?: string;
        /**
         * Optional user search-base suffixes used to classify change DNs.
         * @visibility backend
         */
        userBaseDns?: string[];
        /**
         * Optional group search-base suffixes used to classify change DNs.
         * @visibility backend
         */
        groupBaseDns?: string[];
        /**
         * How often to poll the accesslog.
         * @visibility backend
         */
        schedule?: {
          /**
           * @visibility backend
           */
          frequency?: string | { minutes?: number; seconds?: number };
          /**
           * @visibility backend
           */
          timeout?: string | { minutes?: number; seconds?: number };
        };
      };
    };
  };
}
