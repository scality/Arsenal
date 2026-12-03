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
        beforeEach(() => {
            // Create MetadataWrapper with mocked client
            metadataWrapper = new MetadataWrapper('mem', {}, null, logger);
            // Replace the client with our mock
            metadataWrapper.client = mockClient;
        });

        it('should propagate raftSessionId from backend', done => {
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(null, testObjectData, testRaftSessionId));
            });

            metadataWrapper.getBucketAndObjectMD(bucketName, objName, {}, mockLog, (err, data, raftSessionId) => {
                assert.ifError(err);
                assert.deepStrictEqual(data, testObjectData);
                assert.strictEqual(raftSessionId, testRaftSessionId);
                done();
            });
        });

        it('should work without raftSessionId', done => {
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(null, testObjectData, undefined));
            });

            metadataWrapper.getBucketAndObjectMD(bucketName, objName, {}, mockLog, (err, data, raftSessionId) => {
                assert.ifError(err);
                assert.deepStrictEqual(data, testObjectData);
                assert.strictEqual(raftSessionId, undefined);
                done();
            });
        });

        it('should parse the object returned as a string', done => {
            const bucketAndObject = { bucket: '{"name":"b"}', obj: JSON.stringify(testObjectData) };
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(null, bucketAndObject, testRaftSessionId));
            });

            metadataWrapper.getBucketAndObjectMD(bucketName, objName, {}, mockLog, (err, data, raftSessionId) => {
                assert.ifError(err);
                assert.deepStrictEqual(data, { bucket: bucketAndObject.bucket, obj: testObjectData });
                assert.strictEqual(raftSessionId, testRaftSessionId);
                done();
            });
        });

        it('should pass the object returned as an object through', done => {
            const bucketAndObject = { bucket: '{"name":"b"}', obj: testObjectData };
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(null, bucketAndObject));
            });

            metadataWrapper.getBucketAndObjectMD(bucketName, objName, {}, mockLog, (err, data) => {
                assert.ifError(err);
                assert.strictEqual(data.obj, testObjectData);
                done();
            });
        });

        it('should fail with InternalError when the object is not valid JSON', done => {
            mockClient.getBucketAndObject.callsFake((bucket, obj, params, log, callback) => {
                process.nextTick(() => callback(null, { bucket: '{}', obj: '{not json' }));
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
