# BucketInfo Model Version History

## Version collision between S3C (dev/7.X) and Zenko (dev/8.X)

- v7 to v11 can mean different features between S3C & Zenko.
- Avoid using model version to check features
    - used by model < v2 (for splitter)
    - used in some tests (v5 and v10)

| Version | S3C (dev/7.X)          | Zenko (dev/8.X)           | Status       |
| ------- | ---------------------- | ------------------------- | ------------ |
| v2 - v6 | ✅                     | ✅                        | ✅ Common    |
| v7      | ObjectLock             | UID                       | ❌ Collision |
| v8      | BucketNotification     | ReadLocationConstraints   | ❌ Collision |
| v9      | SSEConfiguredMasterKey | isNFS                     | ❌ Collision |
| v10     | UID                    | Ingestion                 | ❌ Collision |
| v11     | Tags                   | AzureInfo                 | ❌ Collision |
| v12     | -                      | ObjectLock                | ↪️ Forward   |
| v13     | -                      | BucketNotification        | ↪️ Forward   |
| v14     | -                      | SSEConfiguredMasterKey    | ↪️ Forward   |
| v15     | -                      | Tags                      | ↪️ Forward   |
| v16     | -                      | Capabilities(VeeamSOSApi) | ✅ New       |
| v17     | -                      | QuotaMax                  | ✅ New       |

Model versions are unified across S3C and Zenko starting at v17.

## Model Version 0/1

### Properties

```javascript
this._acl = aclInstance;
this._name = name;
this._owner = owner;
this._ownerDisplayName = ownerDisplayName;
this._creationDate = creationDate;
```

### Usage

No explicit references in the code since mdBucketModelVersion
property not added until Model Version 2

## Model Version 2

### Properties Added

```javascript
this._mdBucketModelVersion = mdBucketModelVersion || 0;
this._transient = transient || false;
this._deleted = deleted || false;
```

### Usage

Used to determine which splitter to use ( < 2 means old splitter)

## Model version 3

### Properties Added

```
this._serverSideEncryption = serverSideEncryption || null;
```

### Usage

Used to store the server bucket encryption info

## Model version 4

### Properties Added

```javascript
this._locationConstraint = LocationConstraint || null;
```

### Usage

Used to store the location constraint of the bucket

## Model version 5

### Properties Added

```javascript
this._websiteConfiguration = websiteConfiguration || null;
this._cors = cors || null;
```

### Usage

Used to store the bucket website configuration info
and to store CORS rules to apply to cross-domain requests

## Model version 6

### Properties Added

```javascript
this._lifecycleConfiguration = lifecycleConfiguration || null;
```

### Usage

Used to store the bucket lifecycle configuration info

## Model version 7

### Properties Added

```javascript
this._uid = uid || uuid();
```

### Usage

Used to set a unique identifier on a bucket

## Model version 8

### Properties Added

```javascript
this._readLocationConstraint = readLocationConstraint || null;
```

### Usage

Used to store default read location of the bucket

## Model version 9

### Properties Added

```javascript
this._isNFS = isNFS || null;
```

### Usage

Used to determine whether the bucket may be accessed through NFS

## Model version 10

### Properties Added

```javascript
this._ingestion = ingestionConfig || null;
```

### Usage

Used to store the ingestion status of a bucket

## Model version 11

### Properties Added

```javascript
this._azureInfo = azureInfo || null;
```

### Usage

Used to store Azure storage account specific information

## Model version 12

### Properties Added

```javascript
this._objectLockEnabled = objectLockEnabled || false;
this._objectLockConfiguration = objectLockConfiguration || null;
```

### Usage

Used to determine whether object lock capabilities are enabled on a bucket and
to store the object lock configuration of the bucket

## Model version 13

### Properties Added

```javascript
this._notificationConfiguration = notificationConfiguration || null;
```

### Usage

Used to store the bucket notification configuration info

## Model version 14

### Properties Added

```javascript
this._serverSideEncryption.configuredMasterKeyId = configuredMasterKeyId || undefined;
```

### Usage

Used to store the users configured KMS key id

## Model version 15

### Properties Added

```javascript
this._tags = tags || null;
```

The Tag Set of a bucket is an array of objects with Key and Value:

```javascript
[
    {
        Key: 'something',
        Value: 'some_data',
    },
];
```

### Usage

Used to store bucket tagging

## Model version 16

### Properties Added

```javascript
this._capabilities = capabilities || undefined;
```

For capacity-enabled buckets, contains the following data:

```javascript
{
    _capabilities: {
        VeeamSOSApi?: {
            SystemInfo?: {
                ProtocolVersion: String,
                ModelName: String,
                ProtocolCapabilities: {
                    CapacityInfo: Boolean,
                    UploadSessions: Boolean,
                    IAMSTS: Boolean,
                },
                APIEndpoints: {
                    IAMEndpoint: String,
                    STSEndpoint: String,
                },
                SystemRecommendations?: {
                    S3ConcurrentTaskLimit: Number,
                    S3MultiObjectDelete: Number,
                    StorageCurrentTasksLimit: Number,
                    KbBlockSize: Number,
                }
                LastModified?: String,
            },
            CapacityInfo?: {
                Capacity: Number,
                Available: Number,
                Used: Number,
                LastModified?: String,
            },
        }
    },
}
```

### Usage

Used to store bucket capabilities

## Model version 17

### Properties Added

```javascript
this._quotaMax = quotaMax || 0;
```

### Usage

Used to store bucket quota

## Model version 18

### Properties Added

```javascript
private _bucketLoggingStatus?: BucketLoggingStatus;
```

### Usage

Used for bucket logging
https://docs.aws.amazon.com/AmazonS3/latest/userguide/ServerLogs.html

## Model version 19

### Properties Added

```javascript
this._rateLimitConfiguration = rateLimitConfiguration;
```

### Usage

Used to store the bucket rate limit configuration

## Model version 20

### Properties Added

```javascript
this._pullReplicationSources = pullReplicationSources;
this._pullReplicationSinks = pullReplicationSinks;
```

Both are optional, and set by the Disaster Recovery bootstrap only, never
through the S3 API:

```javascript
{
    // on a source bucket (production site): the sink sites reading from it, keyed by their identifier
    pullReplicationSources: {
        '<identifier>': {},
    },
    // on a sink bucket (DR site): the source site writing to it, keyed by its
    // identifier (the map could hold several, but drctl only writes one)
    pullReplicationSinks: {
        '<identifier>': {},
    },
}
```

### Usage

Used to lock the versioning and object-lock settings of the buckets replicated
by pull replication
