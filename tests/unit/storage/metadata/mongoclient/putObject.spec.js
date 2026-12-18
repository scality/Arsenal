// Mock @opentelemetry/api so the trace-context tests below can drive
// the active-span state without bringing up an OTEL SDK. Existing
// putObject tests don't touch OTEL; with these defaults the mocks
// behave like "no active span" and stampActiveTraceContext is a no-op.
const mockOtelActive = jest.fn();
const mockOtelGetSpan = jest.fn();
const mockOtelInject = jest.fn();
jest.mock('@opentelemetry/api', () => ({
    context: { active: mockOtelActive },
    trace: { getSpan: mockOtelGetSpan },
    propagation: { inject: mockOtelInject },
}));

const assert = require('assert');
const { promisify } = require('util');
const werelogs = require('werelogs');
const logger = new werelogs.Logger('MongoClientInterface', 'debug', 'debug');
const errors = require('../../../../../lib/errors').default;
const sinon = require('sinon');
const { MongoClientBulkWriteError } = require('mongodb');
const MongoClientInterface = require('../../../../../lib/storage/metadata/mongoclient/MongoClientInterface');
const utils = require('../../../../../lib/storage/metadata/mongoclient/utils');
const { createClient, createBucket } = require('./MongoClientInterface.spec');
const { BucketVersioningKeyFormat } = require('../../../../../lib/versioning/constants').VersioningConstants;
const { default: ObjectMD } = require('../../../../../lib/models/ObjectMD');
const DummyRequestLogger = require('../../../helpers').DummyRequestLogger;
const { makeOtelHelpers } = require('../otelMockHelpers');

// What the mark-as-deleted operation ends up writing on `value`, whatever
// order its stages are in.
const markPipeline = ops => ops[0].update;
const markedFields = ops =>
    Object.assign(
        {},
        ...markPipeline(ops).flatMap(stage =>
            stage.$set ? stage.$set.value.$mergeObjects.filter(operand => typeof operand === 'object') : [],
        ),
    );
const unsetFields = ops => markPipeline(ops).flatMap(stage => stage.$unset || []);

// What an ordered client-level bulkWrite throws when the operation at `index` fails
function bulkWriteError(index, code = 11000) {
    const err = new MongoClientBulkWriteError({
        message: 'Mongo client ordered bulk write encountered a write error.',
    });
    err.writeErrors.set(index, { code, message: 'E11000 duplicate key error' });
    return err;
}

const log = new DummyRequestLogger();
const otel = makeOtelHelpers({
    active: mockOtelActive,
    getSpan: mockOtelGetSpan,
    inject: mockOtelInject,
});

describe('MongoClientInterface:putObject', () => {
    let client;

    beforeAll(done => {
        client = new MongoClientInterface({});
        return done();
    });

    beforeEach(done => {
        sinon.stub(client, 'getCollection').callsFake(() => ({}));
        return done();
    });

    afterEach(done => {
        sinon.restore();
        return done();
    });

    it('Should fail when getBucketVFormat fails', done => {
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(errors.InternalError));
        client.putObject('example-bucket', 'example-object', {}, {}, log, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it('Should call putObjectNoVer with correct params', done => {
        // Stubbing functions
        const putObjectNoVerSpy = sinon.spy();
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        sinon.stub(client, 'putObjectNoVer').callsFake(putObjectNoVerSpy);
        // checking if function called with correct params
        client.putObject('example-bucket', 'example-object', {}, {}, log, {});
        const args = [{}, 'example-bucket', 'example-object', {}, { vFormat: 'v0' }, log, {}];
        assert(putObjectNoVerSpy.calledOnceWith(...args));
        return done();
    });

    it('Should call putObjectVerCase1 with correct params', done => {
        // Stubbing functions
        const putObjectVerCase1Spy = sinon.spy();
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        sinon.stub(client, 'putObjectVerCase1').callsFake(putObjectVerCase1Spy);
        // checking if function called with correct params
        const params = {
            versioning: true,
            versionId: null,
            repairMaster: null,
        };
        client.putObject('example-bucket', 'example-object', {}, params, log, {});
        params.vFormat = 'v0';
        const args = [{}, 'example-bucket', 'example-object', {}, params, log, {}];
        assert(putObjectVerCase1Spy.calledOnceWith(...args));
        return done();
    });

    it('Should call putObjectVerCase2 with correct params', done => {
        // Stubbing functions
        const putObjectVerCase2Spy = sinon.spy();
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        sinon.stub(client, 'putObjectVerCase2').callsFake(putObjectVerCase2Spy);
        // checking if function called with correct params
        const params = {
            versioning: null,
            versionId: '',
            repairMaster: null,
        };
        client.putObject('example-bucket', 'example-object', {}, params, log, {});
        params.vFormat = 'v0';
        const args = [{}, 'example-bucket', 'example-object', {}, params, log, {}];
        assert(putObjectVerCase2Spy.calledOnceWith(...args));
        return done();
    });

    it('Should call putObjectVerCase3 with correct params', done => {
        // Stubbing functions
        const putObjectVerCase3Spy = sinon.spy();
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        sinon.stub(client, 'putObjectVerCase3').callsFake(putObjectVerCase3Spy);
        // checking if function called with correct params
        const params = {
            versioning: true,
            versionId: '1234',
            repairMaster: false,
        };
        client.putObject('example-bucket', 'example-object', {}, params, log, {});
        params.vFormat = 'v0';
        const args = [{}, 'example-bucket', 'example-object', {}, params, log, {}];
        assert(putObjectVerCase3Spy.calledOnceWith(...args));
        return done();
    });

    it('Should call putObjectVerCase4 with correct params', done => {
        // Stubbing functions
        const putObjectVerCase4Spy = sinon.spy();
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        sinon.stub(client, 'putObjectVerCase4').callsFake(putObjectVerCase4Spy);
        // checking if function called with correct params
        const params = {
            versioning: true,
            versionId: '1234',
            repairMaster: true,
        };
        client.putObject('example-bucket', 'example-object', {}, params, log, {});
        params.vFormat = 'v0';
        const args = [{}, 'example-bucket', 'example-object', {}, params, log, {}];
        assert(putObjectVerCase4Spy.calledOnceWith(...args));
        return done();
    });

    it('Should fail when putObjectNoVer fails', done => {
        // Stubbing functions
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        sinon.stub(client, 'putObjectNoVer').callsFake((...args) => args[6](errors.InternalError));
        // checking if function called with correct params
        client.putObject('example-bucket', 'example-object', {}, {}, log, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it('Should fail when putObjectVerCase1 fails', done => {
        // Stubbing functions
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        sinon.stub(client, 'putObjectVerCase1').callsFake((...args) => args[6](errors.InternalError));
        const params = {
            versioning: true,
            versionId: null,
            repairMaster: null,
        };
        client.putObject('example-bucket', 'example-object', {}, params, log, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it('Should fail when putObjectVerCase2 fails', done => {
        // Stubbing functions
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        sinon.stub(client, 'putObjectVerCase2').callsFake((...args) => args[6](errors.InternalError));
        const params = {
            versioning: null,
            versionId: '',
            repairMaster: null,
        };
        client.putObject('example-bucket', 'example-object', {}, params, log, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it('Should fail when putObjectVerCase3 fails', done => {
        // Stubbing functions
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        sinon.stub(client, 'putObjectVerCase3').callsFake((...args) => args[6](errors.InternalError));
        const params = {
            versioning: true,
            versionId: '1234',
            repairMaster: null,
        };
        client.putObject('example-bucket', 'example-object', {}, params, log, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it('Should fail when putObjectVerCase4 fails', done => {
        // Stubbing functions
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        sinon.stub(client, 'putObjectVerCase4').callsFake((...args) => args[6](errors.InternalError));
        const params = {
            versioning: true,
            versionId: '1234',
            repairMaster: true,
        };
        client.putObject('example-bucket', 'example-object', {}, params, log, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });
});

describe('MongoClientInterface:putObjectVerCase1 race condition error handling', () => {
    const bucketName = 'test-bucket-putvercase1';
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

    it('should handle MongoDB error on version operation (first operation)', done => {
        const objName = 'test-object';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        // Create a spy to track if putObjectVerCase1 is called with isRetry=true
        // This is a more reliable way to check the retry mechanism
        const putObjectVerCase1Spy = sandbox.spy(client, 'putObjectVerCase1');

        // Stub bulkWrite to simulate failure on first operation (version creation)
        const bulkWriteStub = sandbox.stub(client.client, 'bulkWrite');
        bulkWriteStub.onFirstCall().rejects(bulkWriteError(0));
        bulkWriteStub.onSecondCall().resolves({});

        const params = {
            vFormat: BucketVersioningKeyFormat.v1,
            versioning: true,
            needOplogUpdate: false,
            originOp: 'test',
            conditions: {},
        };

        // Call the method directly to avoid race conditions with the stub
        client.putObjectVerCase1(collection, bucketName, objName, objMD.getValue(), params, logger, () => {
            // Check that bulkWrite was called twice (original + retry)
            assert.strictEqual(bulkWriteStub.callCount, 2, 'Expected bulkWrite to be called twice');

            // Verify putObjectVerCase1 was called with isRetry=true for the retry
            assert(putObjectVerCase1Spy.calledTwice, 'Expected putObjectVerCase1 to be called twice');
            assert(putObjectVerCase1Spy.secondCall.args[7], 'Expected second call to have isRetry=true');

            done();
        });
    });

    it('should handle MongoDB error on master operation (second operation)', done => {
        const objName = 'test-object';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        // Stub bulkWrite to simulate failure on second operation (master update)
        const bulkWriteStub = sandbox.stub(client.client, 'bulkWrite').rejects(bulkWriteError(1));

        const params = {
            vFormat: BucketVersioningKeyFormat.v1,
            versioning: true,
            needOplogUpdate: false,
            originOp: 'test',
            conditions: {},
        };

        client.putObjectVerCase1(collection, bucketName, objName, objMD.getValue(), params, logger, (err, result) => {
            assert.ifError(err, 'Expected no error when master operation fails but version succeeds');
            assert(result, 'Expected a result to be returned');
            assert(result.includes('versionId'), 'Expected versionId in result');
            assert(bulkWriteStub.calledOnce, 'Expected bulkWrite to be called once');
            done();
        });
    });

    it('should handle retry failure when version operation fails twice', done => {
        const objName = 'test-object-retry-fails';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        const putObjectVerCase1Spy = sandbox.spy(client, 'putObjectVerCase1');

        // Stub bulkWrite to always fail with the same error
        // This simulates both the first attempt and the retry failing with the same error
        const bulkWriteStub = sandbox.stub(client.client, 'bulkWrite').rejects(bulkWriteError(0));

        const params = {
            vFormat: BucketVersioningKeyFormat.v1,
            versioning: true,
            needOplogUpdate: false,
            originOp: 'test',
            conditions: {},
        };

        client.putObjectVerCase1(collection, bucketName, objName, objMD.getValue(), params, logger, (err, result) => {
            assert(err, 'Expected an error to be returned after retry failure');
            assert.strictEqual(err.is.InternalError, true, 'Expected InternalError after retry failure');
            assert(!result, 'Expected no result on error');
            assert.strictEqual(bulkWriteStub.callCount, 2, 'Expected bulkWrite to be called twice');
            assert(putObjectVerCase1Spy.calledTwice, 'Expected putObjectVerCase1 to be called twice');
            assert(putObjectVerCase1Spy.secondCall.args[7], 'Expected second call to have isRetry=true');
            done();
        });
    });

    it('should return version id when no error', done => {
        const objName = 'test-object-success';
        const objMD = new ObjectMD()
            .setKey(objName)
            .setDataStoreName('us-east-1')
            .setContentLength(100)
            .setLastModified(new Date());

        const bulkWriteStub = sandbox.stub(client.client, 'bulkWrite').resolves({});

        const params = {
            vFormat: BucketVersioningKeyFormat.v1,
            versioning: true,
            needOplogUpdate: false,
            originOp: 'test',
            conditions: {},
        };

        client.putObjectVerCase1(collection, bucketName, objName, objMD.getValue(), params, logger, (err, result) => {
            assert.ifError(err, 'Expected no error on successful operation');
            assert(result, 'Expected a result to be returned');
            assert(result.includes('versionId'), 'Expected versionId in result');
            assert(bulkWriteStub.calledOnce, 'Expected bulkWrite to be called once');
            done();
        });
    });

    it('should fail on a non duplicate-key error on the master operation', done => {
        const objMD = new ObjectMD().setKey('test-object').setDataStoreName('us-east-1');
        const bulkWriteStub = sandbox.stub(client.client, 'bulkWrite').rejects(bulkWriteError(1, 2));
        const params = { vFormat: BucketVersioningKeyFormat.v1 };

        client.putObjectVerCase1(collection, bucketName, 'test-object', objMD.getValue(), params, logger, err => {
            assert(err?.is.InternalError, 'Expected InternalError');
            assert(bulkWriteStub.calledOnce, 'Expected no retry');
            done();
        });
    });

    it('should fail without retrying on an error that is not a write error', done => {
        const objMD = new ObjectMD().setKey('test-object').setDataStoreName('us-east-1');
        const bulkWriteStub = sandbox.stub(client.client, 'bulkWrite').rejects(new Error('network error'));
        const params = { vFormat: BucketVersioningKeyFormat.v1 };

        client.putObjectVerCase1(collection, bucketName, 'test-object', objMD.getValue(), params, logger, err => {
            assert(err?.is.InternalError, 'Expected InternalError');
            assert(bulkWriteStub.calledOnce, 'Expected no retry');
            done();
        });
    });

    [BucketVersioningKeyFormat.v0, BucketVersioningKeyFormat.v1].forEach(vFormat => {
        it(`should write the version then the master in one ordered batch (${vFormat})`, done => {
            const objMD = new ObjectMD().setKey('test-object').setDataStoreName('us-east-1');
            const bulkWriteStub = sandbox.stub(client.client, 'bulkWrite').resolves({});

            client.putObjectVerCase1(
                collection,
                bucketName,
                'test-object',
                objMD.getValue(),
                { vFormat },
                logger,
                err => {
                    assert.ifError(err);
                    assert(bulkWriteStub.calledOnce);
                    const [ops, options] = bulkWriteStub.args[0];
                    assert.deepStrictEqual(options, { ordered: true });
                    assert.deepStrictEqual(
                        ops.map(op => op.name),
                        ['insertOne', 'updateOne'],
                    );
                    assert(ops.every(op => op.namespace === collection.namespace));
                    const versionId = ops[0].document.value.versionId;
                    assert.strictEqual(ops[1].upsert, true);
                    assert.strictEqual(ops[1].update.$set.value.versionId, versionId);
                    done();
                },
            );
        });
    });

    [
        [BucketVersioningKeyFormat.v0, 'updateOne'],
        [BucketVersioningKeyFormat.v1, 'deleteOne'],
    ].forEach(([vFormat, masterOp]) => {
        it(`should ${masterOp.slice(0, 6)} the master after a delete marker in the same batch (${vFormat})`, done => {
            const objMD = new ObjectMD().setKey('test-object').setDataStoreName('us-east-1').setIsDeleteMarker(true);
            const bulkWriteStub = sandbox.stub(client.client, 'bulkWrite').resolves({});

            client.putObjectVerCase1(
                collection,
                bucketName,
                'test-object',
                objMD.getValue(),
                { vFormat },
                logger,
                err => {
                    assert.ifError(err);
                    assert(bulkWriteStub.calledOnce);
                    assert.deepStrictEqual(
                        bulkWriteStub.args[0][0].map(op => op.name),
                        ['insertOne', masterOp],
                    );
                    done();
                },
            );
        });
    });
});

describe('MongoClientInterface:putObjectVerCase2', () => {
    let client;

    beforeAll(done => {
        client = new MongoClientInterface({});
        return done();
    });

    beforeEach(done => {
        sinon.stub(utils, 'formatMasterKey').callsFake(() => 'example-master-key');
        return done();
    });

    afterEach(done => {
        sinon.restore();
        return done();
    });

    it('should return new object versionId', done => {
        const collection = {
            updateOne: () => Promise.resolve(),
        };
        client.putObjectVerCase2(collection, 'example-bucket', 'example-object', {}, {}, logger, (err, res) => {
            assert.deepStrictEqual(err, null);
            assert(res.includes('{"versionId": '));
            return done();
        });
    });

    it('should fail when update fails', done => {
        const collection = {
            updateOne: () => Promise.reject(errors.InternalError),
        };
        client.putObjectVerCase2(collection, 'example-bucket', 'example-object', {}, {}, logger, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });
});

describe('MongoClientInterface:putObjectVerCase3', () => {
    let client;
    let bulkWrite;
    const namespace = 'metadata.example-bucket';

    beforeAll(done => {
        client = new MongoClientInterface({});
        return done();
    });

    beforeEach(done => {
        sinon.stub(utils, 'formatMasterKey').callsFake(() => 'example-master-key');
        sinon.stub(utils, 'formatVersionKey').callsFake(() => 'example-version-key');
        bulkWrite = sinon.stub().resolves({});
        client.client = { bulkWrite };
        return done();
    });

    afterEach(done => {
        sinon.restore();
        return done();
    });

    // answers the master/version existence lookup with the given ids
    const existing = (...ids) => sinon.stub().returns({ toArray: () => Promise.resolve(ids.map(_id => ({ _id }))) });

    function run(collection, objVal = { versionId: '1234' }, params = { versionId: '1234', vFormat: 'v0' }) {
        return promisify(client.putObjectVerCase3.bind(client))(
            collection,
            'example-bucket',
            'example-object',
            objVal,
            params,
            logger,
        );
    }

    it('should look up master and version existence in a single indexed query', async () => {
        const collection = { namespace, find: existing('example-master-key') };
        await run(collection);
        sinon.assert.calledOnceWithExactly(
            collection.find,
            { _id: { $in: ['example-master-key', 'example-version-key'] } },
            { projection: { _id: 1 } },
        );
    });

    it('should update the master only if it still holds this version when the master exists', async () => {
        await run({ namespace, find: existing('example-master-key') });
        const [ops, options] = bulkWrite.firstCall.args;
        assert.deepStrictEqual(options, { ordered: true });
        assert.strictEqual(ops.length, 2);
        assert(ops.every(op => op.name === 'updateOne' && op.namespace === namespace));
        assert.strictEqual(ops[0].filter._id, 'example-version-key');
        assert.deepStrictEqual(ops[1].filter, { '_id': 'example-master-key', 'value.versionId': '1234' });
        assert.strictEqual(ops[1].upsert, false);
    });

    it('should update the master the same way when both master and version exist', async () => {
        await run({ namespace, find: existing('example-master-key', 'example-version-key') });
        const ops = bulkWrite.firstCall.args[0];
        assert.strictEqual(ops.length, 2);
        assert.strictEqual(ops[1].upsert, false);
    });

    it('should delete the v1 master when writing a delete marker it holds', async () => {
        await run(
            { namespace, find: existing('example-master-key') },
            { versionId: '1234', isDeleteMarker: true },
            { versionId: '1234', vFormat: 'v1' },
        );
        const ops = bulkWrite.firstCall.args[0];
        assert.deepStrictEqual(ops[1], {
            name: 'deleteOne',
            namespace,
            filter: { '_id': 'example-master-key', 'value.versionId': '1234' },
        });
    });

    it('should update an existing version alone when the master is missing', async () => {
        await run({ namespace, find: existing('example-version-key') });
        const ops = bulkWrite.firstCall.args[0];
        assert.strictEqual(ops.length, 1);
        assert.strictEqual(ops[0].filter._id, 'example-version-key');
    });

    it('should upsert the master when neither master nor version exist', async () => {
        await run({ namespace, find: existing() });
        const ops = bulkWrite.firstCall.args[0];
        assert.strictEqual(ops.length, 2);
        assert.deepStrictEqual(ops[1].filter, { '_id': 'example-master-key', 'value.versionId': '1234' });
        assert.strictEqual(ops[1].upsert, true);
    });

    it('should throw InternalError when the existence lookup fails', done => {
        const collection = { namespace, find: () => ({ toArray: () => Promise.reject(errors.InternalError) }) };
        client.putObjectVerCase3(collection, 'example-bucket', 'example-object', {}, {}, logger, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            sinon.assert.notCalled(bulkWrite);
            return done();
        });
    });

    it('should throw NoSuchVersion when bulkWrite fails', done => {
        bulkWrite.rejects(errors.InternalError);
        const collection = { namespace, find: existing('example-master-key') };
        client.putObjectVerCase3(collection, 'example-bucket', 'example-object', {}, {}, logger, err => {
            assert.deepStrictEqual(err, errors.NoSuchVersion);
            return done();
        });
    });

    it('should throw internalError when error code 11000', done => {
        bulkWrite.rejects(bulkWriteError(0));
        const collection = { namespace, find: existing('example-master-key') };
        client.putObjectVerCase3(collection, 'example-bucket', 'example-object', {}, {}, logger, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it('should return versionId', done => {
        const collection = { namespace, find: existing('example-master-key') };
        client.putObjectVerCase3(collection, 'example-bucket', 'example-object', {}, {}, logger, (err, res) => {
            assert.deepStrictEqual(err, null);
            assert(res.includes('{"versionId": '));
            return done();
        });
    });

    it('should apply params.conditions to the version filter', async () => {
        const collection = { namespace, find: existing('example-master-key') };
        const params = { conditions: { number: { $gt: 42 }, string: 'forty-two' } };
        const putObjectVerCase3 = promisify(client.putObjectVerCase3.bind(client));
        await putObjectVerCase3(collection, 'example-bucket', 'example-object', {}, params, logger);
        assert.deepStrictEqual(bulkWrite.firstCall.args[0][0].filter, {
            '_id': 'example-version-key',
            'value.number': { $gt: 42 },
            'value.string': 'forty-two',
        });
    });

    it('should return PreconditionFailed when the existing version does not satisfy params.conditions', async () => {
        bulkWrite.rejects(bulkWriteError(0));
        const collection = { namespace, find: existing('example-master-key') };
        const params = { conditions: { number: { $gt: 42 } } };
        const putObjectVerCase3 = promisify(client.putObjectVerCase3.bind(client));
        await assert.rejects(
            putObjectVerCase3(collection, 'example-bucket', 'example-object', {}, params, logger),
            err => err.is.PreconditionFailed,
        );
    });

    it('should return a retryable InternalError when the master op races, even with params.conditions', async () => {
        bulkWrite.rejects(bulkWriteError(1));
        const collection = { namespace, find: existing('example-master-key') };
        const params = { conditions: { number: { $gt: 42 } } };
        const putObjectVerCase3 = promisify(client.putObjectVerCase3.bind(client));
        await assert.rejects(
            putObjectVerCase3(collection, 'example-bucket', 'example-object', {}, params, logger),
            err => err.is.InternalError,
        );
    });
});

describe('MongoClientInterface:putObjectVerCase4', () => {
    let client;
    let bulkWrite;

    beforeAll(done => {
        client = new MongoClientInterface({});
        return done();
    });

    beforeEach(done => {
        sinon.stub(utils, 'formatMasterKey').callsFake(() => 'example-master-key');
        sinon.stub(utils, 'formatVersionKey').callsFake(() => 'example-version-key');
        bulkWrite = sinon.stub().resolves({});
        client.client = { bulkWrite };
        return done();
    });

    afterEach(done => {
        sinon.restore();
        return done();
    });

    it('should return versionId', done => {
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](null, {}));
        const collection = { namespace: 'metadata.example-bucket', updateOne: () => Promise.resolve() };
        client.putObjectVerCase4(collection, 'example-bucket', 'example-object', {}, {}, logger, (err, res) => {
            assert.deepStrictEqual(err, null);
            assert(res.includes('{"versionId": '));
            const [ops, options] = bulkWrite.firstCall.args;
            assert.deepStrictEqual(options, { ordered: true });
            assert.deepStrictEqual(
                ops.map(op => [op.name, op.namespace, op.filter._id]),
                [['updateOne', 'metadata.example-bucket', 'example-master-key']],
            );
            return done();
        });
    });

    it('should succeed when a newer master prevents the master update', done => {
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](null, {}));
        bulkWrite.rejects(bulkWriteError(0));
        const collection = { updateOne: () => Promise.resolve() };
        client.putObjectVerCase4(collection, 'example-bucket', 'example-object', {}, {}, logger, (err, res) => {
            assert.deepStrictEqual(err, null);
            assert(res.includes('{"versionId": '));
            return done();
        });
    });

    it('should fail when the master update fails', done => {
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](null, {}));
        bulkWrite.rejects(new Error('network error'));
        const collection = { updateOne: () => Promise.resolve() };
        client.putObjectVerCase4(collection, 'example-bucket', 'example-object', {}, {}, logger, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it('should fail when update fails', done => {
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](null, {}));
        const collection = { updateOne: () => Promise.reject(errors.InternalError) };
        client.putObjectVerCase4(collection, 'example-bucket', 'example-object', {}, {}, logger, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            sinon.assert.notCalled(bulkWrite);
            return done();
        });
    });

    it('should fail when getLatestVersion fails', done => {
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](errors.InternalError));
        const collection = { updateOne: () => Promise.resolve() };
        client.putObjectVerCase4(collection, 'example-bucket', 'example-object', {}, {}, logger, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it("should keep the master's version traceContext", done => {
        otel.activateSpan();
        sinon
            .stub(client, 'getLatestVersion')
            .callsFake((...args) =>
                args[4](null, { versionId: '1234', traceContext: { traceparent: 'version-trace' } }),
            );
        const collection = { updateOne: () => Promise.resolve() };
        client.putObjectVerCase4(collection, 'example-bucket', 'example-object', {}, {}, logger, err => {
            assert.ifError(err);
            const master = bulkWrite.args[0][0][0].update.$set.value;
            assert.deepStrictEqual(master.traceContext, { traceparent: 'version-trace' });
            otel.resetMocks();
            return done();
        });
    });
});

describe('MongoClientInterface: non-localized versions never become master', () => {
    let client;
    const localized = { versionId: '1234', dataStoreName: 'us-east-1' };
    const nonLocalized = { versionId: '1234', dataStoreName: 'dr-source' };
    const params = { versionId: '1234', vFormat: 'v0' };

    beforeAll(done => {
        client = new MongoClientInterface({
            locations: {
                'us-east-1': { isCRR: false },
                'dr-source': { isCRR: true },
            },
        });
        return done();
    });

    beforeEach(done => {
        sinon.stub(utils, 'formatMasterKey').callsFake(() => 'example-master-key');
        sinon.stub(utils, 'formatVersionKey').callsFake(() => 'example-version-key');
        return done();
    });

    afterEach(done => {
        sinon.restore();
        return done();
    });

    describe('putObjectVerCase1', () => {
        function run(objVal) {
            const bulkWrite = sinon.stub().resolves({});
            client.client = { bulkWrite };
            const collection = { namespace: 'metadata.example-bucket' };
            return new Promise(resolve =>
                client.putObjectVerCase1(collection, 'example-bucket', 'example-object', objVal, params, logger, () =>
                    resolve(bulkWrite),
                ),
            );
        }

        it('should write the version alone when it is non-localized', async () => {
            const bulkWrite = await run(Object.assign({}, nonLocalized));
            assert.strictEqual(bulkWrite.firstCall.args[0].length, 1);
            assert.strictEqual(bulkWrite.firstCall.args[0][0].name, 'insertOne', 'expected the version insert alone');
        });

        it('should write the master as well when it is localized', async () => {
            const bulkWrite = await run(Object.assign({}, localized));
            assert.strictEqual(bulkWrite.firstCall.args[0].length, 2);
        });
    });

    describe('putObjectVerCase3', () => {
        function run(objVal) {
            const bulkWrite = sinon.stub().resolves({});
            client.client = { bulkWrite };
            const collection = {
                // an existing master, so the master op is not skipped for other reasons
                find: sinon.stub().returns({ toArray: () => Promise.resolve([{ _id: 'example-master-key' }]) }),
            };
            return new Promise(resolve =>
                client.putObjectVerCase3(collection, 'example-bucket', 'example-object', objVal, params, logger, () =>
                    resolve({ bulkWrite, find: collection.find }),
                ),
            );
        }

        it('should write the version alone when it is non-localized', async () => {
            const { bulkWrite, find } = await run(Object.assign({}, nonLocalized));
            assert.strictEqual(bulkWrite.firstCall.args[0].length, 1);
            // the existence lookup only serves the master operation
            sinon.assert.notCalled(find);
        });

        it('should write the master as well when it is localized', async () => {
            const { bulkWrite } = await run(Object.assign({}, localized));
            assert.strictEqual(bulkWrite.firstCall.args[0].length, 2);
        });
    });

    describe('the paths where the master is the only document written', () => {
        // they cannot keep a non-localized version out of the master, so they
        // refuse the write instead of breaking the invariant

        function runNoVer(method, objVal) {
            const collection = { updateOne: sinon.stub().resolves({}) };
            return new Promise(resolve =>
                client[method](
                    collection,
                    'example-bucket',
                    'example-object',
                    Object.assign({}, objVal),
                    params,
                    logger,
                    err => resolve({ err, collection }),
                ),
            );
        }

        it('putObjectVerCase2 should refuse a non-localized version', async () => {
            const error = sinon.spy(logger, 'error');
            const { err, collection } = await runNoVer('putObjectVerCase2', nonLocalized);
            assert(err?.is.InternalError, 'the write should have been refused');
            sinon.assert.notCalled(collection.updateOne);
            assert(error.calledWithMatch('putObjectVerCase2: refusing to write a non-localized version as master'));
        });

        it('putObjectNoVer should refuse a non-localized version', async () => {
            const error = sinon.spy(logger, 'error');
            const { err, collection } = await runNoVer('putObjectNoVer', nonLocalized);
            assert(err?.is.InternalError, 'the write should have been refused');
            sinon.assert.notCalled(collection.updateOne);
            assert(error.calledWithMatch('putObjectNoVer: refusing to write a non-localized version as master'));
        });

        it('putObjectWithCond should refuse a non-localized version', async () => {
            const error = sinon.spy(logger, 'error');
            sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
            const collection = { findOneAndUpdate: sinon.stub().resolves({}) };
            sinon.stub(client, 'getCollection').returns(collection);
            const err = await new Promise(resolve =>
                client.putObjectWithCond(
                    'example-bucket',
                    'example-object',
                    Object.assign({}, nonLocalized),
                    { conditions: {} },
                    logger,
                    resolve,
                ),
            );
            assert(err?.is.InternalError, 'the write should have been refused');
            sinon.assert.notCalled(collection.findOneAndUpdate);
            assert(error.calledWithMatch('putObjectWithCond: refusing to write a non-localized version as master'));
        });

        it('should write a localized version', async () => {
            const error = sinon.spy(logger, 'error');
            const { err, collection } = await runNoVer('putObjectNoVer', localized);
            assert.ifError(err);
            sinon.assert.calledOnce(collection.updateOne);
            assert(!error.calledWithMatch('refusing to write a non-localized version as master'));
        });
    });
});

describe('MongoClientInterface:putObjectVerCase4 with non-localized versions', () => {
    let client;
    const localized = { versionId: '1234', dataStoreName: 'us-east-1' };
    const nonLocalized = { versionId: '1234', dataStoreName: 'dr-source' };
    const params = { versionId: '1234', vFormat: 'v0' };

    // the master write goes through the client, the version write through the collection
    function collectionStub() {
        return {
            updateOne: sinon.stub().resolves(),
            bulkWrite: sinon.stub().resolves({}),
        };
    }

    function putVersion(mongoClient, collection, objVal) {
        mongoClient.client = { bulkWrite: collection.bulkWrite };
        return new Promise(resolve =>
            mongoClient.putObjectVerCase4(
                collection,
                'example-bucket',
                'example-object',
                objVal,
                params,
                logger,
                (err, res) => resolve({ err, res }),
            ),
        );
    }

    beforeAll(done => {
        client = new MongoClientInterface({
            locations: {
                'us-east-1': { isCRR: false },
                'dr-source': { isCRR: true },
            },
        });
        return done();
    });

    beforeEach(done => {
        sinon.stub(utils, 'formatMasterKey').callsFake(() => 'example-master-key');
        sinon.stub(utils, 'formatVersionKey').callsFake(() => 'example-version-key');
        return done();
    });

    afterEach(done => {
        sinon.restore();
        return done();
    });

    it('should write the version and leave the master alone', async () => {
        // resolves like a normal lookup, so that skipping it is what the test proves
        const getLatestVersion = sinon
            .stub(client, 'getLatestVersion')
            .callsFake((...args) => args[4](null, localized));
        const collection = collectionStub();
        const { err, res } = await putVersion(client, collection, nonLocalized);
        assert.deepStrictEqual(err, null);
        assert(res.includes('{"versionId": '));
        sinon.assert.calledOnce(collection.updateOne);
        assert.strictEqual(collection.updateOne.firstCall.args[0]._id, 'example-version-key');
        sinon.assert.notCalled(getLatestVersion);
        sinon.assert.notCalled(collection.bulkWrite);
    });

    it('should update the master when the version is localized', async () => {
        const getLatestVersion = sinon
            .stub(client, 'getLatestVersion')
            .callsFake((...args) => args[4](null, localized));
        const collection = collectionStub();
        const { err } = await putVersion(client, collection, localized);
        assert.deepStrictEqual(err, null);
        sinon.assert.calledOnce(getLatestVersion);
        sinon.assert.calledOnce(collection.bulkWrite);
    });

    it('should fail when writing the non-localized version fails', async () => {
        const collection = collectionStub();
        collection.updateOne = sinon.stub().rejects(errors.InternalError);
        const { err } = await putVersion(client, collection, nonLocalized);
        assert.deepStrictEqual(err, errors.InternalError);
        sinon.assert.notCalled(collection.bulkWrite);
    });

    it('should update the master when no location is flagged as non-localized', async () => {
        const noCrrClient = new MongoClientInterface({ locations: { 'dr-source': { isCRR: false } } });
        const getLatestVersion = sinon
            .stub(noCrrClient, 'getLatestVersion')
            .callsFake((...args) => args[4](null, localized));
        const collection = collectionStub();
        const { err } = await putVersion(noCrrClient, collection, nonLocalized);
        assert.deepStrictEqual(err, null);
        sinon.assert.calledOnce(getLatestVersion);
    });
});

describe('MongoClientInterface:putObjectNoVer', () => {
    let client;

    beforeAll(done => {
        client = new MongoClientInterface({});
        return done();
    });

    beforeEach(done => {
        sinon.stub(utils, 'formatMasterKey').callsFake(() => 'example-master-key');
        return done();
    });

    afterEach(done => {
        sinon.restore();
        return done();
    });

    it('should not fail', done => {
        const collection = {
            updateOne: () => Promise.resolve({}),
        };
        client.putObjectNoVer(collection, 'example-bucket', 'example-object', {}, {}, logger, err => {
            assert.deepStrictEqual(err, null);
            return done();
        });
    });

    it('should fail when update fails', done => {
        const collection = {
            updateOne: () => Promise.reject(errors.InternalError),
        };
        client.putObjectNoVer(
            collection,
            'example-bucket',
            'example-object',
            {},
            {},
            logger,
            err => {
                assert.deepStrictEqual(err, errors.InternalError);
                return done();
            },
            false,
        );
    });
});

describe('MongoClientInterface:putObject trace-context plumbing', () => {
    let client;

    beforeAll(() => {
        client = new MongoClientInterface({});
    });

    beforeEach(() => {
        otel.resetMocks();
        sinon.stub(utils, 'formatMasterKey').callsFake(() => 'master-key');
        sinon.stub(utils, 'formatVersionKey').callsFake(() => 'version-key');
        sinon.stub(client, 'getCollection').callsFake(() => ({}));
        sinon.stub(client, 'getBucketVFormat').callsFake((b, l, cb) => cb(null, 'v0'));
    });

    afterEach(() => {
        sinon.restore();
    });

    it('stamps traceContext on the write when a span is active', done => {
        otel.activateSpan();
        const seen = {};
        sinon.stub(client, 'putObjectNoVer').callsFake((_c, _b, _o, objVal, _p, _l, cb) => {
            Object.assign(seen, objVal);
            cb();
        });

        client.putObject('bucket', 'example', { key: 'example' }, {}, log, err => {
            assert.ifError(err);
            assert.deepStrictEqual(seen.traceContext, { traceparent: otel.TRACEPARENT });
            done();
        });
    });

    it('omits traceContext when no span is active', done => {
        otel.deactivateSpan();
        const seen = {};
        sinon.stub(client, 'putObjectNoVer').callsFake((_c, _b, _o, objVal, _p, _l, cb) => {
            Object.assign(seen, objVal);
            cb();
        });

        client.putObject('bucket', 'example', { key: 'x' }, {}, log, err => {
            assert.ifError(err);
            assert.strictEqual(seen.traceContext, undefined);
            done();
        });
    });

    it('clears stale traceContext from a loaded objVal when no span is active', done => {
        // Regression: an objVal loaded from storage may already carry a
        // previous write's trace context. Without explicit clearing the
        // next write would inherit the stale value.
        otel.deactivateSpan();
        const seen = {};
        sinon.stub(client, 'putObjectNoVer').callsFake((_c, _b, _o, objVal, _p, _l, cb) => {
            Object.assign(seen, objVal);
            cb();
        });

        const objVal = {
            key: 'example',
            traceContext: { traceparent: 'stale-from-prior-write' },
        };
        client.putObject('bucket', 'example', objVal, {}, log, err => {
            assert.ifError(err);
            assert.strictEqual(seen.traceContext, undefined);
            done();
        });
    });
});

// putObjectNoVerWithOplogUpdate is reached on the archived-object replace
// path (cloudserver sets params.needOplogUpdate with originOp
// 's3:ReplaceArchivedObject'). It bulkWrites two oplog entries: a
// tombstone of the existing object (consumed by downstream cleanup
// workers) and the new value. Both need traceContext so consumers
// reading either oplog event can correlate to the originating S3
// request.
describe('MongoClientInterface:putObjectNoVerWithOplogUpdate trace-context plumbing', () => {
    let client;
    let collection;
    let bulkWriteArg;

    beforeAll(() => {
        client = new MongoClientInterface({});
    });

    beforeEach(() => {
        otel.resetMocks();
        bulkWriteArg = null;
        // both operations go out as one client-level bulkWrite
        collection = { namespace: 'metadata.bucket' };
        client.client = {
            bulkWrite: sinon.stub().callsFake(ops => {
                bulkWriteArg = ops;
                return Promise.resolve({ ok: 1, matchedCount: 2, modifiedCount: 2 });
            }),
        };
    });

    afterEach(() => {
        sinon.restore();
    });

    it('stamps traceContext on the loaded-object tombstone when a span is active', done => {
        otel.activateSpan();
        client.putObjectNoVerWithOplogUpdate(
            collection,
            'bucket',
            'example',
            { key: 'replacement' },
            { vFormat: 'v0', originOp: 's3:ReplaceArchivedObject' },
            log,
            err => {
                assert.ifError(err);
                assert.ok(bulkWriteArg, 'bulkWrite was called');
                assert.deepStrictEqual(markedFields(bulkWriteArg).traceContext, { traceparent: otel.TRACEPARENT });
                done();
            },
        );
    });

    it('clears stale traceContext on the tombstone when no span is active', done => {
        otel.deactivateSpan();
        client.putObjectNoVerWithOplogUpdate(
            collection,
            'bucket',
            'example',
            { key: 'replacement' },
            { vFormat: 'v0', originOp: 's3:ReplaceArchivedObject' },
            log,
            err => {
                assert.ifError(err);
                assert.strictEqual(markedFields(bulkWriteArg).traceContext, undefined);
                assert.ok(unsetFields(bulkWriteArg).includes('value.traceContext'));
                done();
            },
        );
    });
});

describe('MongoClientInterface:putObjectNoVerWithOplogUpdate', () => {
    let client;
    let collection;
    let bulkWriteArg;

    beforeAll(() => {
        client = new MongoClientInterface({});
    });

    beforeEach(() => {
        otel.resetMocks();
        otel.deactivateSpan();
        bulkWriteArg = null;
        collection = { namespace: 'metadata.bucket' };
        client.client = {
            bulkWrite: sinon.stub().callsFake(ops => {
                bulkWriteArg = ops;
                return Promise.resolve({ ok: 1, matchedCount: 2, modifiedCount: 2 });
            }),
        };
    });

    afterEach(() => {
        sinon.restore();
    });

    it('writes the new value over the object it marked', done => {
        client.putObjectNoVerWithOplogUpdate(
            collection,
            'bucket',
            'example',
            { key: 'replacement' },
            { vFormat: 'v0', originOp: 's3:ReplaceArchivedObject' },
            log,
            err => {
                assert.ifError(err);
                const put = bulkWriteArg[1];
                assert.strictEqual(put.name, 'updateOne');
                assert.strictEqual(put.upsert, false);
                assert.strictEqual(put.filter['value.deleted'], markedFields(bulkWriteArg).deleted);
                assert.deepStrictEqual(put.update.$set.value, { key: 'replacement' });
                done();
            },
        );
    });

    it('fails without creating anything when there is no object to mark', done => {
        client.client.bulkWrite = sinon.stub().resolves({ ok: 1, matchedCount: 0, modifiedCount: 0, upsertedCount: 0 });
        client.putObjectNoVerWithOplogUpdate(
            collection,
            'bucket',
            'example',
            { key: 'replacement' },
            { vFormat: 'v0', originOp: 's3:ReplaceArchivedObject' },
            log,
            err => {
                assert.strictEqual(err.is.InternalError, true);
                done();
            },
        );
    });
});
