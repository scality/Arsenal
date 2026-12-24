const async = require('async');
const assert = require('assert');
const { promisify } = require('util');
const sinon = require('sinon');
const werelogs = require('werelogs');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { errors, versioning } = require('../../../../index');
const logger = new werelogs.Logger('MongoClientInterface', 'debug', 'debug');
const BucketInfo = require('../../../../lib/models/BucketInfo').default;
const MetadataWrapper = require('../../../../lib/storage/metadata/MetadataWrapper');
const { Collection } = require('mongodb');
const { formatMasterKey, formatVersionKey } = require('../../../../lib/storage/metadata/mongoclient/utils');
const { VersionID } = require('../../../../lib/versioning');
const { BucketVersioningKeyFormat } = versioning.VersioningConstants;

const IMPL_NAME = 'mongodb';
const DB_NAME = 'metadata';
const BUCKET_NAME = 'test-bucket';
const OBJECT_NAME = 'test-object';
const VERSION_ID = '98451712418844999999RG001  22019.0';

const mongoserver = new MongoMemoryReplSet({
    debug: false,
    instanceOpts: [{ port: 27021 }],
    replSet: {
        name: 'rs0',
        count: 1,
        DB_NAME,
        storageEngine: 'wiredTiger',
    },
});

const variations = [
    { it: '(v0)', vFormat: BucketVersioningKeyFormat.v0 },
    { it: '(v1)', vFormat: BucketVersioningKeyFormat.v1 },
];

describe('MongoClientInterface:metadata.putObjectMD', () => {
    let metadata;
    let collection;

    function getObject(key, cb) {
        collection
            .findOne(
                {
                    _id: key,
                },
                {},
            )
            .then(doc => {
                if (!doc) {
                    return cb(errors.NoSuchKey);
                }
                return cb(null, doc.value);
            })
            .catch(err => cb(err));
    }

    function getObjectCount(cb) {
        collection
            .countDocuments()
            .then(count => cb(null, count))
            .catch(err => cb(err));
    }

    beforeAll(done => {
        mongoserver.start().then(() => {
            mongoserver.waitUntilRunning().then(() => {
                const opts = {
                    mongodb: {
                        replicaSetHosts: 'localhost:27021',
                        writeConcern: 'majority',
                        replicaSet: 'rs0',
                        readPreference: 'primary',
                        database: DB_NAME,
                    },
                };
                metadata = new MetadataWrapper(IMPL_NAME, opts, null, logger);
                // emit the commandStarted events of the commands sent to the server
                metadata.client.mongoUrl += '&monitorCommands=true';
                metadata.setup(done);
            });
        });
    });

    afterAll(done => {
        async.series(
            [
                next => metadata.close(next),
                next =>
                    mongoserver
                        .stop()
                        .then(() => next())
                        .catch(next),
            ],
            done,
        );
    });

    variations.forEach(variation => {
        const itOnlyInV1 = variation.vFormat === 'v1' ? it : it.skip;
        describe(`vFormat : ${variation.vFormat}`, () => {
            beforeEach(done => {
                const bucketMD = BucketInfo.fromObj({
                    _name: BUCKET_NAME,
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
                async.series(
                    [
                        next => {
                            metadata.client.defaultBucketKeyFormat = variation.vFormat;
                            return next();
                        },
                        next =>
                            metadata.createBucket(BUCKET_NAME, bucketMD, logger, err => {
                                if (err) {
                                    return next(err);
                                }
                                collection = metadata.client.getCollection(BUCKET_NAME);
                                return next();
                            }),
                    ],
                    done,
                );
            });

            afterEach(done => {
                sinon.restore();
                metadata.deleteBucket(BUCKET_NAME, logger, done);
            });

            it(`Should put a new non versionned object ${variation.it}`, done => {
                const objVal = {
                    key: OBJECT_NAME,
                    versionId: 'null',
                    updated: false,
                };
                const params = {
                    versioning: null,
                    versionId: null,
                    repairMaster: null,
                };
                async.series(
                    [
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                        next => {
                            const key = variation.vFormat === 'v0' ? 'test-object' : '\x7fMtest-object';
                            getObject(key, (err, object) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(object.key, OBJECT_NAME);
                                return next();
                            });
                        },
                        // When versionning not active only one document is created (master)
                        next =>
                            getObjectCount((err, count) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(count, 1);
                                return next();
                            }),
                    ],
                    done,
                );
            });

            it(`Should update the metadata ${variation.it}`, done => {
                const objVal = {
                    key: OBJECT_NAME,
                    versionId: 'null',
                    updated: false,
                };
                const params = {
                    versioning: null,
                    versionId: null,
                    repairMaster: null,
                };
                async.series(
                    [
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                        next => {
                            objVal.updated = true;
                            metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next);
                        },
                        // object metadata must be updated
                        next => {
                            const key = variation.vFormat === 'v0' ? 'test-object' : '\x7fMtest-object';
                            getObject(key, (err, object) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(object.key, OBJECT_NAME);
                                assert.strictEqual(object.updated, true);
                                return next();
                            });
                        },
                        // Only a master version should be created
                        next =>
                            getObjectCount((err, count) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(count, 1);
                                return next();
                            }),
                    ],
                    done,
                );
            });

            it(`Should put versionned object with the specific versionId ${variation.it}`, done => {
                const objVal = {
                    key: OBJECT_NAME,
                    versionId: VERSION_ID,
                    updated: false,
                };
                const params = {
                    versioning: true,
                    versionId: VERSION_ID,
                    repairMaster: null,
                };
                async.series(
                    [
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                        // checking if metadata corresponds to what was given to the function
                        next => {
                            const key = variation.vFormat === 'v0' ? 'test-object' : '\x7fMtest-object';
                            getObject(key, (err, object) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(object.key, OBJECT_NAME);
                                assert.strictEqual(object.versionId, VERSION_ID);
                                return next();
                            });
                        },
                        // We'll have one master and one version
                        next =>
                            getObjectCount((err, count) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(count, 2);
                                return next();
                            }),
                    ],
                    done,
                );
            });

            it(`Should put new version and update master ${variation.it}`, done => {
                const objVal = {
                    key: OBJECT_NAME,
                    versionId: VERSION_ID,
                    updated: false,
                };
                const params = {
                    versioning: true,
                    versionId: null,
                    repairMaster: null,
                };
                let versionId = null;

                async.series(
                    [
                        // We first create a master and a version
                        next =>
                            metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, (err, data) => {
                                assert.deepStrictEqual(err, null);
                                versionId = JSON.parse(data).versionId;
                                return next();
                            }),
                        // We put another version of the object
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                        // Master must be updated
                        next => {
                            const key = variation.vFormat === 'v0' ? 'test-object' : '\x7fMtest-object';
                            getObject(key, (err, object) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(object.key, OBJECT_NAME);
                                assert.notStrictEqual(object.versionId, versionId);
                                return next();
                            });
                        },
                        // we'll have two versions and one master
                        next =>
                            getObjectCount((err, count) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(count, 3);
                                return next();
                            }),
                    ],
                    done,
                );
            });

            it(`Should update master when versionning is disabled ${variation.it}`, done => {
                const objVal = {
                    key: OBJECT_NAME,
                    versionId: VERSION_ID,
                    updated: false,
                };
                const params = {
                    versioning: true,
                    versionId: null,
                    repairMaster: null,
                };
                let versionId = null;
                async.series(
                    [
                        // We first create a new version and master
                        next =>
                            metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, (err, data) => {
                                assert.deepStrictEqual(err, null);
                                versionId = JSON.parse(data).versionId;
                                return next();
                            }),
                        next => {
                            // Disabling versionning and putting new version
                            params.versioning = false;
                            params.versionId = '';
                            return metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next);
                        },
                        // Master must be updated
                        next => {
                            const key = variation.vFormat === 'v0' ? 'test-object' : '\x7fMtest-object';
                            getObject(key, (err, object) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(object.key, OBJECT_NAME);
                                assert.notStrictEqual(object.versionId, versionId);
                                return next();
                            });
                        },
                        // The second put shouldn't create a new version
                        next =>
                            getObjectCount((err, count) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(count, 2);
                                return next();
                            }),
                    ],
                    done,
                );
            });

            it(`Should update latest version and repair master ${variation.it}`, done => {
                const objVal = {
                    key: OBJECT_NAME,
                    versionId: VERSION_ID,
                    updated: false,
                };
                const params = {
                    versioning: true,
                    versionId: VERSION_ID,
                    repairMaster: null,
                };
                async.series(
                    [
                        // We first create a new version and master
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                        next => {
                            // Updating the version and repairing master
                            params.repairMaster = true;
                            objVal.updated = true;
                            return metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next);
                        },
                        // Master must be updated
                        next => {
                            const key = variation.vFormat === 'v0' ? 'test-object' : '\x7fMtest-object';
                            getObject(key, (err, object) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(object.key, OBJECT_NAME);
                                assert.strictEqual(object.versionId, VERSION_ID);
                                assert.strictEqual(object.updated, true);
                                return next();
                            });
                        },
                        // The second put shouldn't create a new version
                        next =>
                            getObjectCount((err, count) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(count, 2);
                                return next();
                            }),
                    ],
                    done,
                );
            });

            it(`should fail on versionID conflict when putting a new version ${variation.it}`, done => {
                const objVal = {
                    key: OBJECT_NAME,
                };
                const params = {
                    versioning: true,
                    versionId: null,
                    repairMaster: null,
                };

                // simulate a versionId collision by always generating the same versionId
                const genVID = sinon.stub(VersionID, 'generateVersionId').returns('test-version-id');

                async.series(
                    [
                        // We first create a master and a version
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                        // We put another version of the object with the same versionId
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                    ],
                    err => {
                        assert(
                            err.is.InternalError,
                            `expected InternalError, got ${err.name} with message: ${err.message}`,
                        );
                        // make sure the retry triggered on the first collision detection
                        assert(
                            genVID.calledThrice,
                            `expected generateVersionId to be called thrice, got ${genVID.callCount} times`,
                        );
                        done();
                    },
                );
            });

            it(`should succeed on version creation after a versionId collision ${variation.it}`, done => {
                const objVal = {
                    key: OBJECT_NAME,
                };
                const params = {
                    versioning: true,
                    versionId: null,
                    repairMaster: null,
                };

                // simulate a versionId collision by always generating the same versionId
                const genVID = sinon
                    .stub(VersionID, 'generateVersionId')
                    .onFirstCall()
                    .returns('test-version-id')
                    .onSecondCall()
                    .returns('test-version-id') // trigger collision
                    .onThirdCall()
                    .returns('test-version-id-retry'); // change versionId on retry

                async.series(
                    [
                        // We first create a master and a version
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                        // We put another version of the object with the same versionId
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                    ],
                    (err, res) => {
                        assert.ifError(err, `expected no error, got ${err}`);
                        // make sure the retry triggered on the first collision detection
                        assert(
                            genVID.calledThrice,
                            `expected generateVersionId to be called thrice, got ${genVID.callCount} times`,
                        );
                        // make sure the last call returned a different versionId
                        const vid1 = JSON.parse(res[0]).versionId;
                        const vid2 = JSON.parse(res[1]).versionId;
                        assert.notStrictEqual(vid1, vid2, `expected different versionIds, got ${vid1} and ${vid2}`);
                        done();
                    },
                );
            });

            it(`should keep a newer master when an older version is put ${variation.it}`, async () => {
                const put = promisify(metadata.putObjectMD).bind(metadata);
                const params = { versioning: true, versionId: null, repairMaster: null };
                const masterKey = variation.vFormat === 'v0' ? OBJECT_NAME : `\x7fM${OBJECT_NAME}`;
                const newer = JSON.parse(await put(BUCKET_NAME, OBJECT_NAME, { key: OBJECT_NAME }, params, logger));
                // a version generated before the master was written, but sent after it
                const olderVersionId = `${newer.versionId}0`;
                sinon.stub(VersionID, 'generateVersionId').returns(olderVersionId);

                const older = JSON.parse(await put(BUCKET_NAME, OBJECT_NAME, { key: OBJECT_NAME }, params, logger));

                assert.strictEqual(older.versionId, olderVersionId);
                const master = await collection.findOne({ _id: masterKey });
                assert.strictEqual(master.value.versionId, newer.versionId);
                const version = await collection.findOne({
                    _id: formatVersionKey(OBJECT_NAME, olderVersionId, variation.vFormat),
                });
                assert(version, 'the older version should be written');
            });

            [false, true].forEach(isDeleteMarker => {
                it(`should write the ${isDeleteMarker ? 'delete marker' : 'version'} and master in one command ${
                    variation.it
                }`, async () => {
                    const put = promisify(metadata.putObjectMD).bind(metadata);
                    const params = { versioning: true, versionId: null, repairMaster: null };
                    await put(BUCKET_NAME, OBJECT_NAME, { key: OBJECT_NAME }, params, logger);
                    const commands = [];
                    const onCommand = event => commands.push(event.commandName);
                    metadata.client.client.on('commandStarted', onCommand);

                    try {
                        await put(BUCKET_NAME, OBJECT_NAME, { key: OBJECT_NAME, isDeleteMarker }, params, logger);
                    } finally {
                        metadata.client.client.off('commandStarted', onCommand);
                    }

                    const writes = commands.filter(name => ['insert', 'update', 'delete', 'bulkWrite'].includes(name));
                    assert.deepStrictEqual(writes, ['bulkWrite']);
                    const masterDeleted = isDeleteMarker && variation.vFormat === 'v1';
                    assert.strictEqual(await collection.countDocuments(), masterDeleted ? 2 : 3);
                });
            });

            itOnlyInV1(`Should delete master when last version is delete marker ${variation.it}`, done => {
                const objVal = {
                    key: OBJECT_NAME,
                    versionId: VERSION_ID,
                    updated: false,
                    isDeleteMarker: false,
                };
                const params = {
                    versioning: true,
                    versionId: VERSION_ID,
                    repairMaster: null,
                };
                async.series(
                    [
                        // We first create a new version and master
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                        // putting a delete marker as last version
                        next => {
                            objVal.isDeleteMarker = true;
                            params.versionId = null;
                            return metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next);
                        },
                        // master must be deleted
                        next =>
                            getObject('\x7fMtest-object', err => {
                                assert.deepStrictEqual(err, errors.NoSuchKey);
                                return next();
                            }),
                    ],
                    done,
                );
            });

            itOnlyInV1(`Should create master when new version is put on top of delete marker ${variation.it}`, done => {
                const objVal = {
                    key: OBJECT_NAME,
                    versionId: VERSION_ID,
                    updated: false,
                    isDeleteMarker: false,
                };
                const params = {
                    versioning: true,
                    versionId: VERSION_ID,
                    repairMaster: null,
                };
                async.series(
                    [
                        // We first create a new version and master
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                        // putting a delete marker as last version
                        next => {
                            objVal.isDeleteMarker = true;
                            params.versionId = null;
                            return metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next);
                        },
                        // We put a new version on top of delete marker
                        next => {
                            objVal.isDeleteMarker = false;
                            objVal.updated = true;
                            objVal.versionId = null;
                            return metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next);
                        },
                        // master must be created
                        next =>
                            getObject('\x7fMtest-object', (err, object) => {
                                assert.deepStrictEqual(err, null);
                                assert.strictEqual(object.key, OBJECT_NAME);
                                assert.strictEqual(object.updated, true);
                                assert.strictEqual(object.isDeleteMarker, false);
                                assert.notEqual(object.versionId, VERSION_ID);
                                return next();
                            }),
                    ],
                    done,
                );
            });

            itOnlyInV1(`Should not create master when previous version is updated ${variation.it}`, done => {
                const objVal = {
                    key: OBJECT_NAME,
                    versionId: VERSION_ID,
                    updated: false,
                    isDeleteMarker: false,
                };
                const params = {
                    versioning: true,
                    repairMaster: null,
                    versionId: VERSION_ID,
                };
                async.series(
                    [
                        // We first create a new version and master
                        next => metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next),
                        // putting a delete marker as last version
                        next => {
                            objVal.isDeleteMarker = true;
                            params.versionId = null;
                            return metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next);
                        },
                        // update previous version
                        next => {
                            objVal.isDeleteMarker = false;
                            objVal.updated = true;
                            params.versionId = VERSION_ID;
                            return metadata.putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger, next);
                        },
                        next =>
                            getObject('\x7fMtest-object', err => {
                                assert.deepStrictEqual(err, errors.NoSuchKey);
                                return next();
                            }),
                    ],
                    done,
                );
            });

            describe(`master handling on a supplied versionId put ${variation.it}`, () => {
                const OTHER_VERSION_ID = '98451712418844999998RG001  22019.0';
                const params = { versioning: true, versionId: VERSION_ID, repairMaster: null };
                const objVal = { key: OBJECT_NAME, versionId: VERSION_ID };
                const latest = { key: OBJECT_NAME, versionId: OTHER_VERSION_ID };
                const latestParams = { ...params, versionId: OTHER_VERSION_ID };
                let putObjectMD;
                let masterKey;
                let versionKey;

                const getMaster = () => collection.findOne({ _id: masterKey }).then(doc => doc && doc.value);
                const putVersion = (versionId, value) =>
                    collection.insertOne({
                        _id: formatVersionKey(OBJECT_NAME, versionId, variation.vFormat),
                        value: { key: OBJECT_NAME, versionId, ...value },
                    });
                const bucketCalls = spy => spy.thisValues.filter(c => c.collectionName === BUCKET_NAME).length;
                // answers the existence lookup with the given ids, as if it ran before a concurrent change
                const stubLookup = ids => {
                    const find = Collection.prototype.find;
                    sinon.stub(Collection.prototype, 'find').callsFake(function fakeFind(filter, ...rest) {
                        if (this.collectionName === BUCKET_NAME && filter?._id?.$in) {
                            return { toArray: () => Promise.resolve(ids.map(_id => ({ _id }))) };
                        }
                        return find.call(this, filter, ...rest);
                    });
                };

                beforeEach(() => {
                    putObjectMD = promisify(metadata.putObjectMD.bind(metadata));
                    masterKey = formatMasterKey(OBJECT_NAME, variation.vFormat);
                    versionKey = formatVersionKey(OBJECT_NAME, VERSION_ID, variation.vFormat);
                });

                it(`should check existence with a single lookup ${variation.it}`, async () => {
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger);
                    const find = sinon.spy(Collection.prototype, 'find');
                    const findOne = sinon.spy(Collection.prototype, 'findOne');
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, { ...objVal, updated: true }, params, logger);
                    assert.strictEqual(bucketCalls(find), 1);
                    assert.strictEqual(bucketCalls(findOne), 0);
                    assert.strictEqual((await getMaster()).updated, true);
                });

                it(`should leave a master holding another version untouched ${variation.it}`, async () => {
                    await putVersion(VERSION_ID, { updated: false });
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, latest, latestParams, logger);
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, { ...objVal, updated: true }, params, logger);
                    assert.strictEqual((await getMaster()).versionId, OTHER_VERSION_ID);
                    const version = await collection.findOne({ _id: versionKey });
                    assert.strictEqual(version.value.updated, true);
                });

                it(`should not recreate a missing master when updating a version ${variation.it}`, async () => {
                    await putVersion(VERSION_ID, { updated: false });
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, { ...objVal, updated: true }, params, logger);
                    assert.strictEqual(await getMaster(), null);
                    const version = await collection.findOne({ _id: versionKey });
                    assert.strictEqual(version.value.updated, true);
                });

                it(`should keep a placeholder master when putting another version ${variation.it}`, async () => {
                    await collection.insertOne({
                        _id: masterKey,
                        value: { isPHD: true, versionId: OTHER_VERSION_ID },
                    });
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger);
                    const master = await getMaster();
                    assert.strictEqual(master.isPHD, true);
                    assert.strictEqual(master.versionId, OTHER_VERSION_ID);
                });

                it(`should fail rather than overwrite a master created after the lookup ${variation.it}`, async () => {
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, latest, latestParams, logger);
                    stubLookup([]);
                    await assert.rejects(
                        putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger),
                        err => err.is.InternalError,
                    );
                    assert.strictEqual((await getMaster()).versionId, OTHER_VERSION_ID);
                });

                it(`should not recreate a master deleted after the lookup ${variation.it}`, async () => {
                    await putVersion(VERSION_ID, { updated: false });
                    stubLookup([masterKey, versionKey]);
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, { ...objVal, updated: true }, params, logger);
                    assert.strictEqual(await getMaster(), null);
                });
            });

            describe(`params.conditions on a version put ${variation.it}`, () => {
                let putObjectMD;
                let getObjectP;
                let versionKey;
                const baseParams = {
                    versioning: true,
                    versionId: VERSION_ID,
                    repairMaster: null,
                };

                beforeEach(() => {
                    putObjectMD = promisify(metadata.putObjectMD.bind(metadata));
                    getObjectP = promisify(getObject);
                    versionKey = formatVersionKey(OBJECT_NAME, VERSION_ID, variation.vFormat);
                });

                [
                    { desc: 'a comparison', conditions: { number: { $gt: 42 } } },
                    { desc: 'an equality', conditions: { string: 'forty-two' } },
                    { desc: 'a nested field', conditions: { 'nested.field': { $lte: 10 } } },
                ].forEach(({ desc, conditions }) => {
                    it(`should keep the stored version when ${desc} condition is not met ${variation.it}`, async () => {
                        const objVal = {
                            key: OBJECT_NAME,
                            versionId: VERSION_ID,
                            number: 24,
                            string: 'twenty-four',
                            nested: { field: 24 },
                        };
                        await putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, baseParams, logger);
                        const newVal = { ...objVal, updated: true };
                        await assert.rejects(
                            putObjectMD(BUCKET_NAME, OBJECT_NAME, newVal, { ...baseParams, conditions }, logger),
                            err => err.is.PreconditionFailed,
                        );
                        const object = await getObjectP(versionKey);
                        assert.strictEqual(object.updated, undefined);
                    });
                });

                it(`should update the version when the condition holds ${variation.it}`, async () => {
                    const objVal = {
                        key: OBJECT_NAME,
                        versionId: VERSION_ID,
                        number: 24,
                        string: 'twenty-four',
                    };
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, baseParams, logger);
                    const params = {
                        ...baseParams,
                        conditions: { number: { $lt: 42 }, string: 'twenty-four' },
                    };
                    const newVal = { ...objVal, updated: true };
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, newVal, params, logger);
                    const object = await getObjectP(versionKey);
                    assert.strictEqual(object.updated, true);
                });

                it(`should insert a missing version despite the condition ${variation.it}`, async () => {
                    const params = { ...baseParams, conditions: { number: { $gt: 42 } } };
                    const objVal = { key: OBJECT_NAME, versionId: VERSION_ID, number: 24 };
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, params, logger);
                    const object = await getObjectP(versionKey);
                    assert.strictEqual(object.number, 24);
                });

                it(`should keep stored version when the condition uses a missing field ${variation.it}`, async () => {
                    const objVal = { key: OBJECT_NAME, versionId: VERSION_ID };
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, objVal, baseParams, logger);
                    const params = { ...baseParams, conditions: { number: { $gt: 42 } } };
                    const newVal = { ...objVal, updated: true };
                    await assert.rejects(
                        putObjectMD(BUCKET_NAME, OBJECT_NAME, newVal, params, logger),
                        err => err.is.PreconditionFailed,
                    );
                    const object = await getObjectP(versionKey);
                    assert.strictEqual(object.updated, undefined);
                });

                it(`should allow write and then reject on same field with $or + $exists ${variation.it}`, async () => {
                    // Object stored without the tracked field
                    const initialVal = { key: OBJECT_NAME, versionId: VERSION_ID };
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, initialVal, baseParams, logger);

                    // First conditional write: $exists: false matches, so it goes through
                    const incoming = 'test-micro-version-id';
                    const firstParams = {
                        ...baseParams,
                        conditions: {
                            $or: [{ microVersionId: { $exists: false } }, { microVersionId: { $gt: incoming } }],
                        },
                    };
                    const firstVal = { ...initialVal, microVersionId: incoming };
                    await putObjectMD(BUCKET_NAME, OBJECT_NAME, firstVal, firstParams, logger);
                    const afterFirst = await getObjectP(versionKey);
                    assert.strictEqual(afterFirst.microVersionId, incoming);

                    // Second write with same condition: field now exists and is not > incoming,
                    // so both $or arms fail → PreconditionFailed
                    const secondVal = { ...initialVal, microVersionId: incoming, secondWrite: true };
                    await assert.rejects(
                        putObjectMD(BUCKET_NAME, OBJECT_NAME, secondVal, firstParams, logger),
                        err => err.is.PreconditionFailed,
                    );
                    const afterSecond = await getObjectP(versionKey);
                    assert.strictEqual(afterSecond.secondWrite, undefined);
                });
            });
        });
    });
});
