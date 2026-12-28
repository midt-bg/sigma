import type { ModelQuotaEnv } from '../model-quota';

type Bucket = NonNullable<ModelQuotaEnv['REPORTS']>;

/**
 * R2 as the model quota uses it: `objects` outlives any client, and of several conditional writes that
 * read the same version one succeeds (checked against the local R2 emulator).
 */
export function memoryBucket(objects = new Map<string, string>()) {
  const etag = (key: string) => objects.get(key); // R2's is a hash of the content
  const bucket = {
    async get(key: string) {
      const value = objects.get(key);
      return value === undefined ? null : { etag: value, text: async () => value };
    },
    async put(
      key: string,
      value: string,
      { onlyIf }: { onlyIf: { etagMatches?: string; etagDoesNotMatch?: string } },
    ) {
      const current = etag(key);
      const allowed =
        onlyIf.etagDoesNotMatch === '*'
          ? current === undefined
          : current !== undefined && current === onlyIf.etagMatches;
      if (!allowed) return null;
      objects.set(key, value);
      return { etag: value };
    },
  };
  return { objects, bucket: bucket as unknown as Bucket };
}
