import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ProviderConfiguration, ProviderConfigurationList, ProviderFields,
} from '../../../contracts/model-configuration.ts';
import { qianwenBaseUrl, qianwenCredentialRef } from '../../../contracts/model-configuration.ts';
import { parseProviderRemoveRequest, parseProviderSaveRequest, ProviderError, resolveProviderCredential } from './provider-input.ts';

interface ProviderRow {
  id: string;
  revision: number;
  configuration_json: string;
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function createProviderStore(db: DatabaseSync, readQianwenCredential: () => string | undefined = () => undefined) {
  db.exec(readFileSync(new URL('../../db/migrations/005-model-providers.sql', import.meta.url), 'utf8'));
  const selectAll = db.prepare('SELECT id, revision, configuration_json FROM model_providers ORDER BY rowid');
  const selectOne = db.prepare('SELECT id, revision, configuration_json FROM model_providers WHERE id = ?');
  const insert = db.prepare('INSERT INTO model_providers (id, revision, configuration_json) VALUES (?, ?, ?)');
  const update = db.prepare('UPDATE model_providers SET revision = ?, configuration_json = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM model_providers WHERE id = ?');

  function toConfiguration(row: ProviderRow): ProviderConfiguration {
    const configuration = JSON.parse(row.configuration_json) as ProviderFields;
    const ref = configuration.credentialRef;
    const credential = ref === qianwenCredentialRef
      ? configuration.baseUrl === qianwenBaseUrl && Boolean(readQianwenCredential())
      : Boolean(resolveProviderCredential(ref));
    const credentialStatus = ref === null ? 'none' : credential ? 'available' : 'missing';
    return { ...configuration, id: row.id, revision: row.revision, credentialStatus };
  }

  return {
    list(): ProviderConfigurationList {
      const providers = (selectAll.all() as unknown as ProviderRow[]).map(toConfiguration);
      return {
        status: providers.length > 0 ? 'configured' : 'unconfigured', providers,
        ...(readQianwenCredential() ? { qianwenCredentialAvailable: true } : {}),
      };
    },

    get(id: string): ProviderConfiguration | undefined {
      const row = selectOne.get(id) as ProviderRow | undefined;
      return row ? toConfiguration(row) : undefined;
    },

    remove(id: string, raw: unknown, assertDeletable?: (id: string) => void) {
      const expectedRevision = parseProviderRemoveRequest(raw);
      return transaction(db, () => {
        const current = selectOne.get(id) as ProviderRow | undefined;
        if (!current) throw new ProviderError(404, 'NOT_FOUND', '这项模型配置已不存在，请刷新页面。');
        if (current.revision !== expectedRevision) {
          throw new ProviderError(409, 'REVISION_CONFLICT', '模型配置已变更，请刷新后重新编辑。');
        }
        assertDeletable?.(id);
        remove.run(id);
        return { deleted: true } as const;
      });
    },

    save(id: string, raw: unknown): ProviderConfiguration {
      const { expectedRevision, configuration } = parseProviderSaveRequest(raw);
      const configurationJson = JSON.stringify(configuration);
      return transaction(db, () => {
        const current = selectOne.get(id) as ProviderRow | undefined;
        if (!current) {
          if (expectedRevision !== null) throw new ProviderError(404, 'NOT_FOUND', '这项模型配置已不存在，请刷新页面。');
          insert.run(id, 1, configurationJson);
          return toConfiguration({ id, revision: 1, configuration_json: configurationJson });
        }
        if (current.configuration_json === configurationJson &&
            (expectedRevision === null || expectedRevision <= current.revision)) return toConfiguration(current);
        if (expectedRevision !== current.revision) {
          throw new ProviderError(409, 'REVISION_CONFLICT', '模型配置已变更，请刷新后重新编辑。');
        }
        const revision = current.revision + 1;
        update.run(revision, configurationJson, id);
        return toConfiguration({ id, revision, configuration_json: configurationJson });
      });
    },
  };
}
