import { label } from './rotation.mjs';
import { negotiate } from './capabilities.mjs';

// Trusted caller provides authenticated tenant, policy and a current enrolment.
export function requestBytes(id, tenant, revision, payload) {
  if (!Buffer.isBuffer(payload) || !Number.isSafeInteger(revision) || revision < 1) throw Error('invalid request');
  return Buffer.from(JSON.stringify(['rap.tenant.1', label(tenant), revision,
    id.network, id.agent, id.epoch, payload.toString('base64')]));
}

export function permitted(tenant, policy, id, offer, payload, proof, now) {
  try {
    if (policy.tenant !== tenant || policy.agent !== id.agent || policy.network !== id.network ||
        !Array.isArray(policy.allowed) || !policy.allowed.every(x => ['ed25519', 'ml-dsa-44'].includes(x))) return false;
    const scheme = negotiate(id, offer, policy.allowed, now);
    return !!scheme && scheme === proof.scheme &&
      id.active(requestBytes(id, tenant, policy.revision, payload), proof);
  } catch {
    return false;
  }
}
