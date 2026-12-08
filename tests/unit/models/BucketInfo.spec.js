const assert = require('assert');
const BucketInfo = require('../../../lib/models/BucketInfo').default;
const { WebsiteConfiguration } = require('../../../lib/models/WebsiteConfiguration');
const { VeeamCapacityInfo } = require('../../../lib/models/Veeam');
const BucketLoggingStatus = require('../../../lib/models/BucketLoggingStatus').default;

// create variables to populate dummyBucket
const bucketName = 'nameOfBucket';
const owner = 'canonicalID';
const ownerDisplayName = 'bucketOwner';
const emptyAcl = {
    Canned: 'private',
    FULL_CONTROL: [],
    WRITE: [],
    WRITE_ACP: [],
    READ: [],
    READ_ACP: [],
};

const filledAcl = {
    Canned: '',
    FULL_CONTROL: ['someOtherAccount'],
    WRITE: [],
    WRITE_ACP: ['yetAnotherAccount'],
    READ: [],
    READ_ACP: ['thisaccount'],
};

const acl = { undefined, emptyAcl, filledAcl };

const testDate = new Date().toJSON();

const testVersioningConfiguration = { Status: 'Enabled' };

const testWebsiteConfiguration = new WebsiteConfiguration({
    indexDocument: 'index.html',
    errorDocument: 'error.html',
    routingRules: [
        {
            redirect: {
                httpRedirectCode: '301',
                hostName: 'www.example.com',
                replaceKeyPrefixWith: '/documents',
            },
            condition: {
                httpErrorCodeReturnedEquals: 400,
                keyPrefixEquals: '/docs',
            },
        },
        {
            redirect: {
                protocol: 'http',
                replaceKeyWith: 'error.html',
            },
            condition: {
                keyPrefixEquals: 'ExamplePage.html',
            },
        },
    ],
});

const testLocationConstraint = 'us-west-1';
const testReadLocationConstraint = 'us-west-2';
const testLocationConstraintIngest = 'us-west-3:ingest';

const testCorsConfiguration = [
    {
        id: 'test',
        allowedMethods: ['PUT', 'POST', 'DELETE'],
        allowedOrigins: ['http://www.example.com'],
        allowedHeaders: ['*'],
        maxAgeSeconds: 3000,
        exposeHeaders: ['x-amz-server-side-encryption'],
    },
    { allowedMethods: ['GET'], allowedOrigins: ['*'], allowedHeaders: ['*'], maxAgeSeconds: 3000 },
];

const testReplicationConfiguration = {
    role: 'STRING_VALUE',
    destination: 'STRING_VALUE',
    rules: [
        {
            storageClass: 'STANDARD',
            prefix: 'STRING_VALUE',
            enabled: true,
            id: 'STRING_VALUE',
        },
    ],
};

const testLifecycleConfiguration = {
    rules: [
        {
            ruleID: 'STRING_VALUE',
            ruleStatus: 'Enabled',
            filter: {
                rulePrefix: 'STRING_VALUE',
                tag: [
                    {
                        key: 'STRING_VALUE',
                        val: 'STRING_VALUE',
                    },
                    {
                        key: 'STRING_VALUE',
                        val: 'STRING_VALUE',
                    },
                ],
            },
            actions: [
                {
                    actionName: 'Expiration',
                    days: 5,
                    date: '2016-01-01T00:00:00.000Z',
                    deleteMarker: 'true',
                },
            ],
        },
    ],
};

const testIngestionConfiguration = { status: 'enabled' };
const testUid = '99ae3446-7082-4c17-ac97-52965dc004ec';
const testAzureInfo = {
    sku: 'skuname',
    accessTier: 'accessTierName',
    kind: 'kindName',
    systemKeys: ['key1', 'key2'],
    tenantKeys: ['key1', 'key2'],
    subscriptionId: 'subscriptionIdName',
    resourceGroup: 'resourceGroupName',
    deleteRetentionPolicy: { enabled: true, days: 14 },
    managementPolicies: [],
    httpsOnly: false,
    tags: { foo: 'bar' },
    networkACL: [],
    cname: 'www.example.com',
    azureFilesAADIntegration: false,
    hnsEnabled: false,
};

const testBucketPolicy = {
    Version: '2012-10-17',
    Statement: [
        {
            Effect: 'Allow',
            Principal: '*',
            Resource: 'arn:aws:s3:::examplebucket',
            Action: 's3:*',
        },
    ],
};

const testobjectLockEnabled = false;

const testObjectLockConfiguration = {
    rule: {
        mode: 'GOVERNANCE',
        days: 1,
    },
};

const testNotificationConfiguration = {
    queueConfig: [
        {
            events: ['s3:ObjectCreated:*'],
            queueArn: 'arn:scality:bucketnotif:::target1',
            filterRules: [
                {
                    name: 'prefix',
                    value: 'logs/',
                },
                {
                    name: 'suffix',
                    value: '.log',
                },
            ],
            id: 'test-queue-config-1',
        },
        {
            events: ['s3:ObjectRemoved:Delete', 's3:ObjectCreated:Copy'],
            queueArn: 'arn:scality:bucketnotif:::target2',
            id: 'test-queue-config-2',
        },
    ],
};

const testBucketTagging = [
    {
        Key: 'testKey1',
        Value: 'testValue1',
    },
    {
        Key: 'testKey2',
        Value: 'testValue2',
    },
    {
        Key: 'testKey3',
        Value: 'testValue3',
    },
];

const testBucketCapabilities = {
    VeeamSOSApi: {
        SystemInfo: {
            ProtocolVersion: '"1.0"',
            ModelName: 'ARTESCA',
            ProtocolCapabilities: {
                CapacityInfo: true,
                UploadSessions: false,
                IAMSTS: false,
            },
            APIEndpoints: {
                IAMEndpoint: '',
                STSEndpoint: '',
            },
            SystemRecommendations: {
                S3ConcurrentTaskLimit: 64,
                S3MultiObjectDelete: 1000,
                StorageCurrentTasksLimit: 0,
                KbBlockSize: 1024,
            },
        },
        CapacityInfo: {
            Capacity: 1n,
            Available: 1n,
            Used: 0n,
            LastModified: '2021-09-29T14:00:00.000Z',
        },
    },
};

const testBucketQuota = 100000n;

const testBucketLoggingStatus = new BucketLoggingStatus({
    TargetBucket: 'target-bucket',
    TargetPrefix: 'logs/',
});

// create a dummy bucket to test getters and setters
Object.keys(acl).forEach(aclObj =>
    describe(`different acl configurations : ${aclObj}`, () => {
        const dummyBucket = new BucketInfo(
            bucketName,
            owner,
            ownerDisplayName,
            testDate,
            BucketInfo.currentModelVersion(),
            acl[aclObj],
            false,
            false,
            {
                cryptoScheme: 1,
                algorithm: 'sha1',
                masterKeyId: 'somekey',
                mandatory: true,
            },
            testVersioningConfiguration,
            testLocationConstraint,
            testWebsiteConfiguration,
            testCorsConfiguration,
            testReplicationConfiguration,
            testLifecycleConfiguration,
            testBucketPolicy,
            testUid,
            undefined,
            true,
            undefined,
            testAzureInfo,
            testobjectLockEnabled,
            testObjectLockConfiguration,
            testNotificationConfiguration,
            testBucketTagging,
            testBucketCapabilities,
            testBucketQuota,
            testBucketLoggingStatus,
        );

        describe('serialize/deSerialize on BucketInfo class', () => {
            const serialized = dummyBucket.serialize();
            it('should serialize', done => {
                assert.strictEqual(typeof serialized, 'string');
                const bucketInfos = {
                    acl: dummyBucket._acl,
                    name: dummyBucket._name,
                    owner: dummyBucket._owner,
                    ownerDisplayName: dummyBucket._ownerDisplayName,
                    creationDate: dummyBucket._creationDate,
                    mdBucketModelVersion: dummyBucket._mdBucketModelVersion,
                    transient: dummyBucket._transient,
                    deleted: dummyBucket._deleted,
                    serverSideEncryption: dummyBucket._serverSideEncryption,
                    versioningConfiguration: dummyBucket._versioningConfiguration,
                    locationConstraint: dummyBucket._locationConstraint,
                    readLocationConstraint: dummyBucket._readLocationConstraint,
                    websiteConfiguration: dummyBucket._websiteConfiguration.getConfig(),
                    cors: dummyBucket._cors,
                    replicationConfiguration: dummyBucket._replicationConfiguration,
                    lifecycleConfiguration: dummyBucket._lifecycleConfiguration,
                    bucketPolicy: dummyBucket._bucketPolicy,
                    uid: dummyBucket._uid,
                    isNFS: dummyBucket._isNFS,
                    ingestion: dummyBucket._ingestion,
                    azureInfo: dummyBucket._azureInfo,
                    objectLockEnabled: dummyBucket._objectLockEnabled,
                    objectLockConfiguration: dummyBucket._objectLockConfiguration,
                    notificationConfiguration: dummyBucket._notificationConfiguration,
                    tags: dummyBucket._tags,
                    capabilities: dummyBucket._capabilities
                        ? {
                              ...dummyBucket._capabilities,
                              VeeamSOSApi: dummyBucket._capabilities.VeeamSOSApi
                                  ? {
                                        ...dummyBucket._capabilities.VeeamSOSApi,
                                        CapacityInfo: VeeamCapacityInfo.serialize(
                                            dummyBucket._capabilities.VeeamSOSApi.CapacityInfo,
                                        ),
                                    }
                                  : undefined,
                          }
                        : undefined,
                    quotaMax: dummyBucket._quotaMax.toString(),
                    bucketLoggingStatus: dummyBucket._bucketLoggingStatus,
                };
                assert.strictEqual(serialized, JSON.stringify(bucketInfos));
                done();
            });

            it('should deSerialize into an instance of BucketInfo', done => {
                const serialized = dummyBucket.serialize();
                const deSerialized = BucketInfo.deSerialize(serialized);
                assert.strictEqual(typeof deSerialized, 'object');
                assert(deSerialized instanceof BucketInfo);
                assert.deepStrictEqual(deSerialized, dummyBucket);
                done();
            });
        });

        describe('fromObj on BucketInfo class', () => {
            it('should create BucketInfo instance from fromObj', done => {
                const dataObj = {
                    _acl: dummyBucket._acl,
                    _name: dummyBucket._name,
                    _owner: dummyBucket._owner,
                    _ownerDisplayName: dummyBucket._ownerDisplayName,
                    _creationDate: dummyBucket._creationDate,
                    _mdBucketModelVersion: dummyBucket._mdBucketModelVersion,
                    _transient: dummyBucket._transient,
                    _deleted: dummyBucket._deleted,
                    _serverSideEncryption: dummyBucket._serverSideEncryption,
                    _versioningConfiguration: dummyBucket._versioningConfiguration,
                    _locationConstraint: dummyBucket._locationConstraint,
                    _readLocationConstraint: dummyBucket._readLocationConstraint,
                    _websiteConfiguration: testWebsiteConfiguration,
                    _cors: dummyBucket._cors,
                    _replicationConfiguration: dummyBucket._replicationConfiguration,
                    _lifecycleConfiguration: dummyBucket._lifecycleConfiguration,
                    _bucketPolicy: dummyBucket._bucketPolicy,
                    _uid: dummyBucket._uid,
                    _isNFS: dummyBucket._isNFS,
                    _ingestion: dummyBucket._ingestion,
                    _azureInfo: dummyBucket._azureInfo,
                    _objectLockEnabled: dummyBucket._objectLockEnabled,
                    _objectLockConfiguration: dummyBucket._objectLockConfiguration,
                    _notificationConfiguration: dummyBucket._notificationConfiguration,
                    _tags: dummyBucket._tags,
                    _capabilities: dummyBucket._capabilities,
                    _quotaMax: dummyBucket._quotaMax,
                    _bucketLoggingStatus: dummyBucket._bucketLoggingStatus,
                };
                const fromObj = BucketInfo.fromObj(dataObj);
                assert(fromObj instanceof BucketInfo);
                assert.deepStrictEqual(fromObj, dummyBucket);
                done();
            });
        });

        describe('constructor', () => {
            it('this should have the right BucketInfo types (uid)', () => {
                assert.strictEqual(typeof dummyBucket.getName(), 'string');
                assert.strictEqual(typeof dummyBucket.getOwner(), 'string');
                assert.strictEqual(typeof dummyBucket.getOwnerDisplayName(), 'string');
                assert.strictEqual(typeof dummyBucket.getCreationDate(), 'string');
                assert.strictEqual(typeof dummyBucket.getUid(), 'string');
            });
            it('this should have the right BucketInfo types (object lock)', () => {
                assert.strictEqual(typeof dummyBucket.getName(), 'string');
                assert.strictEqual(typeof dummyBucket.getOwner(), 'string');
                assert.strictEqual(typeof dummyBucket.getOwnerDisplayName(), 'string');
                assert.strictEqual(typeof dummyBucket.getCreationDate(), 'string');
                assert.strictEqual(typeof dummyBucket.isObjectLockEnabled(), 'boolean');
            });
            it("this should have the right acl's types", () => {
                assert.strictEqual(typeof dummyBucket.getAcl(), 'object');
                assert.strictEqual(typeof dummyBucket.getAcl().Canned, 'string');
                assert(Array.isArray(dummyBucket.getAcl().FULL_CONTROL));
                assert(Array.isArray(dummyBucket.getAcl().WRITE));
                assert(Array.isArray(dummyBucket.getAcl().WRITE_ACP));
                assert(Array.isArray(dummyBucket.getAcl().READ));
                assert(Array.isArray(dummyBucket.getAcl().READ_ACP));
            });
            it('this should have the right acls', () => {
                assert.deepStrictEqual(dummyBucket.getAcl(), acl[aclObj] || emptyAcl);
            });
            it('this should have the right website config types', () => {
                const websiteConfig = dummyBucket.getWebsiteConfiguration();
                assert.strictEqual(typeof websiteConfig, 'object');
                assert.strictEqual(typeof websiteConfig._indexDocument, 'string');
                assert.strictEqual(typeof websiteConfig._errorDocument, 'string');
                assert(Array.isArray(websiteConfig._routingRules));
            });
            it('this should have the right cors config types', () => {
                const cors = dummyBucket.getCors();
                assert(Array.isArray(cors));
                assert(Array.isArray(cors[0].allowedMethods));
                assert(Array.isArray(cors[0].allowedOrigins));
                assert(Array.isArray(cors[0].allowedHeaders));
                assert(Array.isArray(cors[0].allowedMethods));
                assert(Array.isArray(cors[0].exposeHeaders));
                assert.strictEqual(typeof cors[0].maxAgeSeconds, 'number');
                assert.strictEqual(typeof cors[0].id, 'string');
            });
        });

        describe('getters on BucketInfo class', () => {
            it('getACl should return the acl', () => {
                assert.deepStrictEqual(dummyBucket.getAcl(), acl[aclObj] || emptyAcl);
            });
            it('getName should return name', () => {
                assert.deepStrictEqual(dummyBucket.getName(), bucketName);
            });
            it('getOwner should return owner', () => {
                assert.deepStrictEqual(dummyBucket.getOwner(), owner);
            });
            it('getOwnerDisplayName should return ownerDisplayName', () => {
                assert.deepStrictEqual(dummyBucket.getOwnerDisplayName(), ownerDisplayName);
            });
            it('getCreationDate should return creationDate', () => {
                assert.deepStrictEqual(dummyBucket.getCreationDate(), testDate);
            });
            it('getVersioningConfiguration should return configuration', () => {
                assert.deepStrictEqual(dummyBucket.getVersioningConfiguration(), testVersioningConfiguration);
            });
            it('getWebsiteConfiguration should return configuration', () => {
                assert.deepStrictEqual(dummyBucket.getWebsiteConfiguration(), testWebsiteConfiguration);
            });
            it('getLocationConstraint should return locationConstraint', () => {
                assert.deepStrictEqual(dummyBucket.getLocationConstraint(), testLocationConstraint);
            });
            it('getReadLocationConstraint returns locationConstraint if readLocationConstraint is not set', () => {
                assert.deepStrictEqual(dummyBucket.getReadLocationConstraint(), testLocationConstraint);
            });
            it('getReadLocationConstraint should return readLocationConstraint', () => {
                dummyBucket._readLocationConstraint = testReadLocationConstraint;
                assert.deepStrictEqual(dummyBucket.getReadLocationConstraint(), testReadLocationConstraint);
            });
            it('getCors should return CORS configuration', () => {
                assert.deepStrictEqual(dummyBucket.getCors(), testCorsConfiguration);
            });
            it('getLifeCycleConfiguration should return configuration', () => {
                assert.deepStrictEqual(dummyBucket.getLifecycleConfiguration(), testLifecycleConfiguration);
            });
            it('getBucketPolicy should return policy', () => {
                assert.deepStrictEqual(dummyBucket.getBucketPolicy(), testBucketPolicy);
            });
            it('getUid should return unique id of bucket', () => {
                assert.deepStrictEqual(dummyBucket.getUid(), testUid);
            });
            it('isNFS should return whether bucket is on NFS', () => {
                assert.deepStrictEqual(dummyBucket.isNFS(), true);
            });
            it('setIsNFS should set whether bucket is on NFS', () => {
                dummyBucket.setIsNFS(false);
                assert.deepStrictEqual(dummyBucket.isNFS(), false);
            });
            it('getAzureInfo should return the expected structure', () => {
                const azureInfo = dummyBucket.getAzureInfo();
                assert.deepStrictEqual(azureInfo, testAzureInfo);
            });
            it('object lock should be disabled by default', () => {
                assert.deepStrictEqual(dummyBucket.isObjectLockEnabled(), false);
            });
            it('getObjectLockConfiguration should return configuration', () => {
                assert.deepStrictEqual(dummyBucket.getObjectLockConfiguration(), testObjectLockConfiguration);
            });
            it('getNotificationConfiguration should return configuration', () => {
                assert.deepStrictEqual(dummyBucket.getNotificationConfiguration(), testNotificationConfiguration);
            });
            it('getCapabilities should return capabilities', () => {
                assert.deepStrictEqual(dummyBucket.getCapabilities(), testBucketCapabilities);
            });
            it('getCapability should return a specific capability', () => {
                assert.deepStrictEqual(dummyBucket.getCapability('VeeamSOSApi'), testBucketCapabilities.VeeamSOSApi);
            });
            it('getBucketLoggingStatus should return bucket logging status', () => {
                assert.deepStrictEqual(dummyBucket.getBucketLoggingStatus(), testBucketLoggingStatus);
            });
        });

        describe('setters on BucketInfo class', () => {
            it('setCannedAcl should set acl.Canned', () => {
                const testAclCanned = 'public-read';
                dummyBucket.setCannedAcl(testAclCanned);
                assert.deepStrictEqual(dummyBucket.getAcl().Canned, testAclCanned);
            });
            it('setSpecificAcl should set the acl of a specified bucket', () => {
                const typeOfGrant = 'WRITE';
                dummyBucket.setSpecificAcl(owner, typeOfGrant);
                const lastIndex = dummyBucket.getAcl()[typeOfGrant].length - 1;
                assert.deepStrictEqual(dummyBucket.getAcl()[typeOfGrant][lastIndex], owner);
            });
            it('setFullAcl should set full set of ACLs', () => {
                const newACLs = {
                    Canned: '',
                    FULL_CONTROL: ['someOtherAccount'],
                    WRITE: [],
                    WRITE_ACP: ['yetAnotherAccount'],
                    READ: [],
                    READ_ACP: [],
                };
                dummyBucket.setFullAcl(newACLs);
                assert.deepStrictEqual(dummyBucket.getAcl().FULL_CONTROL, ['someOtherAccount']);
                assert.deepStrictEqual(dummyBucket.getAcl().WRITE_ACP, ['yetAnotherAccount']);
            });
            it('setName should set the bucket name', () => {
                const newName = 'newName';
                dummyBucket.setName(newName);
                assert.deepStrictEqual(dummyBucket.getName(), newName);
            });
            it('setOwner should set the owner', () => {
                const newOwner = 'newOwner';
                dummyBucket.setOwner(newOwner);
                assert.deepStrictEqual(dummyBucket.getOwner(), newOwner);
            });
            it('getOwnerDisplayName should return ownerDisplayName', () => {
                const newOwnerDisplayName = 'newOwnerDisplayName';
                dummyBucket.setOwnerDisplayName(newOwnerDisplayName);
                assert.deepStrictEqual(dummyBucket.getOwnerDisplayName(), newOwnerDisplayName);
            });
            it('setLocationConstraint should set the locationConstraint', () => {
                const newLocation = 'newLocation';
                dummyBucket.setLocationConstraint(newLocation);
                assert.deepStrictEqual(dummyBucket.getLocationConstraint(), newLocation);
            });
            it('setVersioningConfiguration should set configuration', () => {
                const newVersioningConfiguration = { Status: 'Enabled', MfaDelete: 'Enabled' };
                dummyBucket.setVersioningConfiguration(newVersioningConfiguration);
                assert.deepStrictEqual(dummyBucket.getVersioningConfiguration(), newVersioningConfiguration);
            });
            it('setWebsiteConfiguration should set configuration', () => {
                const newWebsiteConfiguration = {
                    redirectAllRequestsTo: {
                        hostName: 'www.example.com',
                        protocol: 'https',
                    },
                };
                dummyBucket.setWebsiteConfiguration(newWebsiteConfiguration);
                assert.deepStrictEqual(dummyBucket.getWebsiteConfiguration(), newWebsiteConfiguration);
            });
            it('setCors should set CORS configuration', () => {
                const newCorsConfiguration = [{ allowedMethods: ['PUT'], allowedOrigins: ['*'] }];
                dummyBucket.setCors(newCorsConfiguration);
                assert.deepStrictEqual(dummyBucket.getCors(), newCorsConfiguration);
            });
            it('setReplicationConfiguration should set replication configuration', () => {
                const newReplicationConfig = {
                    Role: 'arn:aws:iam::123456789012:role/src-resource,arn:aws:iam::123456789012:role/dest-resource',
                    Rules: [
                        {
                            Destination: {
                                Bucket: 'arn:aws:s3:::destination-bucket',
                            },
                            Prefix: 'test-prefix',
                            Status: 'Enabled',
                        },
                    ],
                };
                dummyBucket.setReplicationConfiguration(newReplicationConfig);
            });
            it('setLifecycleConfiguration should set lifecycle configuration', () => {
                const newLifecycleConfig = {
                    rules: [
                        {
                            ruleID: 'new-rule',
                            ruleStatus: 'Enabled',
                            filter: {
                                rulePrefix: 'test-prefix',
                            },
                            action: {
                                actionName: 'NoncurrentVersionExpiration',
                                days: 0,
                            },
                        },
                    ],
                };
                dummyBucket.setLifecycleConfiguration(newLifecycleConfig);
                assert.deepStrictEqual(dummyBucket.getLifecycleConfiguration(), newLifecycleConfig);
            });
            it('setBucketPolicy should set bucket policy', () => {
                const newBucketPolicy = {
                    Version: '2012-10-17',
                    Statement: [
                        {
                            Effect: 'Deny',
                            Principal: '*',
                            Resource: 'arn:aws:s3:::examplebucket',
                            Action: 's3:*',
                        },
                    ],
                };
                dummyBucket.setBucketPolicy(newBucketPolicy);
                assert.deepStrictEqual(dummyBucket.getBucketPolicy(), newBucketPolicy);
            });
            it('enableIngestion should set ingestion status to enabled', () => {
                dummyBucket.enableIngestion();
                assert.deepStrictEqual(dummyBucket.getIngestion(), { status: 'enabled' });
            });
            it('disableIngestion should set ingestion status to null', () => {
                dummyBucket.disableIngestion();
                assert.deepStrictEqual(dummyBucket.getIngestion(), { status: 'disabled' });
            });
            it('setAzureInfo should work', () => {
                const dummyAzureInfo = {};
                dummyBucket.setAzureInfo(dummyAzureInfo);
                const azureInfo = dummyBucket.getAzureInfo();
                assert.deepStrictEqual(azureInfo, dummyAzureInfo);
            });
            it('setObjectLockConfiguration should set object lock configuration', () => {
                const newObjectLockConfig = {
                    rule: {
                        mode: 'COMPLIANCE',
                        years: 1,
                    },
                };
                dummyBucket.setObjectLockConfiguration(newObjectLockConfig);
                assert.deepStrictEqual(dummyBucket.getObjectLockConfiguration(), newObjectLockConfig);
            });
            [true, false].forEach(bool => {
                it('setObjectLockEnabled should set object lock status', () => {
                    dummyBucket.setObjectLockEnabled(bool);
                    assert.deepStrictEqual(dummyBucket.isObjectLockEnabled(), bool);
                });
            });
            it('setNotificationConfiguration should set notification configuration', () => {
                const newNotifConfig = {
                    queueConfig: [
                        {
                            events: ['s3:ObjectRemoved:*'],
                            queueArn: 'arn:scality:bucketnotif:::target3',
                            filterRules: [
                                {
                                    name: 'prefix',
                                    value: 'configs/',
                                },
                            ],
                            id: 'test-config-3',
                        },
                    ],
                };
                dummyBucket.setNotificationConfiguration(newNotifConfig);
                assert.deepStrictEqual(dummyBucket.getNotificationConfiguration(), newNotifConfig);
            });
            it('setUid should set bucket uid', () => {
                const testUid = '7751ec04-da87-44a1-99b4-95ebb345d40e';
                dummyBucket.setUid(testUid);
                assert.deepStrictEqual(dummyBucket.getUid(), testUid);
            });
            it('setCapabilities should set bucket capabilities', () => {
                const testCapabilities = testBucketCapabilities;
                dummyBucket.setCapabilities(testCapabilities);
                assert.deepStrictEqual(dummyBucket.getCapabilities(), testCapabilities);
            });
            it('setQuota should set bucket quota', () => {
                const testQuota = testBucketQuota;
                dummyBucket.setQuota(testQuota);
                assert.deepStrictEqual(dummyBucket.getQuota(), testQuota);
            });
            it('setQuota should default bucket quota to 0n when none is given', () => {
                dummyBucket.setQuota();
                assert.deepStrictEqual(dummyBucket.getQuota(), 0n);
            });
            it('setBucketLoggingStatus should set bucket logging status', () => {
                const newLoggingStatus = new BucketLoggingStatus({
                    TargetBucket: 'new-target-bucket',
                    TargetPrefix: 'new-logs/',
                });
                dummyBucket.setBucketLoggingStatus(newLoggingStatus);
                assert.deepStrictEqual(dummyBucket.getBucketLoggingStatus(), newLoggingStatus);
            });
        });
    }),
);

describe('uid default', () => {
    it('should set uid if none is specified by constructor params', () => {
        const dummyBucket = new BucketInfo(
            bucketName,
            owner,
            ownerDisplayName,
            testDate,
            BucketInfo.currentModelVersion(),
            acl[emptyAcl],
            false,
            false,
            {
                cryptoScheme: 1,
                algorithm: 'sha1',
                masterKeyId: 'somekey',
                mandatory: true,
            },
            testVersioningConfiguration,
            testLocationConstraint,
            testWebsiteConfiguration,
            testCorsConfiguration,
            testReplicationConfiguration,
            testLifecycleConfiguration,
        );

        const defaultUid = dummyBucket.getUid();
        assert(defaultUid);
        assert.strictEqual(defaultUid.length, 36);
    });
});

describe('tags validation', () => {
    it('should set empty array if tags is undefined', () => {
        const dummyBucket = new BucketInfo(
            bucketName,
            owner,
            ownerDisplayName,
            testDate,
            BucketInfo.currentModelVersion(),
            acl[emptyAcl],
            false,
            false,
            {
                cryptoScheme: 1,
                algorithm: 'sha1',
                masterKeyId: 'somekey',
                mandatory: true,
            },
        );
        assert.deepStrictEqual(dummyBucket._tags, []);
    });

    it('should set empty array if tags is null', () => {
        const dummyBucket = new BucketInfo(
            bucketName,
            owner,
            ownerDisplayName,
            testDate,
            BucketInfo.currentModelVersion(),
            acl[emptyAcl],
            false,
            false,
            {
                cryptoScheme: 1,
                algorithm: 'sha1',
                masterKeyId: 'somekey',
                mandatory: true,
            },
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            null,
        );
        assert.deepStrictEqual(dummyBucket._tags, []);
    });

    it('should throw assertion error if tags are invalid', () => {
        const invalidTags = [
            { Key: 'key1' }, // missing Value
            { Value: 'value1' }, // missing Key
            { Key: '', Value: 'value1' }, // empty Key
        ];
        assert.throws(() => {
            new BucketInfo(
                bucketName,
                owner,
                ownerDisplayName,
                testDate,
                BucketInfo.currentModelVersion(),
                acl[emptyAcl],
                false,
                false,
                {
                    cryptoScheme: 1,
                    algorithm: 'sha1',
                    masterKeyId: 'somekey',
                    mandatory: true,
                },
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                invalidTags,
            );
        }, /AssertionError/);
    });
});

describe('ingest', () => {
    it('should enable ingestion if ingestion param sent on bucket creation', () => {
        const dummyBucket = new BucketInfo(
            bucketName,
            owner,
            ownerDisplayName,
            testDate,
            BucketInfo.currentModelVersion(),
            acl[emptyAcl],
            false,
            false,
            {
                cryptoScheme: 1,
                algorithm: 'sha1',
                masterKeyId: 'somekey',
                mandatory: true,
            },
            testVersioningConfiguration,
            testLocationConstraintIngest,
            testWebsiteConfiguration,
            testCorsConfiguration,
            testReplicationConfiguration,
            testLifecycleConfiguration,
            testBucketPolicy,
            testUid,
            undefined,
            true,
            testIngestionConfiguration,
        );
        assert.deepStrictEqual(dummyBucket.getIngestion(), { status: 'enabled' });
        assert.strictEqual(dummyBucket.isIngestionBucket(), true);
        assert.strictEqual(dummyBucket.isIngestionEnabled(), true);
    });

    it('should have ingestion as null if no ingestion param was sent on bucket creation', () => {
        const dummyBucket = new BucketInfo(
            bucketName,
            owner,
            ownerDisplayName,
            testDate,
            BucketInfo.currentModelVersion(),
            acl[emptyAcl],
            false,
            false,
            {
                cryptoScheme: 1,
                algorithm: 'sha1',
                masterKeyId: 'somekey',
                mandatory: true,
            },
            testVersioningConfiguration,
            testLocationConstraintIngest,
            testWebsiteConfiguration,
            testCorsConfiguration,
            testReplicationConfiguration,
            testLifecycleConfiguration,
            testBucketPolicy,
            testUid,
            undefined,
            true,
        );
        assert.deepStrictEqual(dummyBucket.getIngestion(), null);
        assert.strictEqual(dummyBucket.isIngestionBucket(), false);
        assert.strictEqual(dummyBucket.isIngestionEnabled(), false);
    });
});

describe('bucketLoggingStatus', () => {
    it('should set bucketLoggingStatus if provided during bucket creation', () => {
        const loggingStatus = new BucketLoggingStatus({
            TargetBucket: 'log-bucket',
            TargetPrefix: 'access-logs/',
        });
        const dummyBucket = new BucketInfo(
            bucketName,
            owner,
            ownerDisplayName,
            testDate,
            BucketInfo.currentModelVersion(),
            acl[emptyAcl],
            false,
            false,
            {
                cryptoScheme: 1,
                algorithm: 'sha1',
                masterKeyId: 'somekey',
                mandatory: true,
            },
            testVersioningConfiguration,
            testLocationConstraint,
            testWebsiteConfiguration,
            testCorsConfiguration,
            testReplicationConfiguration,
            testLifecycleConfiguration,
            testBucketPolicy,
            testUid,
            undefined,
            true,
            undefined,
            undefined,
            false,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            loggingStatus,
        );
        assert.deepStrictEqual(dummyBucket.getBucketLoggingStatus(), loggingStatus);
    });

    it('should have bucketLoggingStatus as undefined if not provided', () => {
        const dummyBucket = new BucketInfo(
            bucketName,
            owner,
            ownerDisplayName,
            testDate,
            BucketInfo.currentModelVersion(),
            acl[emptyAcl],
            false,
            false,
            {
                cryptoScheme: 1,
                algorithm: 'sha1',
                masterKeyId: 'somekey',
                mandatory: true,
            },
            testVersioningConfiguration,
            testLocationConstraint,
            testWebsiteConfiguration,
            testCorsConfiguration,
            testReplicationConfiguration,
            testLifecycleConfiguration,
            testBucketPolicy,
            testUid,
            undefined,
            true,
        );
        assert.strictEqual(dummyBucket.getBucketLoggingStatus(), undefined);
    });

    it('should throw assertion error if bucketLoggingStatus is not an instance of BucketLoggingStatus', () => {
        assert.throws(() => {
            new BucketInfo(
                bucketName,
                owner,
                ownerDisplayName,
                testDate,
                BucketInfo.currentModelVersion(),
                acl[emptyAcl],
                false,
                false,
                {
                    cryptoScheme: 1,
                    algorithm: 'sha1',
                    masterKeyId: 'somekey',
                    mandatory: true,
                },
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                { TargetBucket: 'bucket', TargetPrefix: 'logs/' },
            );
        }, /AssertionError/);
    });

    it('should serialize and deserialize bucketLoggingStatus correctly', () => {
        const loggingStatus = new BucketLoggingStatus({
            TargetBucket: 'serialization-test-bucket',
            TargetPrefix: 'serialization-logs/',
        });
        const dummyBucket = new BucketInfo(
            bucketName,
            owner,
            ownerDisplayName,
            testDate,
            BucketInfo.currentModelVersion(),
            acl[emptyAcl],
            false,
            false,
            {
                cryptoScheme: 1,
                algorithm: 'sha1',
                masterKeyId: 'somekey',
                mandatory: true,
            },
            testVersioningConfiguration,
            testLocationConstraint,
            testWebsiteConfiguration,
            testCorsConfiguration,
            testReplicationConfiguration,
            testLifecycleConfiguration,
            testBucketPolicy,
            testUid,
            undefined,
            true,
            undefined,
            undefined,
            false,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            loggingStatus,
        );

        const serialized = dummyBucket.serialize();
        const deserialized = BucketInfo.deSerialize(serialized);

        assert.deepStrictEqual(
            deserialized.getBucketLoggingStatus()?.getLoggingEnabled(),
            loggingStatus.getLoggingEnabled(),
        );
    });

    it('should handle undefined bucketLoggingStatus during serialization', () => {
        const dummyBucket = new BucketInfo(
            bucketName,
            owner,
            ownerDisplayName,
            testDate,
            BucketInfo.currentModelVersion(),
            acl[emptyAcl],
            false,
            false,
            {
                cryptoScheme: 1,
                algorithm: 'sha1',
                masterKeyId: 'somekey',
                mandatory: true,
            },
        );

        const serialized = dummyBucket.serialize();
        const deserialized = BucketInfo.deSerialize(serialized);

        assert.strictEqual(deserialized.getBucketLoggingStatus(), undefined);
    });
});

describe('pull replication markers', () => {
    const sources = { 'dr-1': {}, 'dr-2': {} };
    const sinks = { 'dr-1': {} };

    function makeBucket(pullReplicationSources, pullReplicationSinks) {
        return new BucketInfo(
            bucketName,
            owner,
            ownerDisplayName,
            testDate,
            BucketInfo.currentModelVersion(),
            // acl to rateLimitConfiguration
            ...new Array(24).fill(undefined),
            pullReplicationSources,
            pullReplicationSinks,
        );
    }

    function assertMarkers(bucket) {
        assert.deepStrictEqual(bucket.getPullReplicationSources(), sources);
        assert.deepStrictEqual(bucket.getPullReplicationSinks(), sinks);
    }

    it('should return the markers given to the constructor', () => {
        assertMarkers(makeBucket(sources, sinks));
    });

    it('should keep the markers through serialize and deSerialize', () => {
        assertMarkers(BucketInfo.deSerialize(makeBucket(sources, sinks).serialize()));
    });

    it('should keep the markers through makeSerializable and fromJson, as stored in MongoDB', () => {
        const stored = JSON.parse(JSON.stringify(makeBucket(sources, sinks).makeSerializable()));
        assert.deepStrictEqual(stored.pullReplicationSources, sources);
        assert.deepStrictEqual(stored.pullReplicationSinks, sinks);
        assertMarkers(BucketInfo.fromJson(stored));
    });

    it('should keep the markers through fromObj', () => {
        assertMarkers(BucketInfo.fromObj(makeBucket(sources, sinks)));
    });

    it('should leave the markers out of a bucket without them', () => {
        const bucket = makeBucket();
        assert.strictEqual(bucket.getPullReplicationSources(), undefined);
        assert.strictEqual(bucket.getPullReplicationSinks(), undefined);

        const serialized = JSON.parse(bucket.serialize());
        assert(!('pullReplicationSources' in serialized));
        assert(!('pullReplicationSinks' in serialized));
    });

    it('should set the markers', () => {
        assertMarkers(makeBucket().setPullReplicationSources(sources).setPullReplicationSinks(sinks));
    });

    it('should tell whether the bucket is a source or a sink', () => {
        assert.strictEqual(makeBucket().isPullReplicationSource(), false);
        assert.strictEqual(makeBucket({}).isPullReplicationSource(), false);
        assert.strictEqual(makeBucket(sources).isPullReplicationSource(), true);
        assert.strictEqual(makeBucket(sources).isPullReplicationSink(), false);

        assert.strictEqual(makeBucket().isPullReplicationSink(), false);
        assert.strictEqual(makeBucket(undefined, {}).isPullReplicationSink(), false);
        assert.strictEqual(makeBucket(undefined, sinks).isPullReplicationSink(), true);
        assert.strictEqual(makeBucket(undefined, sinks).isPullReplicationSource(), false);
    });

    it('should tell whether a given site is a source or a sink of the bucket', () => {
        assert.strictEqual(makeBucket(sources).isPullReplicationSource('dr-1'), true);
        assert.strictEqual(makeBucket(sources).isPullReplicationSource('dr-3'), false);
        assert.strictEqual(makeBucket(sources).isPullReplicationSource('toString'), false);
        assert.strictEqual(makeBucket().isPullReplicationSource('dr-1'), false);

        assert.strictEqual(makeBucket(undefined, sinks).isPullReplicationSink('dr-1'), true);
        assert.strictEqual(makeBucket(undefined, sinks).isPullReplicationSink('dr-2'), false);
        assert.strictEqual(makeBucket(undefined, sinks).isPullReplicationSink('toString'), false);
        assert.strictEqual(makeBucket().isPullReplicationSink('dr-1'), false);
    });

    it('should reject markers of the wrong type', () => {
        assert.throws(() => makeBucket(['dr-1']), /AssertionError/);
        assert.throws(() => makeBucket(undefined, ['dr-1']), /AssertionError/);
        assert.throws(() => makeBucket(undefined, 'dr-1'), /AssertionError/);
    });
});
