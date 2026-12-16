import type BucketInfo from '../../../models/BucketInfo';
import type { BucketTag } from '../../../s3middleware/tagging';

/** Tag the ISV assistants set on the buckets they create, naming the application. */
export const BUCKET_TAG_APPLICATION = 'X-Scality-Application';
/** Tag set on Veeam buckets before X-Scality-Application existed. */
export const BUCKET_TAG_LEGACY_VEEAM_APPLICATION = 'X-Scality-Veeam-Application';

export const MAX_APPLICATION_NAME_LENGTH = 64;

/**
 * Returns the application a bucket is tagged with, cut to
 * MAX_APPLICATION_NAME_LENGTH characters, or undefined when it has none.
 */
export function getBucketApplication(tags: BucketTag[] | undefined): string | undefined {
    const valueOf = (key: string) => tags?.find(tag => tag.Key === key)?.Value?.trim();
    const application = valueOf(BUCKET_TAG_APPLICATION) || valueOf(BUCKET_TAG_LEGACY_VEEAM_APPLICATION);
    if (!application) {
        return undefined;
    }
    return Array.from(application).slice(0, MAX_APPLICATION_NAME_LENGTH).join('');
}

/** Counts the buckets tagged with each application. */
export function countBucketsByApplication(bucketInfos: BucketInfo[]): Record<string, number> {
    const counts = new Map<string, number>();
    for (const bucket of bucketInfos) {
        const application = getBucketApplication(bucket.getTags());
        if (application) {
            counts.set(application, (counts.get(application) ?? 0) + 1);
        }
    }
    return Object.fromEntries(counts);
}
