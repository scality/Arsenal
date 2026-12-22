// Names of the S3 actions that the action maps do not hold, with the kind of
// resource each applies to, from the AWS Service Authorization Reference for
// Amazon S3 (https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazons3.html,
// read on 2026-12-21). They are used only to check a bucket policy at
// PutBucketPolicy: the policy evaluator keeps using the action maps.

// Actions on a bucket (resource type "bucket")
export const awsBucketLevelActions: string[] = [
    's3:AllowVendedLogDeliveryForResource',
    's3:CreateBucketMetadataTableConfiguration',
    's3:DeleteBucketMetadataTableConfiguration',
    's3:GetAccelerateConfiguration',
    's3:GetAnalyticsConfiguration',
    's3:GetBucketAbac',
    's3:GetBucketDefaultStorageClass',
    's3:GetBucketMetadataTableConfiguration',
    's3:GetBucketOwnershipControls',
    's3:GetBucketPolicyStatus',
    's3:GetBucketPublicAccessBlock',
    's3:GetBucketRequestPayment',
    's3:GetIntelligentTieringConfiguration',
    's3:GetInventoryConfiguration',
    's3:GetMetricsConfiguration',
    's3:ListTagsForResource',
    's3:PauseReplication',
    's3:PutAccelerateConfiguration',
    's3:PutAnalyticsConfiguration',
    's3:PutBucketAbac',
    's3:PutBucketDefaultStorageClass',
    's3:PutBucketOwnershipControls',
    's3:PutBucketPublicAccessBlock',
    's3:PutBucketRequestPayment',
    's3:PutIntelligentTieringConfiguration',
    's3:PutInventoryConfiguration',
    's3:PutMetricsConfiguration',
    's3:TagResource',
    's3:UntagResource',
    's3:UpdateBucketMetadataAnnotationTableConfiguration',
    's3:UpdateBucketMetadataInventoryTableConfiguration',
    's3:UpdateBucketMetadataJournalTableConfiguration',
];

// Actions on objects (resource type "object")
export const awsObjectLevelActions: string[] = [
    's3:DeleteObjectAnnotation',
    's3:DeleteObjectVersionAnnotation',
    's3:GetIncompleteUpload',
    's3:GetObjectAnnotation',
    's3:GetObjectTorrent',
    's3:GetObjectVersionAnnotation',
    's3:GetObjectVersionAnnotationForReplication',
    's3:GetObjectVersionForReplication',
    's3:GetObjectVersionTorrent',
    's3:InitiateReplication',
    's3:ListObjectAnnotations',
    's3:ListObjectVersionAnnotations',
    's3:ObjectOwnerOverrideToBucketOwner',
    's3:PutObjectAnnotation',
    's3:PutObjectVersionAnnotation',
    's3:ReplicateDelete',
    's3:ReplicateObjectAnnotation',
    's3:ReplicateTags',
    's3:UpdateObjectEncryption',
];

// Actions the action maps hold that a bucket policy cannot grant.
export const unsupportedPolicyActions: string[] = ['s3:CreateBucket'];
