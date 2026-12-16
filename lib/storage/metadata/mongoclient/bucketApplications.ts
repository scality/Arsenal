import type BucketInfo from '../../../models/BucketInfo';
import type { BucketTag } from '../../../s3middleware/tagging';

/** Tag the ISV assistants set on the buckets they create, naming the application. */
export const BUCKET_TAG_APPLICATION = 'X-Scality-Application';
/** Tag set on Veeam buckets before X-Scality-Application existed. */
export const BUCKET_TAG_LEGACY_VEEAM_APPLICATION = 'X-Scality-Veeam-Application';

export const MAX_APPLICATION_NAME_LENGTH = 64;
export const MAX_APPLICATIONS = 50;
/** Counts the buckets of every application beyond the MAX_APPLICATIONS most used. */
export const OTHER_APPLICATIONS = 'other';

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

/**
 * Counts the buckets tagged with each application. Only the MAX_APPLICATIONS
 * applications with the most buckets keep their own entry; the others are
 * summed under OTHER_APPLICATIONS, so the result stays small whatever the tags.
 */
export function countBucketsByApplication(bucketInfos: BucketInfo[]): Record<string, number> {
    const counts = new Map<string, number>();
    for (const bucket of bucketInfos) {
        const application = getBucketApplication(bucket.getTags());
        if (application) {
            counts.set(application, (counts.get(application) ?? 0) + 1);
        }
    }

    const sorted = [...counts].sort(
        ([nameA, countA], [nameB, countB]) => countB - countA || nameA.localeCompare(nameB),
    );
    const result = new Map<string, number>();
    sorted.forEach(([name, count], index) => {
        const key = index < MAX_APPLICATIONS ? name : OTHER_APPLICATIONS;
        result.set(key, (result.get(key) ?? 0) + count);
    });
    return Object.fromEntries(result);
}
