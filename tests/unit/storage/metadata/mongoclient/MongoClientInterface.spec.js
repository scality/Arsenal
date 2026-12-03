const async = require('async');
const assert = require('assert');
const werelogs = require('werelogs');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { Collection, Db, MongoClientBulkWriteError } = require('mongodb');
const sinon = require('sinon');
const constants = require('../../../../../lib/constants');
const errors = require('../../../../../lib/errors').default;

const MongoClientInterface = require('../../../../../lib/storage/metadata/mongoclient/MongoClientInterface');
const DummyConfigObject = require('./utils/DummyConfigObject');
const logger = new werelogs.Logger('MongoClientInterface', 'debug', 'debug');
const BucketInfo = require('../../../../../lib/models/BucketInfo').default;
const MongoUtils = require('../../../../../lib/storage/metadata/mongoclient/utils');
const ObjectMD = require('../../../../../lib/models/ObjectMD').default;
const { BucketVersioningKeyFormat } = require('../../../../../lib/versioning/constants').VersioningConstants;
const { formatMasterKey, formatVersionKey } = require('../../../../../lib/storage/metadata/mongoclient/utils');
const { promisify } = require('util');

const dbName = 'metadata';
const baseBucket = BucketInfo.fromObj({
    _name: 'test-bucket-createbucket',
    _owner: 'testowner',
    _ownerDisplayName: 'testdisplayname',
    _creationDate: new Date().toJSON(),
    _acl: {
        Canned: 'private',
        FULL_CONTROL: [],
        WRITE: [],
        WRITE_ACP: [],
        READ: [],
        READ_ACP: [],
    },
    _mdBucketModelVersion: 10,
    _transient: false,
    _deleted: false,
    _serverSideEncryption: null,
    _versioningConfiguration: null,
    _locationConstraint: 'us-east-1',
    _readLocationConstraint: null,
    _cors: null,
    _replicationConfiguration: null,
    _lifecycleConfiguration: null,
    _uid: '',
    _isNFS: null,
    ingestion: null,
});

// Setup MongoDB once for all tests
let _mongoServer;

/**
 * Setup MongoDB server
 * @param {Function} done - callback
 * @returns {void}
 */
function setupMongoDB(done) {
    if (_mongoServer && _mongoServer.state === 'running') {
        done();
        return;
    }

    _mongoServer = new MongoMemoryReplSet({
        debug: false,
        instanceOpts: [{ port: 27021 }],
        replSet: {
            name: 'customSetName',
            count: 1,
            dbName,
            storageEngine: 'wiredTiger',
        },
    });

    _mongoServer
        .start()
        .then(() => _mongoServer.waitUntilRunning())
        .then(() => {
            done();
        })
        .catch(done);
}

/**
 * Create a MongoDB client with default test options
 * @returns {MongoClientInterface} client instance
 */
function createClient() {
    const opts = {
        replicaSetHosts: 'localhost:27021',
        writeConcern: 'majority',
        replicaSet: 'customSetName',
        readPreference: 'primary',
        database: dbName,
        replicationGroupId: 'GR001',
        logger,
        authCredentials: {},
        isLocationTransient: () => false,
        shardCollections: false,
    };
    return new MongoClientInterface(opts);
}

/**
 * Teardown MongoDB server and client
 * @param {Function} done - callback
 * @returns {void}
 */
function teardownMongoDB(done) {
    if (_mongoServer) {
        _mongoServer
            .stop()
            .then(() => done())
            .catch(done);
    } else {
        done();
    }
}

beforeAll(done => {
    setupMongoDB(done);
});

afterAll(done => {
    teardownMongoDB(done);
});

const mongoTestClient = new MongoClientInterface({});

describe('MongoClientInterface, misc', () => {
    let s3ConfigObj;

    beforeEach(() => {
        s3ConfigObj = new DummyConfigObject();
    });

    it('should filter out collections with special names', () => {
        const mongoClient = new MongoClientInterface({ config: s3ConfigObj });
        assert.equal(mongoClient._isSpecialCollection('__foo'), true);
        assert.equal(mongoClient._isSpecialCollection('bar'), false);
    });
});

describe('MongoClientInterface::_isReplicationEntryStalled', () => {
    const hr = 1000 * 60 * 60;
    const testDate = new Date();
    const tests = [
        [
            'return false if status != PENDING',
            {
                _id: 'testkey',
                value: {
                    'last-modified': new Date(testDate.getTime() - hr),
                    'replicationInfo': {
                        status: 'FAILED',
                        backends: [
                            {
                                status: 'FAILED',
                                site: 'not-completed',
                            },
                        ],
                        content: [],
                        destination: '',
                        storageClass: '',
                        role: '',
                        storageType: '',
                        dataStoreVersionId: '',
                        isNFS: null,
                    },
                    'dataStoreName': 'us-east-1',
                    'content-length': 42,
                    'versionId': '0123456789abcdefg',
                },
            },
            false,
        ],
        [
            'return false if status == PENDING and object is not expired',
            {
                _id: 'testkey',
                value: {
                    'last-modified': new Date(testDate.getTime() + hr),
                    'replicationInfo': {
                        status: 'PENDING',
                        backends: [
                            {
                                status: 'PENDING',
                                site: 'not-completed',
                            },
                        ],
                        content: [],
                        destination: '',
                        storageClass: '',
                        role: '',
                        storageType: '',
                        dataStoreVersionId: '',
                        isNFS: null,
                    },
                    'dataStoreName': 'us-east-1',
                    'content-length': 42,
                    'versionId': '0123456789abcdefg',
                },
            },
            false,
        ],
        [
            'return true if status == PENDING and object is expired',
            {
                _id: 'testkey',
                value: {
                    'last-modified': new Date(testDate.getTime() - hr),
                    'replicationInfo': {
                        status: 'PENDING',
                        backends: [
                            {
                                status: 'PENDING',
                                site: 'not-completed',
                            },
                        ],
                        content: [],
                        destination: '',
                        storageClass: '',
                        role: '',
                        storageType: '',
                        dataStoreVersionId: '',
                        isNFS: null,
                    },
                    'dataStoreName': 'us-east-1',
                    'content-length': 42,
                    'versionId': '0123456789abcdefg',
                },
            },
            true,
        ],
    ];
    tests.forEach(([msg, params, expected]) =>
        it(msg, () => {
            assert.deepStrictEqual(mongoTestClient._isReplicationEntryStalled(params, testDate), expected);
        }),
    );
});

describe('MongoClientInterface::getDiskUsage', () => {
    it('should return error if database is not connected', done => {
        // Create a client with no db/client initialized
        const testClient = new MongoClientInterface({});

        testClient.getDiskUsage((err, result) => {
            assert.strictEqual(result, undefined);
            assert(err);
            assert(err.is.InternalError);
            assert.strictEqual(err.description, 'Cannot get disk usage: database not connected');
            done();
        });
    });

    it('should handle MongoDB command error', done => {
        // Setup a client with mock db
        const testClient = new MongoClientInterface({
            logger,
            replicaSetHosts: 'localhost:27017',
            writeConcern: 'majority',
            replicaSet: 'test',
            readPreference: 'primary',
            database: 'test',
            replicationGroupId: 'test',
            authCredentials: {},
            isLocationTransient: () => false,
            shardCollections: false,
        });

        // Mock the database and command
        testClient.db = {
            command: sinon.stub().rejects(new Error('DB command error')),
        };
        testClient.client = {}; // Just to pass the initial check

        testClient.getDiskUsage((err, result) => {
            assert.strictEqual(result, undefined);
            assert(err);
            assert(err.is.InternalError);
            assert(testClient.db.command.calledOnce);
            assert(testClient.db.command.calledWith({ dbStats: 1, scale: 1 }));
            done();
        });
    });

    it('should return disk usage stats successfully', done => {
        // Setup a client with mock db
        const testClient = new MongoClientInterface({
            logger,
            replicaSetHosts: 'localhost:27017',
            writeConcern: 'majority',
            replicaSet: 'test',
            readPreference: 'primary',
            database: 'test',
            replicationGroupId: 'test',
            authCredentials: {},
            isLocationTransient: () => false,
            shardCollections: false,
        });

        // Mock MongoDB stats response
        const mockStats = {
            fsUsedSize: 4000000,
            fsTotalSize: 5000000,
        };

        // Mock the database and command
        testClient.db = {
            command: sinon.stub().resolves(mockStats),
        };
        testClient.client = {}; // Just to pass the initial check

        testClient.getDiskUsage((err, result) => {
            assert.strictEqual(err, null);
            assert.deepStrictEqual(result, {
                available: 1000000,
                free: 1000000,
                total: mockStats.fsTotalSize,
            });
            assert(testClient.db.command.calledOnce);
            assert(testClient.db.command.calledWith({ dbStats: 1, scale: 1 }));
            done();
        });
    });

    it('should return error when stats properties are missing', done => {
        // Setup a client with mock db
        const testClient = new MongoClientInterface({
            logger,
            replicaSetHosts: 'localhost:27017',
            writeConcern: 'majority',
            replicaSet: 'test',
            readPreference: 'primary',
            database: 'test',
            replicationGroupId: 'test',
            authCredentials: {},
            isLocationTransient: () => false,
            shardCollections: false,
        });

        // Mock MongoDB stats response with missing properties
        const mockStats = {
            db: 'test',
            collections: 5,
        };

        // Mock the database and command
        testClient.db = {
            command: sinon.stub().resolves(mockStats),
        };
        testClient.client = {}; // Just to pass the initial check

        testClient.getDiskUsage((err, result) => {
            assert.strictEqual(result, undefined);
            assert(err);
            assert(err.is.InternalError);
            done();
        });
    });
});

describe('MongoClientInterface::createBucket', () => {
    let client;
    let createCollectionStub;
    let commandStub;

    function makeMongoError(codeName, code) {
        return Object.assign(new Error(codeName), { code, codeName });
    }

    function setupMockClient(shardCollections, updateOneResult) {
        client = new MongoClientInterface({
            logger,
            replicaSetHosts: 'localhost:27017',
            writeConcern: 'majority',
            replicaSet: 'test',
            readPreference: 'primary',
            database: 'test',
            replicationGroupId: 'test',
            authCredentials: {},
            isLocationTransient: () => false,
            shardCollections,
        });
        createCollectionStub = sinon.stub().resolves({});
        commandStub = sinon.stub().resolves({});
        client.db = {
            collection: sinon.stub().returns({
                updateOne: sinon.stub().resolves(
                    updateOneResult || {
                        matchedCount: 0,
                        modifiedCount: 0,
                        upsertedCount: 1,
                    },
                ),
            }),
            createCollection: createCollectionStub,
        };
        client.adminDb = { command: commandStub };
        client.client = {};
    }

    function createBucketPromised(bucketName, bucketMD = baseBucket) {
        return new Promise((resolve, reject) => {
            client.createBucket(bucketName, bucketMD, logger, err => {
                if (err) {
                    return reject(err);
                }
                return resolve();
            });
        });
    }

    it('should return BucketAlreadyExists when metastore entry already exists', async () => {
        setupMockClient(false, {
            matchedCount: 1,
            modifiedCount: 0,
            upsertedCount: 0,
        });
        await assert.rejects(
            () => createBucketPromised('test-bucket'),
            err => err?.is?.BucketAlreadyExists,
        );
        assert.strictEqual(createCollectionStub.called, false);
        const updateOne = client.db.collection().updateOne;
        assert(updateOne.calledOnce);
        assert(updateOne.firstCall.args[1].$setOnInsert);
        assert.strictEqual(updateOne.firstCall.args[1].$set, undefined);
    });

    it('should succeed when the backing collection already exists (NamespaceExists)', async () => {
        setupMockClient(false);
        createCollectionStub.rejects(makeMongoError('NamespaceExists', 48));
        await createBucketPromised('test-bucket');
        assert(createCollectionStub.calledOnceWith('test-bucket'));
        assert.strictEqual(commandStub.called, false);
    });

    it('should shard when the backing collection already exists (NamespaceExists)', async () => {
        setupMockClient(true);
        createCollectionStub.rejects(makeMongoError('NamespaceExists', 48));
        await createBucketPromised('test-bucket');
        assert(createCollectionStub.calledOnceWith('test-bucket'));
        assert(
            commandStub.calledOnceWith({
                shardCollection: 'test.test-bucket',
                key: { _id: 1 },
            }),
        );
    });

    it('should return InternalError on other createCollection errors', async () => {
        setupMockClient(false);
        createCollectionStub.rejects(makeMongoError('HostUnreachable', 6));
        await assert.rejects(
            () => createBucketPromised('test-bucket'),
            err => err?.is?.InternalError,
        );
    });

    it('should shard the collection after a successful createCollection', async () => {
        setupMockClient(true);
        await createBucketPromised('test-bucket');
        assert(createCollectionStub.calledOnceWith('test-bucket'));
        assert(
            commandStub.calledOnceWith({
                shardCollection: 'test.test-bucket',
                key: { _id: 1 },
            }),
        );
    });

    it('should succeed when the collection is already sharded (AlreadyInitialized)', async () => {
        setupMockClient(true);
        commandStub.rejects(makeMongoError('AlreadyInitialized', 23));
        await createBucketPromised('test-bucket');
    });

    it('should return InternalError on other shardCollection errors', async () => {
        setupMockClient(true);
        commandStub.rejects(makeMongoError('HostUnreachable', 6));
        await assert.rejects(
            () => createBucketPromised('test-bucket'),
            err => err?.is?.InternalError,
        );
    });

    it('should not invoke the callback again when it throws', async () => {
        setupMockClient(false);
        const callbackError = new Error('callback failure');
        const callback = sinon.stub().throws(callbackError);

        await assert.rejects(
            () => client.createBucket('test-bucket', baseBucket, logger, callback),
            err => err === callbackError,
        );
        assert(callback.calledOnce);
    });
});

function createBucket(client, bucketName, isVersioned, callback) {
    const bucketMD = BucketInfo.fromObj({
        _name: bucketName,
        _owner: 'testowner',
        _ownerDisplayName: 'testdisplayname',
        _creationDate: new Date().toJSON(),
        _acl: {
            Canned: 'private',
            FULL_CONTROL: [],
            WRITE: [],
            WRITE_ACP: [],
            READ: [],
            READ_ACP: [],
        },
        _mdBucketModelVersion: 10,
        _transient: false,
        _deleted: false,
        _serverSideEncryption: null,
        _versioningConfiguration: isVersioned ? { Status: 'Enabled' } : null,
        _locationConstraint: 'us-east-1',
        _readLocationConstraint: null,
        _cors: null,
        _replicationConfiguration: null,
        _lifecycleConfiguration: null,
        _uid: '',
        _isNFS: null,
        ingestion: null,
    });
    client.createBucket(bucketName, bucketMD, logger, callback);
}

function makeObjectMD(key) {
    return new ObjectMD()
        .setKey(key)
        .setDataStoreName('us-east-1')
        .setContentLength(100)
        .setLastModified(new Date())
        .getValue();
}

describe('MongoClientInterface, tests', () => {
    let client;

    beforeEach(done => {
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        if (client) {
            client.close(done);
        } else {
            done();
        }
    });

    it('shall encode/decode tags properly', done => {
        const bucketName = 'foo';
        const objectName = 'bar';
        const tags = {
            'tag1': 'value1',
            'tag2': 'value.2',
            'tag.3': 'value3',
            'tag.4': 'value.4',
            'tag6': 'value6',
            'tag7': 'value$7',
            'tag$8': 'value8',
            'tag$9': 'value$9',
        };
        async.waterfall(
            [
                next => createBucket(client, bucketName, false, err => next(err)),
                next => {
                    const objMD = new ObjectMD()
                        .setKey(objectName)
                        .setDataStoreName('us-east-1')
                        .setContentLength(100)
                        .setTags(tags)
                        .setLastModified(new Date(Date.now()));
                    client.putObject(bucketName, objectName, objMD.getValue(), {}, logger, err => next(err));
                },
                next => {
                    const c = client.getCollection(bucketName);
                    const mObjectName = formatMasterKey(objectName, BucketVersioningKeyFormat.v1);
                    c.findOne(
                        {
                            _id: mObjectName,
                        },
                        {},
                    )
                        .then(doc => {
                            if (!doc) {
                                return next(new Error('key not found'));
                            }
                            assert.deepStrictEqual(doc.value.tags, {
                                'tag1': 'value1',
                                'tag2': 'value.2',
                                'tag\uFF0E3': 'value3',
                                'tag\uFF0E4': 'value.4',
                                'tag6': 'value6',
                                'tag7': 'value$7',
                                'tag\uFF048': 'value8',
                                'tag\uFF049': 'value$9',
                            });
                            MongoUtils.unserialize(doc.value);
                            assert.deepStrictEqual(doc.value.tags, tags);
                            return next();
                        })
                        .catch(err => next(err));
                },
                next => client.deleteObject(bucketName, objectName, {}, logger, next),
                next => client.deleteBucket(bucketName, logger, next),
            ],
            done,
        );
    });

    const bucketName = 'test-bucket';
    const capabilityName = 'VeeamSOSApi';
    const capabilityField = 'CapacityInfo';
    const capabilityValue = {
        Capacity: 1n,
        Available: 1n,
        Used: 0n,
        LastModified: '2021-09-29T14:00:00.000Z',
    };

    it('should update the bucket with quota', done => {
        const quotaValue = 1099511627776000n;
        async.waterfall(
            [
                next => createBucket(client, bucketName, false, err => next(err)),
                next => {
                    const bucketMD = new BucketInfo(
                        bucketName,
                        'testowner',
                        'testdisplayname',
                        new Date().toJSON(),
                        BucketInfo.currentModelVersion(),
                    );
                    bucketMD.setQuota(quotaValue);
                    client.putBucketAttributes(bucketName, bucketMD, logger, err => next(err));
                },
                next =>
                    client.getBucketAttributes(bucketName, logger, (err, bucketMd) => {
                        assert(!err);
                        assert.strictEqual(bucketMd._quotaMax, quotaValue);
                        return next();
                    }),
                next => client.deleteBucket(bucketName, logger, err => next(err)),
            ],
            done,
        );
    });

    it('should add a capability to a bucket', done => {
        async.waterfall(
            [
                next => createBucket(client, bucketName, false, err => next(err)),
                next =>
                    client.putBucketAttributesCapabilities(
                        bucketName,
                        capabilityName,
                        capabilityField,
                        capabilityValue,
                        logger,
                        err => next(err),
                    ),
                next =>
                    client.getBucketAttributes(bucketName, logger, (err, bucketInfo) => {
                        if (err) {
                            return next(err);
                        }
                        const capabilities = bucketInfo._capabilities || {};
                        assert.deepStrictEqual(capabilities[capabilityName][capabilityField], capabilityValue);
                        return next();
                    }),
                next => client.deleteBucket(bucketName, logger, err => next(err)),
            ],
            done,
        );
    });

    it('should create a bucket whose backing collection already exists', done => {
        const bucketName = `test-bucket-collection-exists-${Date.now()}`;
        async.waterfall(
            [
                next => {
                    client.db
                        .createCollection(bucketName)
                        .then(() => next())
                        .catch(next);
                },
                next => createBucket(client, bucketName, false, err => next(err)),
                next =>
                    client.getBucketAttributes(bucketName, logger, (err, bucketInfo) => {
                        assert.ifError(err);
                        assert.strictEqual(bucketInfo._name, bucketName);
                        return next();
                    }),
                next => client.deleteBucket(bucketName, logger, err => next(err)),
            ],
            done,
        );
    });

    it('should return BucketAlreadyExists on concurrent createBucket calls', done => {
        const bucketName = 'test-bucket-concurrent-create';
        const results = [];
        async.times(
            5,
            (n, next) =>
                createBucket(client, bucketName, false, err => {
                    results.push(err);
                    next();
                }),
            err => {
                assert.ifError(err);
                const successes = results.filter(e => !e).length;
                const alreadyExists = results.filter(e => e?.is?.BucketAlreadyExists).length;
                assert.strictEqual(successes, 1);
                assert.strictEqual(alreadyExists, 4);
                client.deleteBucket(bucketName, logger, done);
            },
        );
    });

    it('should delete a capability from a bucket', done => {
        async.waterfall(
            [
                next => createBucket(client, bucketName, false, err => next(err)),
                next =>
                    client.putBucketAttributesCapabilities(
                        bucketName,
                        capabilityName,
                        capabilityField,
                        capabilityValue,
                        logger,
                        err => next(err),
                    ),
                next =>
                    client.deleteBucketAttributesCapability(bucketName, capabilityName, '', logger, err => next(err)),
                next =>
                    client.getBucketAttributes(bucketName, logger, (err, bucketInfo) => {
                        if (err) {
                            return next(err);
                        }
                        const capabilities = bucketInfo._capabilities || {};
                        assert(!capabilities[capabilityName]);
                        return next();
                    }),
                next => client.deleteBucket(bucketName, logger, err => next(err)),
            ],
            done,
        );
    });

    describe('MongoClientInterface, putObjectVerCase3 error handling', () => {
        const bucketName = 'test-bucket-error';
        let collection;

        beforeEach(done => {
            createBucket(client, bucketName, true, err => {
                if (err) {
                    return done(err);
                }
                collection = client.getCollection(bucketName);
                return done();
            });
        });

        afterEach(done => {
            client.deleteBucket(bucketName, logger, err => {
                if (err) {
                    logger.error('Failed to delete bucket in cleanup', { error: err });
                }
                done();
            });
        });

        it('should handle MongoDB find error in putObjectVerCase3 directly', done => {
            const objName = 'test-object';
            const versionId = 'test-version-id';
            const objMD = new ObjectMD()
                .setKey(objName)
                .setDataStoreName('us-east-1')
                .setContentLength(100)
                .setLastModified(new Date());

            const originalFind = collection.find;
            collection.find = () => ({ toArray: () => Promise.reject(new Error('Simulated MongoDB error')) });

            const params = {
                vFormat: BucketVersioningKeyFormat.v1,
                versionId,
                repairMaster: false,
                versioning: false,
                needOplogUpdate: false,
                originOp: 'test',
                conditions: {},
            };

            // Call putObjectVerCase3 directly
            client.putObjectVerCase3(
                collection,
                bucketName,
                objName,
                objMD.getValue(),
                params,
                logger,
                (err, result) => {
                    collection.find = originalFind;

                    try {
                        assert(err, 'Expected an error to be returned');
                        assert.strictEqual(err.code, 500, 'Expected 500');
                        assert(!result, 'Expected no result on error');
                        done();
                    } catch (assertionError) {
                        done(assertionError);
                    }
                },
            );
        });
    });

    it('should create a bucket with a very large quota and retrieve it correctly', done => {
        const bucketName = 'test-bucket-large-quota';
        const largeQuota = '9223372036854775807'; // Max signed 64-bit integer (2^63 - 1)

        async.waterfall(
            [
                next => {
                    const bucketMD = BucketInfo.fromObj({
                        _name: bucketName,
                        _owner: 'testowner',
                        _ownerDisplayName: 'testdisplayname',
                        _creationDate: new Date().toJSON(),
                        _acl: {
                            Canned: 'private',
                            FULL_CONTROL: [],
                            WRITE: [],
                            WRITE_ACP: [],
                            READ: [],
                            READ_ACP: [],
                        },
                        _mdBucketModelVersion: 10,
                        _transient: false,
                        _deleted: false,
                        _serverSideEncryption: null,
                        _versioningConfiguration: null,
                        _locationConstraint: 'us-east-1',
                        _quotaMax: largeQuota,
                    });
                    client.createBucket(bucketName, bucketMD, logger, err => next(err));
                },
                next =>
                    client.getBucketAttributes(bucketName, logger, (err, bucketMd) => {
                        if (err) {
                            return next(err);
                        }
                        const retrievedQuota = bucketMd._quotaMax;
                        assert.strictEqual(
                            retrievedQuota.toString(),
                            largeQuota,
                            'Quota should match the large value set during creation',
                        );
                        return next();
                    }),
                next => client.deleteBucket(bucketName, logger, err => next(err)),
            ],
            done,
        );
    });

    it('should create a bucket with VeeamSOSApi CapacityInfo and retrieve it correctly', done => {
        const bucketName = 'test-bucket-veeam-capacity';
        const veeamCapacity = {
            Capacity: '1000000000000000000',
            Available: '500000000000000000',
            Used: '500000000000000000',
            LastModified: new Date().toISOString(),
        };
        const expectedACL = {
            Canned: 'private',
            FULL_CONTROL: [],
            WRITE: [],
            WRITE_ACP: [],
            READ: [],
            READ_ACP: [],
        };

        async.waterfall(
            [
                next => {
                    const bucketMD = BucketInfo.fromObj({
                        _name: bucketName,
                        _owner: 'testowner',
                        _ownerDisplayName: 'testdisplayname',
                        _creationDate: new Date().toJSON(),
                        _acl: expectedACL,
                        _mdBucketModelVersion: 10,
                        _transient: false,
                        _deleted: false,
                        _serverSideEncryption: null,
                        _versioningConfiguration: null,
                        _locationConstraint: 'us-east-1',
                        _capabilities: {
                            VeeamSOSApi: {
                                SOSApiMode: 'enabled',
                                CapacityInfo: veeamCapacity,
                            },
                        },
                        _quotaMax: '0',
                    });
                    client.createBucket(bucketName, bucketMD, logger, err => next(err));
                },
                next => {
                    client.getBucketAttributes(bucketName, logger, (err, bucketInfo) => {
                        next(err, bucketInfo);
                    });
                },
            ],
            (err, bucketInfo) => {
                assert.ifError(err);
                assert.ok(bucketInfo, 'BucketInfo should be retrieved');

                const retrievedCapabilities = bucketInfo.getCapabilities();
                assert.ok(retrievedCapabilities, 'Capabilities should exist');
                assert.ok(retrievedCapabilities.VeeamSOSApi, 'VeeamSOSApi capabilities should exist');

                const retrievedCapacityInfo = retrievedCapabilities.VeeamSOSApi.CapacityInfo;
                assert.ok(retrievedCapacityInfo, 'VeeamSOSApi.CapacityInfo should exist');

                assert.strictEqual(typeof retrievedCapacityInfo.Capacity, 'bigint', 'Capacity should be a bigint');
                assert.strictEqual(
                    retrievedCapacityInfo.Capacity.toString(),
                    veeamCapacity.Capacity,
                    'Capacity value mismatch',
                );

                assert.strictEqual(typeof retrievedCapacityInfo.Available, 'bigint', 'Available should be a bigint');
                assert.strictEqual(
                    retrievedCapacityInfo.Available.toString(),
                    veeamCapacity.Available,
                    'Available value mismatch',
                );

                assert.strictEqual(typeof retrievedCapacityInfo.Used, 'bigint', 'Used should be a bigint');
                assert.strictEqual(retrievedCapacityInfo.Used.toString(), veeamCapacity.Used, 'Used value mismatch');

                assert.strictEqual(
                    retrievedCapacityInfo.LastModified,
                    veeamCapacity.LastModified,
                    'LastModified value mismatch',
                );
                done();
            },
        );
    });
});

describe('MongoClientInterface, updateDeleteMaster', () => {
    it('Should return delete operation', done => {
        const op = mongoTestClient.updateDeleteMaster('metadata.bucket', true, 'v1', {}, {}, true);
        assert.deepStrictEqual(op, { name: 'deleteOne', namespace: 'metadata.bucket', filter: {} });
        return done();
    });

    it('Should return update operation (no delete marker v1)', done => {
        const op = mongoTestClient.updateDeleteMaster('metadata.bucket', false, 'v1', {}, {}, true);
        assert.strictEqual(op.name, 'updateOne');
        return done();
    });

    it('Should return update operation (v0)', done => {
        const op = mongoTestClient.updateDeleteMaster('metadata.bucket', true, 'v0', {}, {}, true);
        assert.deepStrictEqual(op, {
            name: 'updateOne',
            namespace: 'metadata.bucket',
            filter: {},
            update: {},
            upsert: true,
        });
        return done();
    });

    it('Should return update operation (no delete marker v0)', done => {
        const op = mongoTestClient.updateDeleteMaster('metadata.bucket', false, 'v0', {}, {}, true);
        assert.strictEqual(op.name, 'updateOne');
        return done();
    });
});

describe('MongoClientInterface, getUUID', () => {
    let sandbox;

    beforeEach(() => {
        sandbox = sinon.createSandbox();
    });

    afterEach(() => {
        sandbox.restore();
    });

    it('Should return error if writeUUIDIfNotExists fails', done => {
        sandbox.stub(mongoTestClient, 'writeUUIDIfNotExists').callsFake((uuid, log, cb) => {
            cb({ is: { InternalError: true } });
        });

        mongoTestClient.getUUID(logger, err => {
            assert(err);
            done();
        });
    });

    it('Should return error if writeUUIDIfNotExists result is not acknowledged', done => {
        sandbox.stub(mongoTestClient, 'writeUUIDIfNotExists').callsFake((uuid, log, cb) => {
            cb(errors.InternalError);
        });

        mongoTestClient.getUUID(logger, err => {
            assert(err);
            assert(err.is.InternalError);
            done();
        });
    });

    it('Should return uuid', done => {
        sandbox.stub(mongoTestClient, 'writeUUIDIfNotExists').callsFake((uuid, log, cb) => {
            cb();
        });

        sandbox.stub(mongoTestClient, 'readUUID').callsFake((log, cb) => {
            cb(null, 'uuid');
        });

        mongoTestClient.getUUID(logger, (err, uuid) => {
            assert.ifError(err);
            assert.strictEqual(typeof uuid, 'string');
            done();
        });
    });
});

describe('MongoClientInterface, putObjectVerCase2', () => {
    const bucketName = 'test-bucket-putvercase2';
    let client;
    let collection;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(err => {
            if (err) {
                return done(err);
            }
            return createBucket(client, bucketName, true, err => {
                if (err) {
                    return done(err);
                }
                collection = client.getCollection(bucketName);
                return done();
            });
        });
    });

    afterEach(done => {
        sandbox.restore();
        if (client) {
            client.deleteBucket(bucketName, logger, () => {
                client.close(done);
            });
        } else {
            done();
        }
    });

    it('should handle MongoDB updateOne error in putObjectVerCase2', done => {
        const objName = 'test-object';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        sandbox.stub(collection, 'updateOne').rejects(new Error('Simulated MongoDB error'));

        const params = {
            vFormat: BucketVersioningKeyFormat.v1,
            versionId: '',
            repairMaster: false,
            versioning: false,
            needOplogUpdate: false,
            originOp: 'test',
            conditions: {},
        };

        client.putObjectVerCase2(collection, bucketName, objName, objMD.getValue(), params, logger, (err, result) => {
            try {
                assert(err, 'Expected an error to be returned');
                assert.strictEqual(err.code, 500, 'Expected 500 error code');
                assert(!result, 'Expected no result on error');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

describe('MongoClientInterface, putObjectVerCase4', () => {
    const bucketName = 'test-bucket-putvercase4';
    let client;
    let collection;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(err => {
            if (err) {
                return done(err);
            }

            client.putObjectVerCase4Promised = promisify(client.putObjectVerCase4).bind(client);

            return createBucket(client, bucketName, true, err => {
                if (err) {
                    return done(err);
                }
                collection = client.getCollection(bucketName);
                return done();
            });
        });
    });

    afterEach(done => {
        sandbox.restore();
        if (client) {
            client.deleteBucket(bucketName, logger, () => {
                client.close(done);
            });
        } else {
            done();
        }
    });

    it('should handle updateOne error in putObjectVerCase4', done => {
        const objName = 'test-object';
        const versionId = 'test-version-id';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        sandbox.stub(collection, 'updateOne').rejects(new Error('Simulated MongoDB error'));

        const params = {
            vFormat: BucketVersioningKeyFormat.v1,
            versionId,
            repairMaster: true,
            versioning: true,
            needOplogUpdate: false,
            originOp: 'test',
            conditions: {},
        };

        client.putObjectVerCase4(collection, bucketName, objName, objMD.getValue(), params, logger, (err, result) => {
            try {
                assert(err, 'Expected an error to be returned');
                assert.strictEqual(err.code, 500, 'Expected 500 error code');
                assert(!result, 'Expected no result on error');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle getLatestVersion error in putObjectVerCase4', done => {
        const objName = 'test-object';
        const versionId = 'test-version-id';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        sandbox.stub(client, 'getLatestVersion').callsFake((c, objName, vFormat, log, cb) => {
            cb(errors.InternalError);
        });

        const params = {
            vFormat: BucketVersioningKeyFormat.v1,
            versionId,
            repairMaster: true,
            versioning: true,
            needOplogUpdate: false,
            originOp: 'test',
            conditions: {},
        };

        client.putObjectVerCase4(collection, bucketName, objName, objMD.getValue(), params, logger, (err, result) => {
            try {
                assert(err, 'Expected an error to be returned');
                assert.strictEqual(err.code, 500, 'Expected 500 error code');
                assert(!result, 'Expected no result on error');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle bulkWrite error in putObjectVerCase4', done => {
        const objName = 'test-object';
        const versionId = 'test-version-id';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        const updateOneStub = sandbox.stub(collection, 'updateOne').resolves({ modifiedCount: 1 });

        sandbox.stub(client, 'getLatestVersion').callsFake((c, objName, vFormat, log, cb) => {
            cb(null, objMD.getValue());
        });

        sandbox.stub(client.client, 'bulkWrite').rejects(new Error('Simulated bulkWrite error'));

        const params = {
            vFormat: BucketVersioningKeyFormat.v1,
            versionId,
            repairMaster: true,
            versioning: true,
            needOplogUpdate: false,
            originOp: 'test',
            conditions: {},
        };

        client.putObjectVerCase4(collection, bucketName, objName, objMD.getValue(), params, logger, (err, result) => {
            try {
                assert(err, 'Expected an error to be returned');
                assert.strictEqual(err.code, 500, 'Expected 500 error code');
                assert(!result, 'Expected no result on error');
                assert(updateOneStub.calledOnce, 'Expected updateOne to be called');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle duplicate key error in putObjectVerCase4 bulkWrite gracefully', done => {
        const objName = 'test-object';
        const versionId = 'test-version-id';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        sandbox.stub(collection, 'updateOne').resolves({ modifiedCount: 1 });

        const objVal = objMD.getValue();
        objVal.versionId = versionId;
        sandbox.stub(client, 'getLatestVersion').callsFake((c, objName, vFormat, log, cb) => {
            cb(null, objVal);
        });

        const duplicateKeyError = new MongoClientBulkWriteError({ message: 'write error' });
        duplicateKeyError.writeErrors.set(0, { code: 11000, message: 'E11000 duplicate key error' });
        const bulkWrite = sandbox.stub(client.client, 'bulkWrite').rejects(duplicateKeyError);

        const params = {
            vFormat: BucketVersioningKeyFormat.v1,
            versionId,
            repairMaster: true,
            versioning: true,
            needOplogUpdate: false,
            originOp: 'test',
            conditions: {},
        };

        client.putObjectVerCase4(collection, bucketName, objName, objMD.getValue(), params, logger, (err, result) => {
            try {
                assert(!err, 'Expected no error for duplicate key');
                assert(bulkWrite.calledOnce, 'Expected the master write to fail');
                assert(result, 'Expected result for duplicate key');
                assert.strictEqual(result, `{"versionId": "${versionId}"}`, 'Expected versionId in result');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle missing versionId ($exists: false) in putObjectVerCase4 to update master', async () => {
        const objName = 'test-object';
        const versionId = 'test-version-id';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        const updateOneStub = sandbox.stub(collection, 'updateOne').resolves({ modifiedCount: 1 });

        sandbox.stub(client, 'getLatestVersion').callsFake((c, objName, vFormat, log, cb) => {
            cb(null, objMD.getValue());
        });

        const bulkWriteStub = sandbox.stub(client.client, 'bulkWrite').resolves({
            modifiedCount: 1,
            upsertedCount: 1,
            matchedCount: 1,
        });

        const params = {
            vFormat: BucketVersioningKeyFormat.v1,
            versionId,
            repairMaster: true,
            versioning: true,
            needOplogUpdate: false,
            originOp: 'test',
            conditions: {},
        };

        const result = await client.putObjectVerCase4Promised(
            collection,
            bucketName,
            objName,
            objMD.getValue(),
            params,
            logger,
        );

        assert(result, 'Expected result on success');
        assert.strictEqual(result, '{"versionId": "undefined"}', 'Expected versionId in result');
        assert(updateOneStub.calledOnce, 'Expected updateOne to be called');
        assert(bulkWriteStub.calledOnce, 'Expected bulkWrite to be called');
        const bulkOps = bulkWriteStub.firstCall.args[0];
        const masterUpdateOp = bulkOps.find(
            op => op.name === 'updateOne' && op.filter._id === formatMasterKey(objName, BucketVersioningKeyFormat.v1),
        );
        assert(masterUpdateOp, 'Expected master update operation');
        assert(
            masterUpdateOp.filter.$or[0]['value.versionId'].$exists === false,
            'Expected filter to check for non-existing versionId',
        );
    });
});

describe('MongoClientInterface, putObjectNoVer', () => {
    const bucketName = 'test-bucket-putnover';
    let client;
    let collection;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(err => {
            if (err) {
                return done(err);
            }
            return createBucket(client, bucketName, false, err => {
                if (err) {
                    return done(err);
                }
                collection = client.getCollection(bucketName);
                return done();
            });
        });
    });

    afterEach(done => {
        sandbox.restore();
        if (client) {
            client.deleteBucket(bucketName, logger, () => {
                client.close(done);
            });
        } else {
            done();
        }
    });

    it('should handle MongoDB updateOne error in putObjectNoVer', done => {
        const objName = 'test-object';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        sandbox.stub(collection, 'updateOne').rejects(new Error('Simulated MongoDB error'));

        const params = {
            vFormat: BucketVersioningKeyFormat.v0,
            needOplogUpdate: false,
            conditions: {},
        };

        client.putObjectNoVer(collection, bucketName, objName, objMD.getValue(), params, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert.strictEqual(err.code, 500, 'Expected 500 error code');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

describe('MongoClientInterface, putObjectNoVerWithOplogUpdate', () => {
    const bucketName = 'test-bucket-putnover-oplog';
    let client;
    let collection;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(err => {
            if (err) {
                return done(err);
            }
            return createBucket(client, bucketName, false, err => {
                if (err) {
                    return done(err);
                }
                collection = client.getCollection(bucketName);
                return done();
            });
        });
    });

    afterEach(done => {
        sandbox.restore();
        if (client) {
            client.deleteBucket(bucketName, logger, () => {
                client.close(done);
            });
        } else {
            done();
        }
    });

    it('should mark the current object and write the new value in one bulkWrite', done => {
        const objName = 'test-object-oplog';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        client.putObject(
            bucketName,
            objName,
            objMD.getValue(),
            {
                vFormat: BucketVersioningKeyFormat.v0,
                versioning: false,
                versionId: '',
                repairMaster: false,
                needOplogUpdate: false,
                originOp: 'test',
                conditions: {},
            },
            logger,
            err => {
                if (err) {
                    return done(err);
                }

                // the bucket is created with the default key format, which is
                // what putObject above resolved and wrote the master under
                const params = {
                    vFormat: BucketVersioningKeyFormat.v1,
                    needOplogUpdate: true,
                    originOp: 'test',
                    conditions: {},
                };
                const newMD = new ObjectMD()
                    .setKey(objName)
                    .setDataStoreName('us-east-2')
                    .setContentLength(200)
                    .setLastModified(new Date());

                return client.putObjectNoVerWithOplogUpdate(
                    collection,
                    bucketName,
                    objName,
                    newMD.getValue(),
                    params,
                    logger,
                    err => {
                        if (err) {
                            return done(err);
                        }
                        return collection
                            .findOne({ _id: formatMasterKey(objName, BucketVersioningKeyFormat.v1) })
                            .then(doc => {
                                assert.strictEqual(doc.value['content-length'], 200);
                                assert.strictEqual(doc.value.deleted, undefined);
                                done();
                            })
                            .catch(done);
                    },
                );
            },
        );
    });

    it('should handle bulkWrite error in putObjectNoVerWithOplogUpdate', done => {
        const objName = 'test-object-oplog-bulkwrite';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        client.putObject(
            bucketName,
            objName,
            objMD.getValue(),
            {
                vFormat: BucketVersioningKeyFormat.v0,
                versioning: false,
                versionId: '',
                repairMaster: false,
                needOplogUpdate: false,
                originOp: 'test',
                conditions: {},
            },
            logger,
            err => {
                if (err) {
                    return done(err);
                }

                sandbox.stub(client.client, 'bulkWrite').rejects(new Error('Simulated bulkWrite error'));

                const params = {
                    vFormat: BucketVersioningKeyFormat.v0,
                    needOplogUpdate: true,
                    originOp: 'test',
                    conditions: {},
                };

                return client.putObjectNoVerWithOplogUpdate(
                    collection,
                    bucketName,
                    objName,
                    objMD.getValue(),
                    params,
                    logger,
                    err => {
                        try {
                            assert(err, 'Expected an error to be returned');
                            assert.strictEqual(err.code, 500, 'Expected 500 error code');
                            done();
                        } catch (assertionError) {
                            done(assertionError);
                        }
                    },
                );
            },
        );
    });

    it('should not create the object when there is none to mark', done => {
        const objName = 'test-object-oplog-nosuchkey';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        const params = {
            vFormat: BucketVersioningKeyFormat.v0,
            needOplogUpdate: true,
            originOp: 'test',
            conditions: {},
        };

        client.putObjectNoVerWithOplogUpdate(collection, bucketName, objName, objMD.getValue(), params, logger, err => {
            assert.strictEqual(err.is.InternalError, true);
            return collection
                .findOne({ _id: formatMasterKey(objName, BucketVersioningKeyFormat.v0) })
                .then(doc => {
                    assert.strictEqual(doc, null);
                    done();
                })
                .catch(done);
        });
    });
});

describe('MongoClientInterface, getBucketVFormat', () => {
    let client;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        sandbox.restore();
        if (client) {
            client.close(done);
        } else {
            done();
        }
    });

    it('should handle MongoDB findOne error in getBucketVFormat', done => {
        const bucketName = 'test-bucket-vformat-error';
        const mockCollection = {
            findOne: sandbox.stub().rejects(new Error('Simulated MongoDB error')),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.getBucketVFormat(bucketName, logger, (err, vFormat) => {
            try {
                assert(err, 'Expected an error to be returned');
                assert.strictEqual(err.code, 500, 'Expected 500 error code');
                assert(!vFormat, 'Expected no vFormat on error');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    [
        ['the users bucket', constants.usersBucket],
        ['PENSIEVE', 'PENSIEVE'],
        ['an MPU shadow bucket', `${constants.mpuBucketPrefix}test-bucket-vformat`],
    ].forEach(([description, bucketName]) => {
        it(`should know the key format of ${description} without reading it`, done => {
            client.bucketVFormatCache.remove(bucketName);
            const findOne = sandbox.spy(Collection.prototype, 'findOne');
            client.getBucketVFormat(bucketName, logger, (err, vFormat) => {
                assert.ifError(err);
                assert.strictEqual(vFormat, BucketVersioningKeyFormat.v0);
                assert.strictEqual(findOne.callCount, 0);
                done();
            });
        });
    });

    it('should read an object from an MPU shadow bucket with a single find', done => {
        const bucketName = `${constants.mpuBucketPrefix}test-bucket-vformat`;
        const objName = 'test-object';
        // shadow buckets are v0 whatever the default
        client.defaultBucketKeyFormat = BucketVersioningKeyFormat.v1;
        async.series(
            [
                next => createBucket(client, bucketName, false, next),
                next => client.putObject(bucketName, objName, makeObjectMD(objName), {}, logger, err => next(err)),
                next => {
                    client.bucketVFormatCache.remove(bucketName);
                    const aggregate = sandbox.spy(Collection.prototype, 'aggregate');
                    const find = sandbox.spy(Collection.prototype, 'find');
                    client.getObject(bucketName, objName, null, logger, (err, res) => {
                        assert.ifError(err);
                        assert.strictEqual(res.key, objName);
                        assert.strictEqual(aggregate.callCount, 0);
                        assert.strictEqual(find.callCount, 1);
                        next();
                    });
                },
                next => client.deleteBucket(bucketName, logger, next),
            ],
            done,
        );
    });

    it('should not cache the key format of an MPU shadow bucket', done => {
        const bucketName = `${constants.mpuBucketPrefix}test-bucket-vformat-nocache`;
        async.series(
            [
                next => createBucket(client, bucketName, false, next),
                next => {
                    assert.strictEqual(client.bucketVFormatCache.get(bucketName), undefined);
                    client.getBucketAttributes(bucketName, logger, err => {
                        assert.ifError(err);
                        assert.strictEqual(client.bucketVFormatCache.get(bucketName), undefined);
                        next();
                    });
                },
                next => client.deleteBucket(bucketName, logger, next),
            ],
            done,
        );
    });

    it('should read only the key format of the bucket', done => {
        const bucketName = 'test-bucket-vformat-projection';
        client.defaultBucketKeyFormat = BucketVersioningKeyFormat.v1;
        async.series(
            [
                next => createBucket(client, bucketName, false, next),
                next => {
                    client.bucketVFormatCache.remove(bucketName);
                    const findOne = sandbox.spy(Collection.prototype, 'findOne');
                    client.getBucketVFormat(bucketName, logger, (err, vFormat) => {
                        assert.ifError(err);
                        assert.strictEqual(vFormat, BucketVersioningKeyFormat.v1);
                        assert.deepStrictEqual(findOne.firstCall.args[1].projection, { vFormat: 1 });
                        assert.strictEqual(client.bucketVFormatCache.get(bucketName), BucketVersioningKeyFormat.v1);
                        next();
                    });
                },
                next => client.deleteBucket(bucketName, logger, next),
            ],
            done,
        );
    });

    it('should cache the key format read by getBucketAttributes', done => {
        const bucketName = 'test-bucket-vformat-attributes';
        client.defaultBucketKeyFormat = BucketVersioningKeyFormat.v1;
        async.series(
            [
                next => createBucket(client, bucketName, false, next),
                next => {
                    client.bucketVFormatCache.remove(bucketName);
                    client.getBucketAttributes(bucketName, logger, err => {
                        assert.ifError(err);
                        assert.strictEqual(client.bucketVFormatCache.get(bucketName), BucketVersioningKeyFormat.v1);
                        next();
                    });
                },
                next => client.deleteBucket(bucketName, logger, next),
            ],
            done,
        );
    });

    it('should not cache the key formats read by getBucketInfos', done => {
        const bucketName = 'test-bucket-vformat-infos';
        async.series(
            [
                next => createBucket(client, bucketName, false, next),
                next => {
                    client.bucketVFormatCache.remove(bucketName);
                    client.getBucketInfos(logger, (err, res) => {
                        assert.ifError(err);
                        assert(res.bucketInfos.some(bucketInfo => bucketInfo.getName() === bucketName));
                        assert.strictEqual(client.bucketVFormatCache.get(bucketName), undefined);
                        next();
                    });
                },
                next => client.deleteBucket(bucketName, logger, next),
            ],
            done,
        );
    });

    const malformedBucket = { ...baseBucket.makeSerializable(), versioningConfiguration: { Status: 'Bogus' } };

    it('should return an InternalError once when the bucket document is malformed', done => {
        sandbox.stub(client, 'getCollection').returns({
            findOne: () => Promise.resolve({ _id: 'test-bucket-malformed', value: malformedBucket }),
        });
        client.getBucketAttributes('test-bucket-malformed', logger, err => {
            assert(err?.is.InternalError, 'Expected InternalError');
            done();
        });
    });

    it('should return an InternalError from getBucketInfos when a bucket document is malformed', done => {
        const bucketName = 'test-bucket-infos-malformed';
        async.series(
            [
                next => createBucket(client, bucketName, false, next),
                next => {
                    sandbox.stub(client, 'getCollection').returns({
                        findOne: () => Promise.resolve({ _id: bucketName, value: malformedBucket }),
                    });
                    client.getBucketInfos(logger, err => {
                        sandbox.restore();
                        assert(err?.is.InternalError, 'Expected InternalError');
                        next();
                    });
                },
                next => client.deleteBucket(bucketName, logger, next),
            ],
            done,
        );
    });
});

describe('MongoClientInterface, readUUID', () => {
    let client;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        sandbox.restore();
        if (client) {
            client.close(done);
        } else {
            done();
        }
    });

    it('should handle MongoDB findOne error in readUUID', done => {
        const mockCollection = {
            findOne: sandbox.stub().rejects(new Error('Simulated MongoDB error')),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.readUUID(logger, (err, uuid) => {
            try {
                assert(err, 'Expected an error to be returned');
                assert.strictEqual(err.code, 500, 'Expected 500 error code');
                assert(!uuid, 'Expected no UUID on error');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

describe('MongoClientInterface, initializeBucketCapacity', () => {
    let client;
    let sandbox;

    beforeEach(async () => {
        sandbox = sinon.createSandbox();
        client = createClient();
        await promisify(client.setup).bind(client)();
    });

    afterEach(async () => {
        sandbox.restore();
        if (client) {
            await promisify(client.close).bind(client)();
        }
    });

    it('should insert a zero-value bucket capacity document', async () => {
        const bucketName = 'init-capacity-bucket';
        const creationDate = new Date('2023-03-08T14:13:28.000Z').toJSON();
        const expectedId = `bucket_${bucketName}_${new Date(creationDate).getTime()}`;
        await promisify(client.initializeBucketCapacity).bind(client)(bucketName, creationDate, logger);
        const doc = await client.getCollection('__infostore').findOne({ _id: expectedId });
        assert(doc, 'Expected the capacity document to be inserted');
        assert.strictEqual(doc.usedCapacity.current, 0);
        assert.strictEqual(doc.usedCapacity.nonCurrent, 0);
        assert.strictEqual(doc.objectCount.current, 0);
        assert.strictEqual(doc.objectCount.deleteMarker, 0);
        assert(doc.measuredOn, 'Expected measuredOn to be set');
    });

    it('should not overwrite an existing capacity document (idempotent)', async () => {
        const bucketName = 'existing-capacity-bucket';
        const creationDate = new Date('2023-03-08T14:13:28.000Z').toJSON();
        const expectedId = `bucket_${bucketName}_${new Date(creationDate).getTime()}`;
        const coll = client.getCollection('__infostore');
        await coll.insertOne({
            _id: expectedId,
            measuredOn: new Date().toJSON(),
            usedCapacity: { current: 12345, nonCurrent: 0 },
            objectCount: { current: 7, deleteMarker: 0 },
        });
        await promisify(client.initializeBucketCapacity).bind(client)(bucketName, creationDate, logger);
        const doc = await coll.findOne({ _id: expectedId });
        assert.strictEqual(doc.usedCapacity.current, 12345, 'Existing capacity must not be overwritten');
        assert.strictEqual(doc.objectCount.current, 7);
    });

    it('should return InternalError when the update fails', async () => {
        const mockCollection = {
            updateOne: sandbox.stub().rejects(new Error('Simulated MongoDB error')),
        };
        sandbox.stub(client, 'getCollection').returns(mockCollection);
        await assert.rejects(
            promisify(client.initializeBucketCapacity).bind(client)('b', new Date().toJSON(), logger),
            err => err.code === 500,
        );
    });

    it('should return InternalError when creationDate is invalid', async () => {
        await assert.rejects(
            promisify(client.initializeBucketCapacity).bind(client)('b', 'not-a-date', logger),
            err => err.code === 500,
        );
    });

    it('should return InternalError when the infostore collection is unavailable', async () => {
        sandbox.stub(client, 'getCollection').returns(null);
        await assert.rejects(
            promisify(client.initializeBucketCapacity).bind(client)('b', new Date().toJSON(), logger),
            err => err.code === 500,
        );
    });
});

describe('MongoClientInterface, writeUUIDIfNotExists', () => {
    let client;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        sandbox.restore();
        if (client) {
            client.close(done);
        } else {
            done();
        }
    });

    it('should handle MongoDB insertOne error in writeUUIDIfNotExists', done => {
        const mockCollection = {
            insertOne: sandbox.stub().rejects(new Error('Simulated MongoDB error')),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.writeUUIDIfNotExists('test-uuid', logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert.strictEqual(err.code, 500, 'Expected 500 error code');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle duplicate key error in writeUUIDIfNotExists correctly', done => {
        const duplicateKeyError = new Error('Duplicate key error');
        duplicateKeyError.code = 11000;

        const mockCollection = {
            insertOne: sandbox.stub().rejects(duplicateKeyError),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.writeUUIDIfNotExists('test-uuid', logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert.strictEqual(err.code, 409, 'Expected KeyAlreadyExists error');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle unacknowledged response in writeUUIDIfNotExists', done => {
        const mockCollection = {
            insertOne: sandbox.stub().resolves({
                acknowledged: false,
            }),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.writeUUIDIfNotExists('test-uuid', logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is && err.is.InternalError, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle null response in writeUUIDIfNotExists', done => {
        const mockCollection = {
            insertOne: sandbox.stub().resolves(null),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.writeUUIDIfNotExists('test-uuid', logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is && err.is.InternalError, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should succeed with acknowledged response in writeUUIDIfNotExists', done => {
        const mockCollection = {
            insertOne: sandbox.stub().resolves({
                acknowledged: true,
            }),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.writeUUIDIfNotExists('test-uuid', logger, err => {
            try {
                assert.ifError(err, 'Expected no error to be returned');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

describe('MongoClientInterface, getObject', () => {
    let client;
    let sandbox;
    const bucketName = 'test-bucket-getobject';
    const objName = 'test-object';

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(err => {
            if (err) {
                return done(err);
            }
            return createBucket(client, bucketName, true, done);
        });
    });

    afterEach(done => {
        sandbox.restore();
        if (client) {
            client.deleteBucket(bucketName, logger, () => {
                client.close(done);
            });
        } else {
            done();
        }
    });

    it('should handle MongoDB aggregate error in getObject', done => {
        client.bucketVFormatCache.remove(bucketName);
        sandbox.stub(client.db, 'aggregate').returns({
            toArray: () => Promise.reject(new Error('Simulated MongoDB error')),
        });

        client.getObject(bucketName, objName, null, logger, err => {
            assert(err?.is.InternalError, 'Expected InternalError');
            done();
        });
    });

    it('should handle MongoDB find error in getObject', done => {
        const originalGetCollection = client.getCollection;
        client.getCollection = name => {
            const collection = originalGetCollection.call(client, name);
            const toArray = () => Promise.reject(new Error('Simulated MongoDB error'));
            collection.find = () => ({ sort: () => ({ limit: () => ({ toArray }) }) });
            return collection;
        };

        client.getObject(bucketName, objName, null, logger, err => {
            client.getCollection = originalGetCollection;

            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is.InternalError, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

describe('MongoClientInterface, getBucketAndObject', () => {
    const bucketName = 'test-bucket-getbucketandobject';
    const objName = 'test-object';
    const versionParams = { versioning: true, versionId: null, repairMaster: null };
    let client;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        sandbox.restore();
        client.close(done);
    });

    it('should map the users bucket to its collection name', () => {
        assert.strictEqual(client.getCollectionName(constants.usersBucket), '__usersbucket');
        assert.strictEqual(client.getCollectionName(bucketName), bucketName);
    });

    it('should return NoSuchBucket when the bucket does not exist', done => {
        client.getBucketAndObject('non-existent-bucket', objName, {}, logger, (err, res) => {
            assert(err?.is.NoSuchBucket, 'Expected NoSuchBucket');
            assert.strictEqual(res, undefined);
            done();
        });
    });

    it('should return an InternalError when the aggregation fails', done => {
        sandbox.stub(client, 'getCollection').returns({
            aggregate: () => ({ toArray: () => Promise.reject(new Error('Simulated MongoDB error')) }),
        });

        client.getBucketAndObject(bucketName, objName, {}, logger, err => {
            assert(err?.is.InternalError, 'Expected InternalError');
            done();
        });
    });

    it('should return an InternalError when the bucket document is malformed', done => {
        // what a capability write leaves behind when it races with the bucket deletion
        const doc = {
            _id: bucketName,
            value: { capabilities: { VeeamSOSApi: { CapacityInfo: { Capacity: 1, Available: 1, Used: 0 } } } },
            obj: [],
        };
        sandbox.stub(client, 'getCollection').returns({
            aggregate: () => ({ toArray: () => Promise.resolve([doc]) }),
        });

        client.getBucketAndObject(bucketName, objName, {}, logger, err => {
            assert(err?.is.InternalError, 'Expected InternalError');
            done();
        });
    });

    it('should return the same bucket metadata as getBucketAttributes', done => {
        const capabilityValue = {
            Capacity: 1099511627776000n,
            Available: 1n,
            Used: 0n,
            LastModified: '2021-09-29T14:00:00.000Z',
        };
        async.series(
            [
                next => createBucket(client, bucketName, true, next),
                next => {
                    const bucketMD = BucketInfo.fromObj(baseBucket);
                    bucketMD._name = bucketName;
                    bucketMD.setQuota(1099511627776000n);
                    client.putBucketAttributes(bucketName, bucketMD, logger, next);
                },
                next =>
                    client.putBucketAttributesCapabilities(
                        bucketName,
                        'VeeamSOSApi',
                        'CapacityInfo',
                        capabilityValue,
                        logger,
                        next,
                    ),
                next =>
                    client.getBucketAttributes(bucketName, logger, (err, bucketInfo) => {
                        assert.ifError(err);
                        client.getBucketAndObject(bucketName, objName, {}, logger, (err, res) => {
                            assert.ifError(err);
                            assert.strictEqual(res.bucket.serialize(), BucketInfo.fromObj(bucketInfo).serialize());
                            next();
                        });
                    }),
                next => client.deleteBucket(bucketName, logger, next),
            ],
            done,
        );
    });

    it('should look up objects in the users bucket collection', done => {
        const key = 'test-owner-canonical-id..|..test-users-bucket-object';
        async.series(
            [
                next => client.putObject(constants.usersBucket, key, makeObjectMD(key), {}, logger, err => next(err)),
                next =>
                    client.getBucketAndObject(constants.usersBucket, key, {}, logger, (err, res) => {
                        assert.ifError(err);
                        assert.strictEqual(res.bucket.getName(), constants.usersBucket);
                        assert.strictEqual(res.obj.key, key);
                        next();
                    }),
                next => client.deleteObject(constants.usersBucket, key, {}, logger, err => next(err)),
            ],
            done,
        );
    });

    // a cached key format takes the keys of that format alone, otherwise the
    // pipeline picks them from the metastore document
    [BucketVersioningKeyFormat.v0, BucketVersioningKeyFormat.v1]
        .flatMap(vFormat => [
            [vFormat, true],
            [vFormat, false],
        ])
        .forEach(([vFormat, cached]) => {
            describe(`vFormat: ${vFormat}, key format ${cached ? 'cached' : 'not cached'}`, () => {
                const settle = () => {
                    if (!cached) {
                        client.bucketVFormatCache.remove(bucketName);
                    }
                };
                let collection;
                let versionId1;
                let versionId2;

                beforeEach(done => {
                    client.defaultBucketKeyFormat = vFormat;
                    async.series(
                        [
                            next =>
                                createBucket(client, bucketName, true, err => {
                                    if (err) {
                                        return next(err);
                                    }
                                    collection = client.getCollection(bucketName);
                                    return next();
                                }),
                            next =>
                                client.putObject(
                                    bucketName,
                                    objName,
                                    makeObjectMD(objName),
                                    versionParams,
                                    logger,
                                    (err, res) => {
                                        if (err) {
                                            return next(err);
                                        }
                                        versionId1 = JSON.parse(res).versionId;
                                        return next();
                                    },
                                ),
                            next =>
                                client.putObject(
                                    bucketName,
                                    objName,
                                    makeObjectMD(objName),
                                    versionParams,
                                    logger,
                                    (err, res) => {
                                        if (err) {
                                            return next(err);
                                        }
                                        versionId2 = JSON.parse(res).versionId;
                                        settle();
                                        return next();
                                    },
                                ),
                        ],
                        done,
                    );
                });

                afterEach(done => {
                    client.deleteBucket(bucketName, logger, () => done());
                });

                it('should read again when the cached key format is stale', done => {
                    const otherVFormat =
                        vFormat === BucketVersioningKeyFormat.v0
                            ? BucketVersioningKeyFormat.v1
                            : BucketVersioningKeyFormat.v0;
                    client.bucketVFormatCache.add(bucketName, otherVFormat);
                    client.getBucketAndObject(bucketName, objName, {}, logger, (err, res) => {
                        assert.ifError(err);
                        assert.strictEqual(res.obj.versionId, versionId2);
                        assert.strictEqual(client.bucketVFormatCache.get(bucketName), vFormat);
                        done();
                    });
                });

                it('should return the bucket and the master version of the object', done => {
                    client.getBucketAndObject(bucketName, objName, {}, logger, (err, res) => {
                        assert.ifError(err);
                        assert.strictEqual(res.bucket.getName(), bucketName);
                        assert.strictEqual(res.obj.key, objName);
                        assert.strictEqual(res.obj.versionId, versionId2);
                        done();
                    });
                });

                // keys starting with a $ would otherwise be read as a field path or a
                // variable, leaving the master unmatched. The object is put without
                // versioning, so there is no version for the latest lookup to resolve
                // and only a correct master match can answer.
                ['$foo', '$$foo', '$vFormat'].forEach(key => {
                    it(`should match the master of an object whose key is ${key}`, done => {
                        client.putObject(bucketName, key, makeObjectMD(key), {}, logger, err => {
                            assert.ifError(err);
                            settle();
                            client.getBucketAndObject(bucketName, key, {}, logger, (err, res) => {
                                assert.ifError(err);
                                assert.strictEqual(res.obj.key, key);
                                done();
                            });
                        });
                    });
                });

                it('should issue a single query when the object exists', done => {
                    const aggregate = sandbox.spy(Collection.prototype, 'aggregate');
                    const findOne = sandbox.spy(Collection.prototype, 'findOne');
                    const find = sandbox.spy(Collection.prototype, 'find');

                    client.getBucketAndObject(bucketName, objName, {}, logger, err => {
                        assert.ifError(err);
                        assert.strictEqual(aggregate.callCount, 1);
                        assert.strictEqual(findOne.callCount, 0);
                        assert.strictEqual(find.callCount, 0);
                        done();
                    });
                });

                it('should populate the vFormat cache', done => {
                    client.bucketVFormatCache.remove(bucketName);
                    client.getBucketAndObject(bucketName, objName, {}, logger, err => {
                        assert.ifError(err);
                        assert.strictEqual(client.bucketVFormatCache.get(bucketName), vFormat);
                        done();
                    });
                });

                it('should return the bucket only when the object does not exist', done => {
                    client.getBucketAndObject(bucketName, 'non-existent-object', {}, logger, (err, res) => {
                        assert.ifError(err);
                        assert.strictEqual(res.bucket.getName(), bucketName);
                        assert.strictEqual(res.obj, undefined);
                        done();
                    });
                });

                it('should return the requested version of the object', done => {
                    client.getBucketAndObject(bucketName, objName, { versionId: versionId1 }, logger, (err, res) => {
                        assert.ifError(err);
                        assert.strictEqual(res.bucket.getName(), bucketName);
                        assert.strictEqual(res.obj.versionId, versionId1);
                        done();
                    });
                });

                it('should return the bucket only when the version does not exist', done => {
                    client.getBucketAndObject(bucketName, objName, { versionId: '1234567890' }, logger, (err, res) => {
                        assert.ifError(err);
                        assert.strictEqual(res.bucket.getName(), bucketName);
                        assert.strictEqual(res.obj, undefined);
                        done();
                    });
                });

                it('should resolve the latest version when the master is a PHD', done => {
                    collection
                        .updateOne({ _id: formatMasterKey(objName, vFormat) }, { $set: { 'value.isPHD': true } })
                        .then(() => {
                            const aggregate = sandbox.spy(Collection.prototype, 'aggregate');
                            const find = sandbox.spy(Collection.prototype, 'find');
                            client.getBucketAndObject(bucketName, objName, {}, logger, (err, res) => {
                                assert.ifError(err);
                                assert.strictEqual(res.obj.versionId, versionId2);
                                assert.strictEqual(aggregate.callCount, 1);
                                assert.strictEqual(find.callCount, 0);
                                done();
                            });
                        })
                        .catch(done);
                });

                it('should resolve the latest version when there is no master', done => {
                    collection
                        .deleteOne({ _id: formatMasterKey(objName, vFormat) })
                        .then(() => {
                            const aggregate = sandbox.spy(Collection.prototype, 'aggregate');
                            const find = sandbox.spy(Collection.prototype, 'find');
                            client.getBucketAndObject(bucketName, objName, {}, logger, (err, res) => {
                                assert.ifError(err);
                                assert.strictEqual(res.obj.versionId, versionId2);
                                assert.strictEqual(aggregate.callCount, 1);
                                assert.strictEqual(find.callCount, 0);
                                done();
                            });
                        })
                        .catch(done);
                });

                it('should issue a single query when the object does not exist', done => {
                    const aggregate = sandbox.spy(Collection.prototype, 'aggregate');
                    const find = sandbox.spy(Collection.prototype, 'find');

                    client.getBucketAndObject(bucketName, 'non-existent-object', {}, logger, (err, res) => {
                        assert.ifError(err);
                        assert.strictEqual(res.obj, undefined);
                        assert.strictEqual(aggregate.callCount, 1);
                        assert.strictEqual(find.callCount, 0);
                        done();
                    });
                });

                it('should not resolve a latest version flagged for deletion', done => {
                    async.series(
                        [
                            next =>
                                collection
                                    .updateMany({ 'value.key': objName }, { $set: { 'value.deleted': true } })
                                    .then(() => next())
                                    .catch(next),
                            next =>
                                collection
                                    .deleteOne({ _id: formatMasterKey(objName, vFormat) })
                                    .then(() => next())
                                    .catch(next),
                            next => {
                                const find = sandbox.spy(Collection.prototype, 'find');
                                client.getBucketAndObject(bucketName, objName, {}, logger, (err, res) => {
                                    assert.ifError(err);
                                    assert.strictEqual(res.obj, undefined);
                                    assert.strictEqual(find.callCount, 0);
                                    next();
                                });
                            },
                        ],
                        done,
                    );
                });

                it('should return the bucket only when the object is flagged for deletion', done => {
                    collection
                        .updateMany({ 'value.key': objName }, { $set: { 'value.deleted': true } })
                        .then(() =>
                            client.getBucketAndObject(bucketName, objName, {}, logger, (err, res) => {
                                assert.ifError(err);
                                assert.strictEqual(res.bucket.getName(), bucketName);
                                assert.strictEqual(res.obj, undefined);
                                done();
                            }),
                        )
                        .catch(done);
                });

                it('should match a master whose deleted flag is null', done => {
                    collection
                        .updateOne({ _id: formatMasterKey(objName, vFormat) }, { $set: { 'value.deleted': null } })
                        .then(() => {
                            // the fallback would find the same version, so check it is not needed
                            const find = sandbox.spy(Collection.prototype, 'find');
                            client.getBucketAndObject(bucketName, objName, {}, logger, (err, res) => {
                                assert.ifError(err);
                                assert.strictEqual(res.obj.versionId, versionId2);
                                assert.strictEqual(find.callCount, 0);
                                done();
                            });
                        })
                        .catch(done);
                });

                // the cursor's own explain() throws on a connection carrying a write concern
                async function explainStages(params) {
                    const aggregate = sandbox.spy(Collection.prototype, 'aggregate');
                    await promisify(client.getBucketAndObject).bind(client)(bucketName, objName, params, logger);
                    const explain = await client.db.command({
                        explain: { aggregate: '__metastore', pipeline: aggregate.firstCall.args[0], cursor: {} },
                        verbosity: 'executionStats',
                    });
                    const stages = JSON.parse(JSON.stringify(explain)).stages;
                    return stages.find(s => s.$lookup?.as === 'obj');
                }

                it('should join on the _id index', async () => {
                    const lookup = await explainStages({});
                    assert.deepStrictEqual(lookup.indexesUsed, ['_id_']);
                    assert.strictEqual(lookup.collectionScans, 0);
                });

                it('should read the master alone when it answers', async () => {
                    const lookup = await explainStages({});
                    assert.strictEqual(lookup.totalDocsExamined, 1);
                });

                it('should read a single key when a version is requested', async () => {
                    const lookup = await explainStages({ versionId: versionId1 });
                    assert.deepStrictEqual(lookup.indexesUsed, ['_id_']);
                    assert.strictEqual(lookup.collectionScans, 0);
                    assert.strictEqual(lookup.totalDocsExamined, 1);
                });

                // a blocking sort would read every version of the key on each call
                it('should resolve the latest version from index order alone', async () => {
                    const putObject = promisify(client.putObject).bind(client);
                    for (let i = 0; i < 10; i++) {
                        await putObject(bucketName, objName, makeObjectMD(objName), versionParams, logger);
                    }
                    const phd = await collection.updateOne(
                        { _id: formatMasterKey(objName, vFormat) },
                        { $set: { 'value.isPHD': true } },
                    );
                    assert.strictEqual(phd.modifiedCount, 1);
                    settle();

                    const lookup = await explainStages({});
                    assert.deepStrictEqual(lookup.indexesUsed, ['_id_']);
                    assert.strictEqual(lookup.collectionScans, 0);
                    assert.strictEqual(lookup.nReturned, 1);
                    // the master and the latest version, whatever the version count
                    assert.strictEqual(lookup.totalDocsExamined, 2);
                    assert.strictEqual(lookup.totalKeysExamined, 2);
                });
            });
        });
});

describe('MongoClientInterface, getObject vFormat cache', () => {
    const bucketName = 'test-bucket-getobject-vformat';
    const objName = 'test-object';
    const versionParams = { versioning: true, versionId: null, repairMaster: null };
    let client;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        sandbox.restore();
        client.close(done);
    });

    it('should return NoSuchKey when the bucket does not exist', done => {
        const aggregate = sandbox.spy(Db.prototype, 'aggregate');

        client.getObject('non-existent-bucket', objName, null, logger, (err, res) => {
            assert(err?.is.NoSuchKey, 'Expected NoSuchKey');
            assert.strictEqual(res, undefined);
            assert.strictEqual(aggregate.callCount, 1);
            done();
        });
    });

    it('should read a collection with no metastore entry as v0, without caching it', done => {
        const orphanName = 'test-bucket-getobject-no-metastore';
        async.series(
            [
                // writes go through getBucketVFormat(), which takes such a collection as v0
                next => client.putObject(orphanName, objName, makeObjectMD(objName), {}, logger, err => next(err)),
                next => {
                    const aggregate = sandbox.spy(Db.prototype, 'aggregate');
                    const find = sandbox.spy(Collection.prototype, 'find');
                    client.getObject(orphanName, objName, null, logger, (err, res) => {
                        assert.ifError(err);
                        assert.strictEqual(res.key, objName);
                        assert.strictEqual(aggregate.callCount, 1);
                        assert.strictEqual(find.callCount, 0);
                        assert.strictEqual(client.bucketVFormatCache.get(orphanName), undefined);
                        next();
                    });
                },
            ],
            err =>
                client
                    .getCollection(orphanName)
                    .drop()
                    .then(() => done(err), done),
        );
    });

    [BucketVersioningKeyFormat.v0, BucketVersioningKeyFormat.v1].forEach(vFormat => {
        describe(`vFormat: ${vFormat}`, () => {
            let collection;
            let versionId1;
            let versionId2;

            beforeEach(done => {
                client.defaultBucketKeyFormat = vFormat;
                async.series(
                    [
                        next =>
                            createBucket(client, bucketName, true, err => {
                                if (err) {
                                    return next(err);
                                }
                                collection = client.getCollection(bucketName);
                                return next();
                            }),
                        next =>
                            client.putObject(
                                bucketName,
                                objName,
                                makeObjectMD(objName),
                                versionParams,
                                logger,
                                (err, res) => {
                                    if (err) {
                                        return next(err);
                                    }
                                    versionId1 = JSON.parse(res).versionId;
                                    return next();
                                },
                            ),
                        next =>
                            client.putObject(
                                bucketName,
                                objName,
                                makeObjectMD(objName),
                                versionParams,
                                logger,
                                (err, res) => {
                                    if (err) {
                                        return next(err);
                                    }
                                    versionId2 = JSON.parse(res).versionId;
                                    return next();
                                },
                            ),
                        // the bucket and object writes warmed the cache
                        next => {
                            client.bucketVFormatCache.remove(bucketName);
                            return next();
                        },
                    ],
                    done,
                );
            });

            afterEach(done => {
                client.deleteBucket(bucketName, logger, () => done());
            });

            it('should return the master version of the object', done => {
                client.getObject(bucketName, objName, null, logger, (err, res) => {
                    assert.ifError(err);
                    assert.strictEqual(res.key, objName);
                    assert.strictEqual(res.versionId, versionId2);
                    done();
                });
            });

            it('should issue a single aggregation and no findOne', done => {
                const aggregate = sandbox.spy(Db.prototype, 'aggregate');
                const findOne = sandbox.spy(Collection.prototype, 'findOne');
                const find = sandbox.spy(Collection.prototype, 'find');

                client.getObject(bucketName, objName, null, logger, err => {
                    assert.ifError(err);
                    assert.strictEqual(aggregate.callCount, 1);
                    assert.strictEqual(findOne.callCount, 0);
                    assert.strictEqual(find.callCount, 0);
                    done();
                });
            });

            ['$foo', '$$foo', '$vFormat'].forEach(key => {
                it(`should match the master of an object whose key is ${key}`, done => {
                    client.putObject(bucketName, key, makeObjectMD(key), versionParams, logger, err => {
                        assert.ifError(err);
                        client.bucketVFormatCache.remove(bucketName);
                        const find = sandbox.spy(Collection.prototype, 'find');
                        client.getObject(bucketName, key, null, logger, (err, res) => {
                            assert.ifError(err);
                            assert.strictEqual(res.key, key);
                            assert.strictEqual(find.callCount, 0);
                            done();
                        });
                    });
                });
            });

            it('should populate the vFormat cache', done => {
                client.getObject(bucketName, objName, null, logger, err => {
                    assert.ifError(err);
                    assert.strictEqual(client.bucketVFormatCache.get(bucketName), vFormat);
                    done();
                });
            });

            describe('with the vFormat cached', () => {
                let aggregate;
                let find;

                beforeEach(done => {
                    client.getObject(bucketName, objName, null, logger, err => {
                        aggregate = sandbox.spy(Db.prototype, 'aggregate');
                        find = sandbox.spy(Collection.prototype, 'find');
                        done(err);
                    });
                });

                const assertSingleFind = () => {
                    assert.strictEqual(aggregate.callCount, 0);
                    assert.strictEqual(find.callCount, 1);
                };

                it('should read the master with a single find', done => {
                    client.getObject(bucketName, objName, null, logger, (err, res) => {
                        assert.ifError(err);
                        assert.strictEqual(res.versionId, versionId2);
                        assertSingleFind();
                        done();
                    });
                });

                it('should read the requested version with a single find', done => {
                    client.getObject(bucketName, objName, { versionId: versionId1 }, logger, (err, res) => {
                        assert.ifError(err);
                        assert.strictEqual(res.versionId, versionId1);
                        assertSingleFind();
                        done();
                    });
                });

                ['$foo', '$$foo', '$vFormat'].forEach(key => {
                    it(`should read the master of an object whose key is ${key}`, done => {
                        client.putObject(bucketName, key, makeObjectMD(key), versionParams, logger, err => {
                            assert.ifError(err);
                            find.resetHistory();
                            aggregate.resetHistory();
                            client.getObject(bucketName, key, null, logger, (err, res) => {
                                assert.ifError(err);
                                assert.strictEqual(res.key, key);
                                assertSingleFind();
                                done();
                            });
                        });
                    });
                });

                it('should return NoSuchKey with a single find when the object does not exist', done => {
                    client.getObject(bucketName, 'non-existent-object', null, logger, err => {
                        assert(err?.is.NoSuchKey, 'Expected NoSuchKey');
                        assertSingleFind();
                        done();
                    });
                });

                it('should resolve a PHD master to the latest version with a single find', done => {
                    collection
                        .updateOne({ _id: formatMasterKey(objName, vFormat) }, { $set: { 'value.isPHD': true } })
                        .then(() =>
                            client.getObject(bucketName, objName, null, logger, (err, res) => {
                                assert.ifError(err);
                                assert.strictEqual(res.versionId, versionId2);
                                assertSingleFind();
                                done();
                            }),
                        )
                        .catch(done);
                });

                it('should resolve a missing master to the latest version with a single find', done => {
                    collection
                        .deleteOne({ _id: formatMasterKey(objName, vFormat) })
                        .then(() =>
                            client.getObject(bucketName, objName, null, logger, (err, res) => {
                                assert.ifError(err);
                                assert.strictEqual(res.versionId, versionId2);
                                assertSingleFind();
                                done();
                            }),
                        )
                        .catch(done);
                });

                it('should return a delete marker as the latest version with a single find', done => {
                    const dm = { ...makeObjectMD(objName), isDeleteMarker: true };
                    client.putObject(bucketName, objName, dm, versionParams, logger, (err, res) => {
                        assert.ifError(err);
                        const dmVersionId = JSON.parse(res).versionId;
                        find.resetHistory();
                        aggregate.resetHistory();
                        client.getObject(bucketName, objName, null, logger, (err, res) => {
                            assert.ifError(err);
                            assert.strictEqual(res.versionId, dmVersionId);
                            assert.strictEqual(res.isDeleteMarker, true);
                            assertSingleFind();
                            done();
                        });
                    });
                });

                it('should skip a latest version flagged for deletion', done => {
                    collection
                        .deleteOne({ _id: formatMasterKey(objName, vFormat) })
                        .then(() =>
                            collection.updateOne(
                                { _id: formatVersionKey(objName, versionId2, vFormat) },
                                { $set: { 'value.deleted': true } },
                            ),
                        )
                        .then(() =>
                            client.getObject(bucketName, objName, null, logger, (err, res) => {
                                assert.ifError(err);
                                assert.strictEqual(res.versionId, versionId1);
                                assertSingleFind();
                                done();
                            }),
                        )
                        .catch(done);
                });

                it('should return NoSuchKey with a single find when the object is flagged for deletion', done => {
                    collection
                        .updateMany({ 'value.key': objName }, { $set: { 'value.deleted': true } })
                        .then(() =>
                            client.getObject(bucketName, objName, null, logger, err => {
                                assert(err?.is.NoSuchKey, 'Expected NoSuchKey');
                                assertSingleFind();
                                done();
                            }),
                        )
                        .catch(done);
                });
            });

            it('should return the requested version of the object', done => {
                client.getObject(bucketName, objName, { versionId: versionId1 }, logger, (err, res) => {
                    assert.ifError(err);
                    assert.strictEqual(res.versionId, versionId1);
                    done();
                });
            });

            it('should return NoSuchKey when the object does not exist', done => {
                client.getObject(bucketName, 'non-existent-object', null, logger, err => {
                    assert(err?.is.NoSuchKey, 'Expected NoSuchKey');
                    done();
                });
            });

            it('should return NoSuchKey when the version does not exist', done => {
                client.getObject(bucketName, objName, { versionId: '1234567890' }, logger, err => {
                    assert(err?.is.NoSuchKey, 'Expected NoSuchKey');
                    done();
                });
            });

            it('should fall back to the latest version when the master is a PHD', done => {
                collection
                    .updateOne({ _id: formatMasterKey(objName, vFormat) }, { $set: { 'value.isPHD': true } })
                    .then(() =>
                        client.getObject(bucketName, objName, null, logger, (err, res) => {
                            assert.ifError(err);
                            assert.strictEqual(res.versionId, versionId2);
                            done();
                        }),
                    )
                    .catch(done);
            });

            it('should return NoSuchKey when the object is flagged for deletion', done => {
                collection
                    .updateMany({ 'value.key': objName }, { $set: { 'value.deleted': true } })
                    .then(() =>
                        client.getObject(bucketName, objName, null, logger, err => {
                            assert(err?.is.NoSuchKey, 'Expected NoSuchKey');
                            done();
                        }),
                    )
                    .catch(done);
            });
        });
    });
});

describe('MongoClientInterface, repair', () => {
    let client;
    const bucketName = 'test-bucket-repair';
    const objName = 'test-object';

    beforeEach(done => {
        client = createClient();
        client.setup(err => {
            if (err) {
                return done(err);
            }
            return createBucket(client, bucketName, true, done);
        });
    });

    afterEach(done => {
        if (client) {
            client.deleteBucket(bucketName, logger, () => {
                client.close(done);
            });
        } else {
            done();
        }
    });

    it('should handle findOneAndReplace error in repair', done => {
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        const collection = client.getCollection(bucketName);

        const originalFindOneAndReplace = collection.findOneAndReplace;
        collection.findOneAndReplace = () => Promise.reject(new Error('Simulated MongoDB error'));

        client.repair(
            collection,
            bucketName,
            objName,
            objMD.getValue(),
            { versionId: 'test-version-id' },
            BucketVersioningKeyFormat.v1,
            logger,
            err => {
                collection.findOneAndReplace = originalFindOneAndReplace;

                try {
                    assert(err, 'Expected an error to be returned');
                    assert(err.is.InternalError, 'Expected InternalError');
                    done();
                } catch (assertionError) {
                    done(assertionError);
                }
            },
        );
    });
});

describe('MongoClientInterface, getBucketInfos errors', () => {
    let client;

    beforeEach(done => {
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        if (client) {
            client.close(done);
        } else {
            done();
        }
    });

    it('should handle MongoDB find error in getBucketInfos', done => {
        const originalDb = client.db;
        client.db = {
            listCollections: () => ({
                toArray: () => Promise.reject(new Error('Simulated MongoDB error')),
            }),
            collection: () => ({
                find: () => ({
                    toArray: () => Promise.reject(new Error('Simulated MongoDB error')),
                }),
            }),
        };

        client.getBucketInfos(logger, (err, result) => {
            client.db = originalDb;

            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is && err.is.InternalError, 'Expected InternalError');
                assert(!result, 'Expected no result on error');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

describe('MongoClientInterface, getBucketInfos', () => {
    let client;
    const testBuckets = ['test-bucket-info-1', 'test-bucket-info-2', 'test-bucket-info-3'];

    beforeEach(done => {
        client = createClient();
        client.setup(err => {
            if (err) {
                return done(err);
            }

            return async.eachSeries(
                testBuckets,
                (bucketName, next) => {
                    createBucket(client, bucketName, bucketName.endsWith('3'), next);
                },
                done,
            );
        });
    });

    afterEach(done => {
        if (client) {
            async.eachSeries(
                testBuckets,
                (bucketName, next) => {
                    client.deleteBucket(bucketName, logger, next);
                },
                err => {
                    client.close(() => done(err));
                },
            );
        } else {
            done();
        }
    });

    it('should successfully retrieve bucket infos', done => {
        client.getBucketInfos(logger, (err, result) => {
            try {
                assert.ifError(err);
                assert(result, 'Expected result to be returned');
                assert(
                    result.bucketCount >= testBuckets.length,
                    `Expected at least ${testBuckets.length} buckets, got ${result.bucketCount}`,
                );
                assert(Array.isArray(result.bucketInfos), 'Expected bucketInfos to be an array');

                const foundBuckets = result.bucketInfos
                    .filter(info => testBuckets.includes(info.getName()))
                    .map(info => info.getName());

                assert.strictEqual(
                    foundBuckets.length,
                    testBuckets.length,
                    `Expected all ${testBuckets.length} test buckets to be found`,
                );
                const versionedBucket = result.bucketInfos.find(info => info.getName() === 'test-bucket-info-3');
                assert(versionedBucket, 'Expected to find the versioned bucket');
                assert(versionedBucket.isVersioningOn(), 'Expected versioning to be enabled');

                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

describe('MongoClientInterface, createBucket', () => {
    let client;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        sandbox.restore();
        client.close(done);
    });

    it('should handle MongoDB createCollection error in createBucket', done => {
        const bucketName = 'test-bucket-createbucket';
        const originalCreateCollection = client.db.createCollection;
        client.db.createCollection = () => Promise.reject(new Error('Simulated MongoDB error'));

        client.createBucket(bucketName, baseBucket, logger, err => {
            client.db.createCollection = originalCreateCollection;

            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is && err.is.InternalError, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle modifiedCount 0 and upsertedCount 0 in createBucket', done => {
        const bucketName = 'test-bucket-createbucket';

        const mockCollection = {
            updateOne: sandbox.stub().resolves({
                modifiedCount: 0,
                upsertedCount: 0,
                matchedCount: 0,
            }),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.createBucket(bucketName, baseBucket, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is && err.is.InternalError, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should successfully create a bucket', done => {
        const bucketName = 'test-bucket-createbucket-success';

        client.createBucket(bucketName, baseBucket, logger, err => {
            if (err) {
                done(err);
            } else {
                client.deleteBucket(bucketName, logger, deleteErr => {
                    done(deleteErr);
                });
            }
        });
    });
});

describe('MongoClientInterface, putBucketAttributes', () => {
    let client;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        sandbox.restore();
        client.close(done);
    });

    it('should handle MongoDB updateOne error in putBucketAttributes', done => {
        const bucketName = 'test-bucket-putbucketattributes';

        const mockCollection = {
            updateOne: sandbox.stub().rejects(new Error('Simulated MongoDB error')),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.putBucketAttributes(bucketName, baseBucket, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is && err.is.InternalError, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle MongoDB modifiedCount === 0 and upsertedCount === 0 in putBucketAttributes', done => {
        const bucketName = 'test-bucket-putbucketattributes';

        const mockCollection = {
            updateOne: sandbox.stub().resolves({
                modifiedCount: 0,
                upsertedCount: 0,
                matchedCount: 0,
            }),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.putBucketAttributes(bucketName, baseBucket, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is.InternalError, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

describe('MongoClientInterface, bucket capabilities', () => {
    let client;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        sandbox.restore();
        client.close(done);
    });

    it('should handle MongoDB updateOne error in putBucketAttributesCapabilities', done => {
        const bucketName = 'test-bucket-putbucketattributescapabilities';
        const capabilityName = 'VeeamSOSApi';
        const capabilityField = 'CapacityInfo';
        const capabilityValue = {
            Capacity: 1n,
            Available: 1n,
            Used: 0n,
            LastModified: '2021-09-29T14:00:00.000Z',
        };

        const mockCollection = {
            updateOne: sandbox.stub().rejects(new Error('Simulated MongoDB error')),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.putBucketAttributesCapabilities(
            bucketName,
            capabilityName,
            capabilityField,
            capabilityValue,
            logger,
            err => {
                try {
                    assert(err, 'Expected an error to be returned');
                    assert(err.is && err.is.InternalError, 'Expected InternalError');
                    done();
                } catch (assertionError) {
                    done(assertionError);
                }
            },
        );
    });

    it('should handle MongoDB modifiedCount === 0 & upsertedCount === 0 in putBucketAttributesCapabilities', done => {
        const bucketName = 'test-bucket-putbucketattributescapabilities';
        const capabilityName = 'VeeamSOSApi';
        const capabilityField = 'CapacityInfo';
        const capabilityValue = {
            Capacity: 1n,
            Available: 1n,
            Used: 0n,
            LastModified: '2021-09-29T14:00:00.000Z',
        };

        const mockCollection = {
            updateOne: sandbox.stub().resolves({
                modifiedCount: 0,
                upsertedCount: 0,
                matchedCount: 0,
            }),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.putBucketAttributesCapabilities(
            bucketName,
            capabilityName,
            capabilityField,
            capabilityValue,
            logger,
            err => {
                try {
                    assert(err, 'Expected an error to be returned');
                    assert(err.is && err.is.InternalError, 'Expected InternalError');
                    done();
                } catch (assertionError) {
                    done(assertionError);
                }
            },
        );
    });

    it('should handle MongoDB error in deleteBucketAttributesCapability', done => {
        const bucketName = 'test-bucket-deletebucketattributescapability';
        const capabilityName = 'VeeamSOSApi';
        const capabilityField = '';

        const mockCollection = {
            updateOne: sandbox.stub().rejects(new Error('Simulated MongoDB error')),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.deleteBucketAttributesCapability(bucketName, capabilityName, capabilityField, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is && err.is.InternalError, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle MongoDB modifiedCount === 0 & upsertedCount === 0 in deleteBucketAttributesCapability', done => {
        const bucketName = 'test-bucket-deletebucketattributescapability';
        const capabilityName = 'VeeamSOSApi';
        const capabilityField = '';

        const mockCollection = {
            updateOne: sandbox.stub().resolves({
                modifiedCount: 0,
                upsertedCount: 0,
                matchedCount: 0,
            }),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.deleteBucketAttributesCapability(bucketName, capabilityName, capabilityField, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is && err.is.NoSuchBucket, 'Expected NoSuchBucket');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    // happy case for deleteBucketAttributesCapability
    it('should handle happy case for deleteBucketAttributesCapability', done => {
        const bucketName = 'test-bucket-deletebucketattributescapability';
        const capabilityName = 'VeeamSOSApi';
        const capabilityField = '';

        const mockCollection = {
            updateOne: sandbox.stub().resolves({
                modifiedCount: 1,
                upsertedCount: 0,
            }),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.deleteBucketAttributesCapability(bucketName, capabilityName, capabilityField, logger, err => {
            try {
                assert.ifError(err, 'Expected no error to be returned');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

describe('MongoClientInterface, internalDeleteObject', () => {
    const bucketName = 'test-bucket-internal-delete';
    let client;
    let collection;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(err => {
            if (err) {
                return done(err);
            }
            return createBucket(client, bucketName, true, err => {
                if (err) {
                    return done(err);
                }
                collection = client.getCollection(bucketName);
                return done();
            });
        });
    });

    afterEach(done => {
        sandbox.restore();
        if (client) {
            client.deleteBucket(bucketName, logger, () => {
                client.close(done);
            });
        } else {
            done();
        }
    });

    it('should handle zero deletedCount in bulkWrite operation', done => {
        const key = 'test-delete-object';

        sandbox.stub(client.client, 'bulkWrite').resolves({
            ok: 1,
            deletedCount: 0,
            matchedCount: 1,
            modifiedCount: 1,
        });

        client.internalDeleteObject(collection, bucketName, key, {}, 'token', undefined, undefined, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is.DeleteConflict, 'Expected DeleteConflict error');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should return NoSuchKey when the update matches no object', done => {
        const key = 'test-delete-object';

        sandbox.stub(client.client, 'bulkWrite').resolves({
            ok: 1,
            deletedCount: 0,
            matchedCount: 0,
            modifiedCount: 0,
        });

        client.internalDeleteObject(collection, bucketName, key, {}, 'token', undefined, undefined, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is.NoSuchKey, 'Expected NoSuchKey error');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle error in bulkWrite operation', done => {
        const key = 'test-delete-object';

        sandbox.stub(client.client, 'bulkWrite').rejects(new Error('Simulated bulkWrite error'));

        client.internalDeleteObject(collection, bucketName, key, {}, 'token', undefined, undefined, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is.InternalError, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should successfully delete object when bulkWrite returns proper values', done => {
        const key = 'test-delete-object';

        sandbox.stub(client.client, 'bulkWrite').resolves({
            ok: 1,
            deletedCount: 1,
            matchedCount: 1,
            modifiedCount: 1,
        });

        client.internalDeleteObject(
            collection,
            bucketName,
            key,
            {},
            'token',
            undefined,
            undefined,
            logger,
            (err, result) => {
                try {
                    assert.ifError(err);
                    assert.strictEqual(result, undefined, 'Expected  result');
                    done();
                } catch (assertionError) {
                    done(assertionError);
                }
            },
        );
    });
});

describe('MongoClientInterface, indexes', () => {
    let client;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        sandbox.restore();
        client.close(done);
    });

    it('should handle MongoDB updateOne error in putBucketIndexes', done => {
        const bucketName = 'test-bucket-putbucketindexes';
        const mockCollection = {
            createIndexes: sandbox.stub().rejects(new Error('Simulated MongoDB error')),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        const indexSpecs = [
            {
                name: 'testIndex',
                keys: [{ key: 'testKey', order: 1 }],
            },
        ];

        client.putBucketIndexes(bucketName, indexSpecs, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is && err.is.InternalError, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle empty result in putBucketIndexes', done => {
        const bucketName = 'test-bucket-putbucketindexes';
        const mockCollection = {
            createIndexes: sandbox.stub().resolves({}),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.putBucketIndexes(bucketName, [], logger, err => {
            try {
                // For empty index specs, we should still resolve properly, just no indexes were created
                assert.ifError(err, 'Expected no error when empty index specs are provided');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle MongoDB dropIndex error in deleteBucketIndexes', done => {
        const bucketName = 'test-bucket-deletebucketindexes';
        const mockCollection = {
            dropIndex: sandbox.stub().rejects(new Error('Simulated MongoDB error')),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.deleteBucketIndexes(bucketName, [{ name: 'testIndex' }], logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert(err.is && err.is.InternalError, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle empty result in deleteBucketIndexes', done => {
        const bucketName = 'test-bucket-deletebucketindexes';
        const mockCollection = {
            dropIndex: sandbox.stub().resolves({}),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        client.deleteBucketIndexes(bucketName, [], logger, err => {
            try {
                // No indexes to delete, should resolve without error
                assert.ifError(err, 'Expected no error when empty index specs are provided');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

describe('MongoClientInterface, putBucketIndexes', () => {
    let client;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        sandbox.restore();
        if (client) {
            client.close(done);
        } else {
            done();
        }
    });

    it('should handle null result in putBucketIndexes', done => {
        const bucketName = 'test-bucket-putbucketindexes-null';
        const mockCollection = {
            createIndexes: sandbox.stub().resolves(null),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        const indexSpecs = [
            {
                name: 'testIndex',
                keys: [{ key: 'testKey', order: 1 }],
            },
        ];

        client.putBucketIndexes(bucketName, indexSpecs, logger, err => {
            try {
                assert.strictEqual(err, null);
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should succeed with valid result in putBucketIndexes', done => {
        const bucketName = 'test-bucket-putbucketindexes-success';
        const mockCollection = {
            createIndexes: sandbox.stub().resolves({
                createdCollectionAutomatically: false,
                numIndexesBefore: 1,
                numIndexesAfter: 2,
            }),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        const indexSpecs = [
            {
                name: 'testIndex',
                keys: [{ key: 'testKey', order: 1 }],
            },
        ];

        client.putBucketIndexes(bucketName, indexSpecs, logger, err => {
            try {
                assert.ifError(err, 'Expected no error');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

describe('MongoClientInterface, deleteBucketIndexes', () => {
    let client;
    let sandbox;

    beforeEach(done => {
        sandbox = sinon.createSandbox();
        client = createClient();
        client.setup(done);
    });

    afterEach(done => {
        sandbox.restore();
        if (client) {
            client.close(done);
        } else {
            done();
        }
    });

    it('should handle null result in dropIndex', done => {
        const bucketName = 'test-bucket-deletebucketindexes-null';
        const mockCollection = {
            dropIndex: sandbox.stub().resolves(null),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        const indexSpecs = [{ name: 'testIndex' }];

        client.deleteBucketIndexes(bucketName, indexSpecs, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert.strictEqual(err.is.InternalError, true, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should handle result with ok=0 in dropIndex', done => {
        const bucketName = 'test-bucket-deletebucketindexes-notok';
        const mockCollection = {
            dropIndex: sandbox.stub().resolves({ ok: 0 }),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        const indexSpecs = [{ name: 'testIndex' }];

        client.deleteBucketIndexes(bucketName, indexSpecs, logger, err => {
            try {
                assert(err, 'Expected an error to be returned');
                assert.strictEqual(err.is.InternalError, true, 'Expected InternalError');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });

    it('should succeed with valid result in dropIndex', done => {
        const bucketName = 'test-bucket-deletebucketindexes-success';
        const mockCollection = {
            dropIndex: sandbox.stub().resolves({ ok: 1 }),
        };

        sandbox.stub(client, 'getCollection').returns(mockCollection);

        const indexSpecs = [{ name: 'testIndex' }];

        client.deleteBucketIndexes(bucketName, indexSpecs, logger, err => {
            try {
                assert.ifError(err, 'Expected no error');
                done();
            } catch (assertionError) {
                done(assertionError);
            }
        });
    });
});

module.exports = {
    createClient,
    createBucket,
};
