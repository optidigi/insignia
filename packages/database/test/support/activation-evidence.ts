import { createHash } from 'node:crypto';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../../src/client/database.js';

/** Ends a publication as active with synthetic evidence: no release record or Shopify answer stands behind it. */
export async function completeWithSyntheticEvidence(
  database: Kysely<Database>,
  id: { shopId: string; configId: string; operationId: string },
) {
  const digest = createHash('sha256').update(id.operationId).digest('hex');
  await sql`INSERT INTO m5_activation_evidence (shop_id, config_id, operation_id, revision_id, installation_generation,
      operation_sequence, authorization_generation, authorization_epoch, selected_key_id, evidence_digest, evidence)
    SELECT o.shop_id, o.config_id, o.operation_id, o.revision_id, o.installation_generation, o.operation_sequence,
      i.authorization_generation, i.authorization_epoch, k.key_id, ${digest}, jsonb_build_object(
        'version', 'm5-activation-evidence-v3', 'decisionVersion', 3, 'shopId', o.shop_id, 'configId', o.config_id,
        'operationId', o.operation_id, 'revisionId', o.revision_id,
        'installationGeneration', o.installation_generation::text, 'operationSequence', o.operation_sequence::text,
        'authorizationGeneration', i.authorization_generation::text, 'authorizationEpoch', i.authorization_epoch,
        'selectedKeyId', k.key_id, 'revisionHash', ${digest}::text, 'desiredProjectionDigest', ${digest}::text,
        'observedProjectionDigest', ${digest}::text, 'artifactEvidenceDigest', ${digest}::text,
        'functionObservationDigest', ${digest}::text, 'artifactEvidenceRef', 'synthetic',
        'functionObservation', '{}'::jsonb, 'createdAt', 'synthetic', 'projectionObservedAt', 'synthetic')
    FROM publication_operations o
    JOIN installation_generations i ON i.shop_id=o.shop_id AND i.generation=o.installation_generation
    JOIN signing_keys k ON k.shop_id=o.shop_id AND k.installation_generation=o.installation_generation
    WHERE o.shop_id=${id.shopId} AND o.config_id=${id.configId} AND o.operation_id=${id.operationId} LIMIT 1`.execute(
    database,
  );
  await sql`UPDATE m4_publication_progress SET phase='active', version=version+1, activation_evidence=${digest}
    WHERE shop_id=${id.shopId} AND config_id=${id.configId} AND operation_id=${id.operationId}`.execute(database);
}
