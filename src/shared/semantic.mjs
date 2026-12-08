// Minimal delivery receipt helpers adapted from xmanrui/dsh-im (MIT).

const artifactPromises = new WeakMap();

export function trackOutboundArtifactProviderPromise(file, promise) {
  if (!file || typeof file !== 'object' || !promise) return;
  let set = artifactPromises.get(file);
  if (!set) {
    set = new Set();
    artifactPromises.set(file, set);
  }
  set.add(promise);
}

export function createDeliveryReceipt({
  deliveryId,
  presentation,
  providerMessageIds = [],
  artifacts = [],
} = {}) {
  return Object.freeze({
    deliveryId: String(deliveryId ?? ''),
    presentation: String(presentation ?? ''),
    providerMessageIds: Object.freeze([...providerMessageIds]),
    artifacts: Object.freeze(artifacts.map((item) => Object.freeze({ ...item }))),
  });
}
