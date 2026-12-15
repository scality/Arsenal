// Mock @opentelemetry/api so the trace-context tests below can drive
// the active-span state without bringing up an OTEL SDK. Existing
// delObject tests don't touch OTEL; with these defaults the mocks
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
const werelogs = require('werelogs');
const logger = new werelogs.Logger('MongoClientInterface', 'debug', 'debug');
const errors = require('../../../../../lib/errors').default;
const sinon = require('sinon');
const MongoClientInterface = require('../../../../../lib/storage/metadata/mongoclient/MongoClientInterface');
const utils = require('../../../../../lib/storage/metadata/mongoclient/utils');
const { makeOtelHelpers } = require('../otelMockHelpers');

// What the mark-as-deleted operation ends up writing on `value`, whatever
// order its stages are in.
const markPipeline = ops => ops.find(op => Array.isArray(op.update)).update;
const markedFields = ops =>
    Object.assign(
        {},
        ...markPipeline(ops).flatMap(stage =>
            stage.$set ? stage.$set.value.$mergeObjects.filter(operand => typeof operand === 'object') : [],
        ),
    );
const unsetFields = ops => markPipeline(ops).flatMap(stage => stage.$unset || []);

const otel = makeOtelHelpers({
    active: mockOtelActive,
    getSpan: mockOtelGetSpan,
    inject: mockOtelInject,
});

function deleteResult(overrides) {
    return Object.assign({ ok: 1, matchedCount: 1, modifiedCount: 1, deletedCount: 1 }, overrides);
}

// Per-operation results of the placeholder write followed by the version mark
// and delete, as deleteObjectVerMaster sends them.
function verMasterResult({ placeholder = { matchedCount: 1, didUpsert: false }, marked = 1, deleted = 1 } = {}) {
    return Object.assign(deleteResult({ matchedCount: placeholder.matchedCount + marked, deletedCount: deleted }), {
        updateResults: new Map([
            [0, placeholder],
            [1, { matchedCount: marked }],
        ]),
        deleteResults: new Map([[2, { deletedCount: deleted }]]),
    });
}

// Mark and delete are sent as one client-level bulkWrite, so the stub belongs
// on the client; the collection only has to name its namespace.
const collectionStub = () => ({ namespace: 'metadata.example-bucket' });

function stubBulkWrite(client, behaviour) {
    const bulkWrite =
        typeof behaviour === 'function' ? sinon.stub().callsFake(behaviour) : sinon.stub().resolves(behaviour);
    client.client = { bulkWrite };
    return bulkWrite;
}

describe('MongoClientInterface:delObject', () => {
    let client;

    beforeAll(done => {
        client = new MongoClientInterface({});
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

    it('delObject::should fail when getBucketVFormat fails', done => {
        sinon.stub(client, 'getCollection').callsFake(() => ({}));
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(errors.InternalError));
        client.deleteObject('example-bucket', 'example-object', {}, logger, err => {
            assert(err.is.InternalError);
            return done();
        });
    });

    it('delObject::should call deleteObjectNoVer when no versionId', done => {
        sinon.stub(client, 'getCollection').callsFake(() => ({}));
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        const deleteObjectNoVerSpy = sinon.spy();
        sinon.stub(client, 'deleteObjectNoVer').callsFake(deleteObjectNoVerSpy);
        client.deleteObject('example-bucket', 'example-object', {}, logger, {});
        const args = [{}, 'example-bucket', 'example-object', { vFormat: 'v0' }, logger, {}];
        assert(deleteObjectNoVerSpy.calledOnceWith(...args));
        return done();
    });

    it('delObject::should call deleteObjectVer when no versionId', done => {
        sinon.stub(client, 'getCollection').callsFake(() => ({}));
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        const deleteObjectVerSpy = sinon.spy();
        sinon.stub(client, 'deleteObjectVer').callsFake(deleteObjectVerSpy);
        const params = {
            versionId: '1234',
        };
        client.deleteObject('example-bucket', 'example-object', params, logger, {});
        params.vFormat = 'v0';
        const args = [{}, 'example-bucket', 'example-object', params, logger, {}];
        assert(deleteObjectVerSpy.calledOnceWith(...args));
        return done();
    });

    it('deleteObjectNoVer:: should fail when internalDeleteObject fails', done => {
        const internalDeleteObjectStub = sinon
            .stub(client, 'internalDeleteObject')
            .callsArgWith(8, errors.InternalError);
        client.deleteObjectNoVer(null, 'example-bucket', 'example-object', {}, logger, err => {
            assert(internalDeleteObjectStub.calledOnce);
            assert(err.is.InternalError);
            return done();
        });
    });

    it('deleteObjectNoVer:: should not fail', done => {
        sinon.stub(client, 'internalDeleteObject').callsArgWith(8, null, { ok: 1 });
        client.deleteObjectNoVer(null, 'example-bucket', 'example-object', {}, logger, err => {
            assert.deepStrictEqual(err, null);
            return done();
        });
    });

    it('deleteObjectVer:: should fail when findOne fails', done => {
        const collection = {
            findOne: () => Promise.resolve(errors.InternalError),
        };
        client.deleteObjectVer(collection, 'example-bucket', 'example-object', {}, logger, err => {
            assert(err.is.InternalError);
            return done();
        });
    });

    it('deleteObjectVer:: should fail when no key found', done => {
        const collection = {
            findOne: () => Promise.resolve(null),
        };
        sinon.stub(client, 'isLatestLocalizedVersion').callsFake((...args) => args[5](null, false));
        sinon.stub(client, 'internalDeleteObject').callsArgWith(8, errors.NoSuchKey);
        client.deleteObjectVer(collection, 'example-bucket', 'example-object', { versionId: '1234' }, logger, err => {
            assert(err.is.NoSuchKey);
            return done();
        });
    });

    it('deleteObjectVer:: should call deleteObjectVerNotMaster when version is not the latest localized one', done => {
        const collection = {
            findOne: () => Promise.resolve(null),
        };
        sinon.stub(client, 'isLatestLocalizedVersion').callsFake((...args) => args[5](null, false));
        const deleteObjectVerNotMaster = sinon.stub(client, 'deleteObjectVerNotMaster').callsArg(5);
        const deleteObjectVerMaster = sinon.stub(client, 'deleteObjectVerMaster');
        const params = { versionId: '1234' };
        client.deleteObjectVer(collection, 'example-bucket', 'example-object', params, logger, err => {
            assert.ifError(err);
            assert(deleteObjectVerNotMaster.calledOnce);
            assert(deleteObjectVerMaster.notCalled);
            return done();
        });
    });

    it('deleteObjectVer:: should call deleteObjectVerMaster when the version is the latest localized one', done => {
        const collection = {
            findOne: () => Promise.resolve(null),
        };
        sinon.stub(client, 'isLatestLocalizedVersion').callsFake((...args) => args[5](null, true));
        const deleteObjectVerNotMaster = sinon.stub(client, 'deleteObjectVerNotMaster');
        const deleteObjectVerMaster = sinon.stub(client, 'deleteObjectVerMaster').callsArg(5);
        const params = { versionId: '1234' };
        client.deleteObjectVer(collection, 'example-bucket', 'example-object', params, logger, err => {
            assert.ifError(err);
            assert(deleteObjectVerMaster.calledOnce);
            assert(deleteObjectVerNotMaster.notCalled);
            return done();
        });
    });

    it('deleteObjectVer:: should call deleteObjectVerMaster when mst is phd', done => {
        const mst = {
            value: {
                isPHD: true,
            },
        };
        const collection = {
            findOne: () => Promise.resolve(mst),
        };
        const deleteObjectVerMasterSpy = sinon.spy();
        sinon.stub(client, 'deleteObjectVerMaster').callsFake((c, bucketName, objName, params, logs, next) => {
            deleteObjectVerMasterSpy();
            return next();
        });
        client.deleteObjectVer(collection, 'example-bucket', 'example-object', {}, logger, () => {
            assert(deleteObjectVerMasterSpy.calledOnce);
            return done();
        });
    });

    it('deleteObjectVer:: should call deleteObjectVerMaster when version is last', done => {
        const mst = {
            value: {
                versionId: '1234',
            },
        };
        const collection = {
            findOne: () => Promise.resolve(mst),
        };
        const deleteObjectVerMasterSpy = sinon.spy();
        sinon.stub(client, 'deleteObjectVerMaster').callsFake((c, bucketName, objName, params, logs, next) => {
            deleteObjectVerMasterSpy();
            return next();
        });
        client.deleteObjectVer(collection, 'example-bucket', 'example-object', { versionId: '1234' }, logger, () => {
            assert(deleteObjectVerMasterSpy.calledOnce);
            return done();
        });
    });

    it('deleteObjectVerNotMaster:: should fail when findOneAndDelete fails', done => {
        sinon.stub(client, 'internalDeleteObject').callsArgWith(8, errors.InternalError);
        client.deleteObjectVerNotMaster(null, 'example-bucket', 'example-object', {}, logger, err => {
            assert(err.is.InternalError);
            return done();
        });
    });

    it('deleteObjectVerMaster:: should fail when deleteOrRepairPHD fails', done => {
        stubBulkWrite(client, verMasterResult());
        sinon.stub(client, 'deleteOrRepairPHD').callsFake((...args) => args[9](errors.InternalError));
        client.deleteObjectVerMaster(collectionStub(), 'example-bucket', 'example-object', {}, logger, err => {
            assert(err.is.InternalError);
            return done();
        });
    });

    it('deleteObjectVerMaster:: should not fail', done => {
        stubBulkWrite(client, verMasterResult());
        sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        client.deleteObjectVerMaster(collectionStub(), 'example-bucket', 'example-object', {}, logger, err => {
            assert.deepStrictEqual(err, undefined);
            return done();
        });
    });

    it('deleteObjectVerMaster:: should write the placeholder then delete the version in one batch', done => {
        const bulkWrite = stubBulkWrite(client, verMasterResult());
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        const collection = collectionStub();
        client.deleteObjectVerMaster(collection, 'example-bucket', 'example-object', {}, logger, err => {
            assert.ifError(err);
            assert(bulkWrite.calledOnce);
            const [ops, options] = bulkWrite.args[0];
            assert.deepStrictEqual(options, { ordered: true, verboseResults: true });
            assert.deepStrictEqual(
                ops.map(o => [o.name, o.filter._id]),
                [
                    ['updateOne', 'example-master-key'],
                    ['updateOne', 'example-version-key'],
                    ['deleteOne', 'example-version-key'],
                ],
            );
            assert(ops.every(o => o.namespace === collection.namespace));
            const placeholder = ops[0];
            assert.strictEqual(placeholder.upsert, true);
            assert.strictEqual(placeholder.update.$set['value.isPHD'], true);
            assert.strictEqual(placeholder.update.$set['value.deleted'], false);
            // the placeholder repaired later is the one written by the batch
            assert.strictEqual(deleteOrRepairPHD.args[0][3].versionId, placeholder.update.$set['value.versionId']);
            // the version and the placeholder are marked with the same token
            assert.strictEqual(deleteOrRepairPHD.args[0][5], markedFields(ops).deleted);
            return done();
        });
    });

    it('deleteObjectVerMaster:: should ignore a version not found despite the placeholder match', done => {
        // the placeholder alone makes the aggregate matched count non-zero
        stubBulkWrite(client, verMasterResult({ marked: 0, deleted: 0 }));
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        client.deleteObjectVerMaster(collectionStub(), 'example-bucket', 'example-object', {}, logger, err => {
            assert.ifError(err);
            assert(deleteOrRepairPHD.calledOnce);
            return done();
        });
    });

    it('deleteObjectVerMaster:: should fail when the marked version was not deleted', done => {
        stubBulkWrite(client, verMasterResult({ deleted: 0 }));
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        client.deleteObjectVerMaster(collectionStub(), 'example-bucket', 'example-object', {}, logger, err => {
            assert(err.is.InternalError);
            assert(deleteOrRepairPHD.notCalled);
            return done();
        });
    });

    it('deleteObjectVerMaster:: should fail when the placeholder was not written', done => {
        stubBulkWrite(client, verMasterResult({ placeholder: { matchedCount: 0, didUpsert: false } }));
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        client.deleteObjectVerMaster(collectionStub(), 'example-bucket', 'example-object', {}, logger, err => {
            assert(err.is.InternalError);
            assert(deleteOrRepairPHD.notCalled);
            return done();
        });
    });

    it('deleteObjectVerMaster:: should fail when the batch stops on a write error', done => {
        const error = new Error('Mongo client ordered bulk write encountered a write error.');
        error.writeErrors = new Map([[1, { code: 2, message: 'mark failed' }]]);
        error.partialResult = verMasterResult({ marked: 0, deleted: 0 });
        stubBulkWrite(client, () => Promise.reject(error));
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        client.deleteObjectVerMaster(collectionStub(), 'example-bucket', 'example-object', {}, logger, err => {
            assert(err.is.InternalError);
            assert(deleteOrRepairPHD.notCalled);
            return done();
        });
    });

    it('deleteOrRepairPHD:: should not fail', done => {
        sinon.useFakeTimers();
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](null, { isDeleteMarker: false }));
        sinon.stub(client, 'internalDeleteObject').callsArg(8);
        sinon.stub(client, 'asyncRepair');
        client.deleteOrRepairPHD(
            {},
            'example-bucket',
            'example-object',
            {},
            'v0',
            'token',
            's3:ObjectRemoved:Delete',
            undefined,
            logger,
            err => {
                assert.deepStrictEqual(err, null);
                return done();
            },
        );
    });

    it("repair:: should keep the promoted version's originOp", done => {
        const collection = {
            findOneAndReplace: sinon.stub().resolves({ ok: 1 }),
        };
        const master = {
            versionId: '1234',
        };
        const objVal = {
            originOp: 's3:ObjectCreated:Put',
        };
        sinon.restore();
        client.repair(collection, 'example-bucket', 'example-object', objVal, master, 'v0', logger, () => {
            assert.deepEqual(collection.findOneAndReplace.args[0][1], {
                _id: 'example-object',
                value: {
                    originOp: 's3:ObjectCreated:Put',
                },
            });
            return done();
        });
    });

    it('internalDeleteObject:: should fail when no object is found', done => {
        stubBulkWrite(client, deleteResult({ matchedCount: 0, modifiedCount: 0, deletedCount: 0 }));
        client.internalDeleteObject(
            collectionStub(),
            'example-bucket',
            'example-object',
            null,
            'token',
            undefined,
            undefined,
            logger,
            err => {
                assert(err.is.NoSuchKey);
                return done();
            },
        );
    });

    it('internalDeleteObject:: should set correct originOp when', done => {
        const bulkWrite = stubBulkWrite(client, deleteResult());
        const originOp = 's3:TestOriginOp:Created';
        client.internalDeleteObject(
            collectionStub(),
            'example-bucket',
            'example-object',
            {},
            'token',
            originOp,
            undefined,
            logger,
            () => {
                assert.deepEqual(markedFields(bulkWrite.args[0][0]).originOp, originOp);
                return done();
            },
        );
    });

    it('internalDeleteObject:: should mark and delete the object with the given token', done => {
        const bulkWrite = stubBulkWrite(client, deleteResult());
        const collection = collectionStub();
        client.internalDeleteObject(
            collection,
            'example-bucket',
            'example-object',
            null,
            'token',
            undefined,
            undefined,
            logger,
            err => {
                assert.deepEqual(err, null);
                assert(bulkWrite.calledOnce);
                const ops = bulkWrite.args[0][0];
                assert.strictEqual(ops.length, 2);
                // both operations are sent as one command, against the same collection
                assert.deepStrictEqual(
                    ops.map(o => [o.name, o.namespace]),
                    [
                        ['updateOne', collection.namespace],
                        ['deleteOne', collection.namespace],
                    ],
                );
                // the delete only matches the object marked by this call
                assert.strictEqual(markedFields(ops).deleted, 'token');
                assert.strictEqual(ops[1].filter['value.deleted'], 'token');
                return done();
            },
        );
    });

    it('internalDeleteObject:: should get PHD object with versionId', done => {
        const bulkWrite = stubBulkWrite(client, deleteResult());
        const filter = {
            'value.isPHD': true,
            'value.versionId': '1234',
        };
        client.internalDeleteObject(
            collectionStub(),
            'example-bucket',
            'example-object',
            filter,
            'token',
            undefined,
            undefined,
            logger,
            err => {
                assert.ifError(err);
                const ops = bulkWrite.args[0][0];
                assert(ops[0].filter['value.isPHD']);
                assert.strictEqual(ops[0].filter['value.versionId'], '1234');
                assert.strictEqual(ops[1].filter['value.versionId'], '1234');
                return done();
            },
        );
    });

    it('internalDeleteObject:: should leave the data locations out of the marked value', done => {
        const bulkWrite = stubBulkWrite(client, deleteResult());
        client.internalDeleteObject(
            collectionStub(),
            'example-bucket',
            'example-object',
            null,
            'token',
            undefined,
            undefined,
            logger,
            err => {
                assert.ifError(err);
                assert.ok(unsetFields(bulkWrite.args[0][0]).includes('value.location'));
                return done();
            },
        );
    });

    it('internalDeleteObject:: should fail with DeleteConflict when the marked object is gone', done => {
        stubBulkWrite(client, deleteResult({ deletedCount: 0 }));
        client.internalDeleteObject(
            collectionStub(),
            'example-bucket',
            'example-object',
            null,
            'token',
            undefined,
            undefined,
            logger,
            err => {
                assert(err.is.DeleteConflict);
                return done();
            },
        );
    });
});

describe('MongoClientInterface:internalDeleteObject trace-context plumbing', () => {
    let client;
    let collection;
    let bulkWriteArg;

    beforeAll(() => {
        client = new MongoClientInterface({});
    });

    beforeEach(() => {
        otel.resetMocks();
        bulkWriteArg = null;
        collection = collectionStub();
        stubBulkWrite(client, ops => {
            bulkWriteArg = ops;
            return Promise.resolve(deleteResult());
        });
    });

    afterEach(() => {
        sinon.restore();
    });

    it('sets the given traceContext on the marked value', done => {
        const traceContext = { traceparent: otel.TRACEPARENT };
        client.internalDeleteObject(
            collection,
            'bucket',
            'example',
            {},
            'token',
            undefined,
            traceContext,
            logger,
            err => {
                assert.ifError(err);
                assert.ok(bulkWriteArg, 'bulkWrite was called');
                assert.deepStrictEqual(markedFields(bulkWriteArg).traceContext, traceContext);
                done();
            },
        );
    });

    it("clears the loaded objVal's stale traceContext when none is given", done => {
        client.internalDeleteObject(collection, 'bucket', 'example', {}, 'token', undefined, undefined, logger, err => {
            assert.ifError(err);
            assert.strictEqual(markedFields(bulkWriteArg).traceContext, undefined);
            // a context stored by a prior write must not be carried forward
            assert.ok(unsetFields(bulkWriteArg).includes('value.traceContext'));
            done();
        });
    });

    it('returns NoSuchKey when target object is not found', done => {
        stubBulkWrite(client, deleteResult({ matchedCount: 0, modifiedCount: 0, deletedCount: 0 }));
        client.internalDeleteObject(collection, 'bucket', 'missing', {}, 'token', undefined, undefined, logger, err => {
            assert.ok(err);
            assert(err.is.NoSuchKey);
            done();
        });
    });

    // Records the value of each mark-as-deleted write sent to the client.
    const recordMarks = written =>
        stubBulkWrite(client, (ops, options) => {
            written.push(markedFields(ops));
            return Promise.resolve(options.verboseResults ? verMasterResult() : deleteResult());
        });

    it('deleteObjectVerMaster:: stamps both deletes with the caller originOp', done => {
        const written = [];
        recordMarks(written);
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](errors.NoSuchKey));
        client.deleteObjectVerMaster(
            collection,
            'bucket',
            'example',
            { versionId: '1234', vFormat: 'v0' },
            logger,
            err => {
                assert.ifError(err);
                assert.deepStrictEqual(
                    written.map(value => value.originOp),
                    ['s3:LifecycleExpiration:Delete', 's3:LifecycleExpiration:Delete'],
                );
                done();
            },
            's3:LifecycleExpiration:Delete',
        );
    });

    it('deleteObjectVerMaster:: marks the version and the placeholder with the same token', done => {
        const written = [];
        recordMarks(written);
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](errors.NoSuchKey));
        client.deleteObjectVerMaster(
            collection,
            'bucket',
            'example',
            { versionId: '1234', vFormat: 'v0' },
            logger,
            err => {
                assert.ifError(err);
                assert.strictEqual(written.length, 2);
                // consumers pair the two delete events by comparing their values
                assert.ok(written[0].deleted);
                assert.strictEqual(written[1].deleted, written[0].deleted);
                done();
            },
        );
    });

    it("deleteObjectVerMaster:: repairs the master with the promoted version's originOp", done => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
        const written = [];
        recordMarks(written);
        collection.findOneAndReplace = sinon.stub().callsFake((filter, doc) => {
            written.push(doc.value);
            return Promise.resolve({ ok: 1 });
        });
        // another version is left, so the master is repaired instead of deleted
        sinon
            .stub(client, 'getLatestVersion')
            .callsFake((...args) =>
                args[4](null, { key: 'example', versionId: '1233', originOp: 's3:ObjectCreated:Put' }),
            );
        client.deleteObjectVerMaster(
            collection,
            'bucket',
            'example',
            { versionId: '1234', vFormat: 'v0' },
            logger,
            err => {
                assert.ifError(err);
                clock.tick(15000);
                setImmediate(() => {
                    clock.restore();
                    assert.deepStrictEqual(
                        written.map(value => value.originOp),
                        ['s3:LifecycleExpiration:Delete', 's3:ObjectCreated:Put'],
                    );
                    done();
                });
            },
            's3:LifecycleExpiration:Delete',
        );
    });
});
