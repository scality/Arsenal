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
const markPipeline = ops => ops.find(op => Array.isArray(op.update) && op.update.some(stage => stage.$unset)).update;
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
// and delete, as deleteObjectVer sends them. By default the master holds the
// version, and becomes a placeholder.
function verResult({ master = { matchedCount: 1, modifiedCount: 1 }, marked = 1, deleted = 1 } = {}) {
    return Object.assign(deleteResult({ matchedCount: master.matchedCount + marked, deletedCount: deleted }), {
        updateResults: new Map([
            [0, master],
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

    // The placeholder version id the batch writes, if the master holds the version.
    const placeholderVersionId = ops =>
        ops[0].update[0].$set.value.$cond[1].$mergeObjects.find(operand => typeof operand === 'object').versionId;

    it('deleteObjectVer:: should write the placeholder then delete the version in one batch', done => {
        const bulkWrite = stubBulkWrite(client, verResult());
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        const collection = collectionStub();
        client.deleteObjectVer(collection, 'example-bucket', 'example-object', { versionId: '1234' }, logger, err => {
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
            // an absent master is not recreated by the batch
            assert.strictEqual(ops[0].upsert, false);
            // the placeholder repaired later is the one written by the batch
            assert.strictEqual(deleteOrRepairPHD.args[0][3].versionId, placeholderVersionId(ops));
            // the version and the placeholder are marked with the same token
            assert.strictEqual(deleteOrRepairPHD.args[0][5], markedFields(ops).deleted);
            return done();
        });
    });

    it('deleteObjectVer:: should only delete the version when the master holds another one', done => {
        stubBulkWrite(client, verResult({ master: { matchedCount: 1, modifiedCount: 0 } }));
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        const restoreAbsentMaster = sinon.stub(client, 'restoreAbsentMaster').callsArg(5);
        client.deleteObjectVer(
            collectionStub(),
            'example-bucket',
            'example-object',
            { versionId: '1234' },
            logger,
            err => {
                assert.ifError(err);
                assert(deleteOrRepairPHD.notCalled);
                assert(restoreAbsentMaster.notCalled);
                return done();
            },
        );
    });

    it('deleteObjectVer:: should fail when the version is not found behind another master', done => {
        stubBulkWrite(client, verResult({ master: { matchedCount: 1, modifiedCount: 0 }, marked: 0, deleted: 0 }));
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        client.deleteObjectVer(
            collectionStub(),
            'example-bucket',
            'example-object',
            { versionId: '1234' },
            logger,
            err => {
                assert(err.is.NoSuchKey);
                assert(deleteOrRepairPHD.notCalled);
                return done();
            },
        );
    });

    it('deleteObjectVer:: should ignore a version not found behind the placeholder', done => {
        stubBulkWrite(client, verResult({ marked: 0, deleted: 0 }));
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        client.deleteObjectVer(
            collectionStub(),
            'example-bucket',
            'example-object',
            { versionId: '1234' },
            logger,
            err => {
                assert.ifError(err);
                assert(deleteOrRepairPHD.calledOnce);
                return done();
            },
        );
    });

    it('deleteObjectVer:: should restore an absent master', done => {
        stubBulkWrite(client, verResult({ master: { matchedCount: 0, modifiedCount: 0 } }));
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        const restoreAbsentMaster = sinon.stub(client, 'restoreAbsentMaster').callsArg(5);
        const params = { versionId: '1234' };
        client.deleteObjectVer(collectionStub(), 'example-bucket', 'example-object', params, logger, err => {
            assert.ifError(err);
            assert(deleteOrRepairPHD.notCalled);
            assert(restoreAbsentMaster.calledOnce);
            assert.strictEqual(restoreAbsentMaster.args[0][3], params);
            return done();
        });
    });

    it('deleteObjectVer:: should fail when neither the master nor the version is found', done => {
        stubBulkWrite(client, verResult({ master: { matchedCount: 0, modifiedCount: 0 }, marked: 0, deleted: 0 }));
        const restoreAbsentMaster = sinon.stub(client, 'restoreAbsentMaster').callsArg(5);
        client.deleteObjectVer(
            collectionStub(),
            'example-bucket',
            'example-object',
            { versionId: '1234' },
            logger,
            err => {
                assert(err.is.NoSuchKey);
                assert(restoreAbsentMaster.notCalled);
                return done();
            },
        );
    });

    it('deleteObjectVer:: should fail when deleteOrRepairPHD fails', done => {
        stubBulkWrite(client, verResult());
        sinon.stub(client, 'deleteOrRepairPHD').callsFake((...args) => args[9](errors.InternalError));
        client.deleteObjectVer(
            collectionStub(),
            'example-bucket',
            'example-object',
            { versionId: '1234' },
            logger,
            err => {
                assert(err.is.InternalError);
                return done();
            },
        );
    });

    it('deleteObjectVer:: should fail when the marked version was not deleted', done => {
        stubBulkWrite(client, verResult({ deleted: 0 }));
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        client.deleteObjectVer(
            collectionStub(),
            'example-bucket',
            'example-object',
            { versionId: '1234' },
            logger,
            err => {
                assert(err.is.InternalError);
                assert(deleteOrRepairPHD.notCalled);
                return done();
            },
        );
    });

    it('deleteObjectVer:: should fail when the batch stops on a write error', done => {
        const error = new Error('Mongo client ordered bulk write encountered a write error.');
        error.writeErrors = new Map([[1, { code: 2, message: 'mark failed' }]]);
        error.partialResult = verResult({ marked: 0, deleted: 0 });
        stubBulkWrite(client, () => Promise.reject(error));
        const deleteOrRepairPHD = sinon.stub(client, 'deleteOrRepairPHD').callsArg(9);
        client.deleteObjectVer(
            collectionStub(),
            'example-bucket',
            'example-object',
            { versionId: '1234' },
            logger,
            err => {
                assert(err.is.InternalError);
                assert(deleteOrRepairPHD.notCalled);
                return done();
            },
        );
    });

    describe('restoreAbsentMaster', () => {
        const restore = (latest, vFormat = 'v1', upsertedCount = 1) => {
            const collection = { updateOne: sinon.stub().resolves({ upsertedCount }) };
            sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](...latest));
            const asyncRepair = sinon.stub(client, 'asyncRepair');
            const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
            return new Promise((resolve, reject) =>
                client.restoreAbsentMaster(
                    collection,
                    'example-bucket',
                    'example-object',
                    { versionId: '1234', vFormat },
                    logger,
                    err => {
                        if (err) {
                            return reject(err);
                        }
                        clock.tick(15000);
                        return resolve({ updateOne: collection.updateOne, asyncRepair });
                    },
                ),
            );
        };

        it('should leave the master absent when no version is left', async () => {
            const { updateOne } = await restore([errors.NoSuchKey]);
            assert(updateOne.notCalled);
        });

        it('should leave the master absent when a newer version is left', async () => {
            const { updateOne } = await restore([null, { versionId: '1233' }]);
            assert(updateOne.notCalled);
        });

        it('should leave the master absent when a delete marker is now the latest version in v1', async () => {
            const { updateOne } = await restore([null, { versionId: '1235', isDeleteMarker: true }]);
            assert(updateOne.notCalled);
        });

        it('should restore the master of a delete marker now the latest version in v0', async () => {
            const { updateOne } = await restore([null, { versionId: '1235', isDeleteMarker: true }], 'v0');
            assert(updateOne.calledOnce);
        });

        it('should write a placeholder to repair when an older version is now the latest one', async () => {
            const { updateOne, asyncRepair } = await restore([null, { versionId: '1235' }]);
            assert(updateOne.calledOnce);
            const [filter, update, options] = updateOne.args[0];
            assert.deepStrictEqual(filter, { _id: 'example-master-key' });
            assert.deepStrictEqual(options, { upsert: true });
            assert.strictEqual(update.$setOnInsert['value.isPHD'], true);
            assert(asyncRepair.calledOnce);
            assert.strictEqual(asyncRepair.args[0][3].versionId, update.$setOnInsert['value.versionId']);
        });

        it('should not repair a master put in the meantime', async () => {
            const { updateOne, asyncRepair } = await restore([null, { versionId: '1235' }], 'v1', 0);
            assert(updateOne.calledOnce);
            assert(asyncRepair.notCalled);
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
            return Promise.resolve(options.verboseResults ? verResult() : deleteResult());
        });

    it('deleteObjectVer:: stamps both deletes with the caller originOp', done => {
        const written = [];
        recordMarks(written);
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](errors.NoSuchKey));
        client.deleteObjectVer(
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

    it('deleteObjectVer:: marks the version and the placeholder with the same token', done => {
        const written = [];
        recordMarks(written);
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](errors.NoSuchKey));
        client.deleteObjectVer(collection, 'bucket', 'example', { versionId: '1234', vFormat: 'v0' }, logger, err => {
            assert.ifError(err);
            assert.strictEqual(written.length, 2);
            // consumers pair the two delete events by comparing their values
            assert.ok(written[0].deleted);
            assert.strictEqual(written[1].deleted, written[0].deleted);
            done();
        });
    });

    it("deleteObjectVer:: repairs the master with the promoted version's originOp", done => {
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
        client.deleteObjectVer(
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
