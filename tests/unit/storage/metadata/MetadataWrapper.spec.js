const assert = require('assert');
const sinon = require('sinon');
const werelogs = require('werelogs');

const MetadataWrapper = require('../../../../lib/storage/metadata/MetadataWrapper');
const BucketInfo = require('../../../../lib/models/BucketInfo').default;

const logger = new werelogs.Logger('MetadataWrapper', 'debug', 'debug');

describe('MetadataWrapper::raftSessionId propagation', () => {
    let sandbox;
    let mockClient;
    let metadataWrapper;
    let mockLog;

    const bucketName = 'test-bucket';
    const objName = 'test-object';
    const testRaftSessionId = 123;

    const testBucketMD = {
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
        _mdBucketModelVersion: 19,
        _transient: false,
        _deleted: false,
    };

    const testObjectData = {
        bucket: bucketName,
        key: objName,
    };

    beforeEach(() => {
        sandbox = sinon.createSandbox();

        // Create mock backend client
        mockClient = {
            getBucketAttributes: sandbox.stub(),
            getBucketAndObject: sandbox.stub(),
        };

        // Create mock log
        mockLog = {
            debug: sandbox.stub(),
            trace: sandbox.stub(),
            error: sandbox.stub(),
        };
    });

    afterEach(() => {
        sandbox.restore();
    });

    describe('getBucket', () => {
        beforeEach(() => {
            // Create MetadataWrapper with mocked client
            metadataWrapper = new MetadataWrapper('mem', {}, null, logger);
            // Replace the client with our mock
            metadataWrapper.client = mockClient;
        });

        it('should propagate raftSessionId as third callback parameter when present', done => {
            mockClient.getBucketAttributes.callsFake((bucketName, log, callback) => {
                process.nextTick(() => callback(null, testBucketMD, testRaftSessionId));
            });

            metadataWrapper.getBucket(bucketName, mockLog, (err, bucketInfo, raftSessionId) => {
                assert.ifError(err);
                assert(bucketInfo instanceof BucketInfo);
                assert.strictEqual(bucketInfo.getName(), bucketName);
                assert.strictEqual(raftSessionId, testRaftSessionId);
                done();
            });
        });

        it('should work without raftSessionId', done => {
            mockClient.getBucketAttributes.callsFake((bucketName, log, callback) => {
                process.nextTick(() => callback(null, testBucketMD, undefined));
            });

            metadataWrapper.getBucket(bucketName, mockLog, (err, bucketInfo, raftSessionId) => {
                assert.ifError(err);
                assert(bucketInfo instanceof BucketInfo);
                assert.strictEqual(raftSessionId, undefined);
                done();
            });
        });

        it('should not return raftSessionId when error occurs', done => {
            const testError = new Error('Test error');
            mockClient.getBucketAttributes.callsFake((bucketName, log, callback) => {
                process.nextTick(() => callback(testError));
            });

            metadataWrapper.getBucket(bucketName, mockLog, (...args) => {
                assert.strictEqual(args.length, 1, 'Error callback should have only 1 parameter');
                assert.strictEqual(args[0], testError);
                done();
            });
        });
    });

    describe('getBucketAndObjectMD', () => {
        const testBucketInfo = BucketInfo.fromObj(testBucketMD);

        beforeEach(() => {
            // Create MetadataWrapper with mocked client
            metadataWrapper = new MetadataWrapper('mem', {}, null, logger);
            // Replace the client with our mock
            metadataWrapper.client = mockClient;
        });

        it('should propagate raftSessionId from backend', done => {
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(null, { bucket: testBucketInfo }, testRaftSessionId));
            });

            metadataWrapper.getBucketAndObjectMD(bucketName, objName, {}, mockLog, (err, data, raftSessionId) => {
                assert.ifError(err);
                assert.strictEqual(data.bucket, testBucketInfo);
                assert.strictEqual(raftSessionId, testRaftSessionId);
                done();
            });
        });

        it('should work without raftSessionId', done => {
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(null, { bucket: testBucketInfo }, undefined));
            });

            metadataWrapper.getBucketAndObjectMD(bucketName, objName, {}, mockLog, (err, data, raftSessionId) => {
                assert.ifError(err);
                assert.strictEqual(data.bucket, testBucketInfo);
                assert.strictEqual(raftSessionId, undefined);
                done();
            });
        });

        it('should decode the bucket and object returned as strings', done => {
            const bucketAndObject = { bucket: testBucketInfo.serialize(), obj: JSON.stringify(testObjectData) };
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(null, bucketAndObject, testRaftSessionId));
            });

            metadataWrapper.getBucketAndObjectMD(bucketName, objName, {}, mockLog, (err, data, raftSessionId) => {
                assert.ifError(err);
                assert(data.bucket instanceof BucketInfo);
                assert.strictEqual(data.bucket.serialize(), testBucketInfo.serialize());
                assert.deepStrictEqual(data.obj, testObjectData);
                assert.strictEqual(raftSessionId, testRaftSessionId);
                done();
            });
        });

        it('should pass the bucket and object returned decoded through', done => {
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(null, { bucket: testBucketInfo, obj: testObjectData }));
            });

            metadataWrapper.getBucketAndObjectMD(bucketName, objName, {}, mockLog, (err, data) => {
                assert.ifError(err);
                assert.strictEqual(data.bucket, testBucketInfo);
                assert.strictEqual(data.obj, testObjectData);
                done();
            });
        });

        it('should fail with InternalError when the bucket is not valid JSON', done => {
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(null, { bucket: '{not json' }));
            });

            metadataWrapper.getBucketAndObjectMD(bucketName, objName, {}, mockLog, err => {
                assert(err?.is?.InternalError);
                done();
            });
        });

        it('should fail with InternalError when the object is not valid JSON', done => {
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(null, { bucket: testBucketInfo, obj: '{not json' }));
            });

            metadataWrapper.getBucketAndObjectMD(bucketName, objName, {}, mockLog, err => {
                assert(err?.is?.InternalError);
                done();
            });
        });

        it('should not propagate raftSessionId when error occurs', done => {
            const testError = new Error('Test error');
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(testError));
            });

            metadataWrapper.getBucketAndObjectMD(bucketName, objName, {}, mockLog, (...args) => {
                assert.strictEqual(args.length, 1, 'Error callback should have only 1 parameter');
                assert.strictEqual(args[0], testError);
                done();
            });
        });
    });
});

describe('MetadataWrapper::abortMPU', () => {
    let sandbox;
    let metadataWrapper;
    let mockLog;

    const bucketName = 'test-bucket';
    const objectKey = 'test-object';
    const replayId = 'test-upload-id';

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        mockLog = {
            debug: sandbox.stub(),
            trace: sandbox.stub(),
            error: sandbox.stub(),
        };
        metadataWrapper = new MetadataWrapper('mem', {}, null, logger);
    });

    afterEach(() => {
        sandbox.restore();
    });

    it('should be a successful no-op if the client does not implement abortMPU', done => {
        metadataWrapper.client = {};
        metadataWrapper.abortMPU(bucketName, objectKey, replayId, mockLog, (...args) => {
            assert.strictEqual(args.length, 0);
            done();
        });
    });

    it('should call the client abortMPU with bucketName, objectKey and replayId', done => {
        const abortMPU = sandbox.stub().callsFake((bucket, key, id, log, cb) => process.nextTick(cb));
        metadataWrapper.client = { abortMPU };
        metadataWrapper.abortMPU(bucketName, objectKey, replayId, mockLog, err => {
            assert.ifError(err);
            assert(abortMPU.calledOnce);
            const [bucketArg, keyArg, idArg, logArg] = abortMPU.firstCall.args;
            assert.strictEqual(bucketArg, bucketName);
            assert.strictEqual(keyArg, objectKey);
            assert.strictEqual(idArg, replayId);
            assert.strictEqual(logArg, mockLog);
            done();
        });
    });

    it('should propagate an error from the client abortMPU', done => {
        const testError = new Error('Test error');
        metadataWrapper.client = {
            abortMPU: (bucket, key, id, log, cb) => process.nextTick(() => cb(testError)),
        };
        metadataWrapper.abortMPU(bucketName, objectKey, replayId, mockLog, err => {
            assert.strictEqual(err, testError);
            done();
        });
    });
});
