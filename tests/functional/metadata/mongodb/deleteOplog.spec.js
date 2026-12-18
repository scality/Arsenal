const assert = require('assert');
const werelogs = require('werelogs');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { context, propagation, trace } = require('@opentelemetry/api');
const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
const { W3CTraceContextPropagator } = require('@opentelemetry/core');

const BucketInfo = require('../../../../lib/models/BucketInfo').default;
const ObjectMD = require('../../../../lib/models/ObjectMD').default;
const MetadataWrapper = require('../../../../lib/storage/metadata/MetadataWrapper');

const logger = new werelogs.Logger('MongoClientInterface', 'debug', 'debug');

const IMPL_NAME = 'mongodb';
const DB_NAME = 'metadata';
const BUCKET_NAME = 'test-bucket-delete-oplog';
const NS = `${DB_NAME}.${BUCKET_NAME}`;

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_ID = '00f067aa0ba902b7';
const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;

// Whether the server logs the rewritten object as a diff or as a whole-document
// replacement depends on the key length, so both are exercised. Only the v0 key
// format is used, to keep the stored _id equal to the object key.
const keyVariations = [
    { label: 'short key', key: 'k' },
    { label: 'long key', key: 'an-object-key-long-enough-for-the-oplog-diff-path' },
];

const mongoserver = new MongoMemoryReplSet({
    debug: false,
    instanceOpts: [{ port: 27025 }],
    replSet: {
        name: 'rs0',
        count: 1,
        DB_NAME,
        storageEngine: 'wiredTiger',
    },
});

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

function call(obj, method, ...args) {
    return new Promise((resolve, reject) => {
        obj[method](...args, (err, res) => (err ? reject(err) : resolve(res)));
    });
}

function objectValue(key) {
    return new ObjectMD()
        .setKey(key)
        .setDataStoreName('us-east-1')
        .setContentLength(42)
        .setLocation([{ key: 'somedatakey', size: 42, start: 0, dataStoreName: 'us-east-1' }])
        .getValue();
}

// The value the oplog event carries, whichever encoding the server picked.
function loggedValue(event) {
    if (event.operationType === 'update') {
        return event.updateDescription.updatedFields.value;
    }
    return event.fullDocument && event.fullDocument.value;
}

describe('MongoClientInterface::oplog of deletes', () => {
    let metadata;
    let collection;
    let oplog;

    async function nextEvent(stream) {
        let timer;
        const timeout = new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('timed out waiting for a change-stream event')), 10000);
        });
        try {
            return await Promise.race([stream.next(), timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    async function oplogPosition() {
        const [last] = await oplog.find({}).sort({ $natural: -1 }).limit(1).toArray();
        return last.ts;
    }

    // Runs `write` while watching the collection, and returns both what oplog
    // consumers see and the raw oplog entries it produced.
    async function watchWrite(write, eventCount = 2) {
        const stream = collection.watch();
        // establish the cursor before writing, so no event is missed
        await stream.tryNext();
        const from = await oplogPosition();
        try {
            await write();
            const events = [];
            while (events.length < eventCount) {
                events.push(await nextEvent(stream));
            }
            const entries = await oplog
                .find({ ns: NS, ts: { $gt: from } })
                .sort({ ts: 1 })
                .toArray();
            return { events, entries };
        } finally {
            await stream.close();
        }
    }

    beforeAll(async () => {
        await mongoserver.start();
        await mongoserver.waitUntilRunning();
        metadata = new MetadataWrapper(
            IMPL_NAME,
            {
                mongodb: {
                    replicaSetHosts: 'localhost:27025',
                    writeConcern: 'majority',
                    replicaSet: 'rs0',
                    readPreference: 'primary',
                    database: DB_NAME,
                },
            },
            null,
            logger,
        );
        await call(metadata, 'setup');
        oplog = metadata.client.client.db('local').collection('oplog.rs');
    });

    afterAll(async () => {
        await call(metadata, 'close');
        await mongoserver.stop();
    });

    beforeEach(async () => {
        metadata.client.defaultBucketKeyFormat = 'v0';
        await call(metadata, 'createBucket', BUCKET_NAME, bucketMD, logger);
        collection = metadata.client.getCollection(BUCKET_NAME);
    });

    afterEach(async () => {
        await call(metadata, 'deleteBucket', BUCKET_NAME, logger);
    });

    keyVariations.forEach(({ label, key }) => {
        it(`should log the whole object metadata then the delete (${label})`, async () => {
            await call(metadata, 'putObjectMD', BUCKET_NAME, key, objectValue(key), { versioning: false }, logger);

            const { events, entries } = await watchWrite(() =>
                call(metadata, 'deleteObjectMD', BUCKET_NAME, key, null, logger),
            );

            const [marked, deleted] = events;
            assert.ok(
                ['update', 'replace'].includes(marked.operationType),
                `unexpected operation type ${marked.operationType}`,
            );
            const value = loggedValue(marked);
            assert.ok(value, 'the marked event carries the whole value');
            assert.strictEqual(typeof value.deleted, 'string');
            assert.strictEqual(value.originOp, 's3:ObjectRemoved:Delete');
            assert.strictEqual(value.key, key);
            assert.strictEqual(value['content-length'], 42);
            assert.strictEqual(value.dataStoreName, 'us-east-1');
            // data locations are dropped: the caller deletes the data itself
            assert.strictEqual(value.location, undefined);

            assert.strictEqual(deleted.operationType, 'delete');
            assert.strictEqual(entries.length, 2, 'one marked write and one delete');
            assert.strictEqual(await collection.countDocuments({ _id: key }), 0);
        });
    });

    it('should stamp the active trace context on the marked write', async () => {
        const contextManager = new AsyncLocalStorageContextManager().enable();
        context.setGlobalContextManager(contextManager);
        propagation.setGlobalPropagator(new W3CTraceContextPropagator());
        const key = 'traced-object-key';
        await call(metadata, 'putObjectMD', BUCKET_NAME, key, objectValue(key), { versioning: false }, logger);

        try {
            const span = trace.wrapSpanContext({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 1 });
            const { events } = await watchWrite(() =>
                context.with(trace.setSpan(context.active(), span), () =>
                    call(metadata, 'deleteObjectMD', BUCKET_NAME, key, null, logger),
                ),
            );
            assert.deepStrictEqual(loggedValue(events[0]).traceContext, { traceparent: TRACEPARENT });
        } finally {
            context.disable();
            propagation.disable();
        }
    });

    it('should not carry a stored trace context into the marked write', async () => {
        const key = 'stale-trace-object-key';
        // written directly: a metadata write through arsenal would have dropped
        // the stale context already
        await collection.insertOne({
            _id: key,
            value: Object.assign(objectValue(key), { traceContext: { traceparent: TRACEPARENT } }),
        });

        const { events } = await watchWrite(() => call(metadata, 'deleteObjectMD', BUCKET_NAME, key, null, logger));
        assert.strictEqual(loggedValue(events[0]).traceContext, undefined);
    });

    it('should let only one of two concurrent deletes succeed', async () => {
        const key = 'concurrently-deleted-object-key';
        await call(metadata, 'putObjectMD', BUCKET_NAME, key, objectValue(key), { versioning: false }, logger);

        // internalDeleteObject is called directly: deleteObjectMD reports a lost
        // race as a success to its caller
        const del = token =>
            call(
                metadata.client,
                'internalDeleteObject',
                collection,
                BUCKET_NAME,
                key,
                {},
                token,
                undefined,
                undefined,
                logger,
            );
        const results = await Promise.allSettled([del('token-a'), del('token-b')]);

        const fulfilled = results.filter(r => r.status === 'fulfilled');
        const rejected = results.filter(r => r.status === 'rejected');
        assert.strictEqual(fulfilled.length, 1, 'exactly one delete succeeds');
        assert.strictEqual(rejected.length, 1);
        assert.ok(rejected[0].reason.is.NoSuchKey, `unexpected error ${rejected[0].reason.message}`);
        assert.strictEqual(await collection.countDocuments({ _id: key }), 0);
    });

    it('should mark the version and its placeholder master with the same token', async () => {
        const key = 'current-version-object-key';
        const res = await call(
            metadata,
            'putObjectMD',
            BUCKET_NAME,
            key,
            objectValue(key),
            { versioning: true },
            logger,
        );
        const { versionId } = JSON.parse(res);

        // the master turned into a placeholder, then the version and the
        // placeholder each marked and deleted
        const { events } = await watchWrite(
            () => call(metadata, 'deleteObjectMD', BUCKET_NAME, key, { versionId }, logger),
            5,
        );

        // consumers pair the two events by comparing their values
        const marks = events.map(loggedValue).filter(value => typeof value?.deleted === 'string');
        assert.strictEqual(marks.length, 2);
        assert.strictEqual(marks[0].deleted, marks[1].deleted);
    });

    it('should leave the master out of the oplog when deleting an older version', async () => {
        const key = 'older-version-object-key';
        const put = () =>
            call(metadata, 'putObjectMD', BUCKET_NAME, key, objectValue(key), { versioning: true }, logger);
        const { versionId } = JSON.parse(await put());
        await put();

        const { entries } = await watchWrite(() =>
            call(metadata, 'deleteObjectMD', BUCKET_NAME, key, { versionId }, logger),
        );

        // the version marked and deleted, the master untouched
        assert.deepStrictEqual(
            entries.map(entry => entry.o2?._id ?? entry.o._id),
            [`${key}\0${versionId}`, `${key}\0${versionId}`],
        );
    });

    it('should log the marked object then the new value on an oplog-updating put', async () => {
        const key = 'replaced-object-key';
        await call(metadata, 'putObjectMD', BUCKET_NAME, key, objectValue(key), { versioning: false }, logger);

        const newValue = new ObjectMD().setKey(key).setDataStoreName('us-east-2').setContentLength(1024).getValue();
        const { events, entries } = await watchWrite(() =>
            call(
                metadata,
                'putObjectMD',
                BUCKET_NAME,
                key,
                newValue,
                {
                    versioning: false,
                    needOplogUpdate: true,
                    originOp: 's3:ReplaceArchivedObject',
                },
                logger,
            ),
        );

        const marked = loggedValue(events[0]);
        assert.strictEqual(typeof marked.deleted, 'string');
        assert.strictEqual(marked.originOp, 's3:ReplaceArchivedObject');
        assert.strictEqual(marked['content-length'], 42);

        const put = loggedValue(events[1]);
        assert.strictEqual(put.deleted, undefined);
        assert.strictEqual(put['content-length'], 1024);
        assert.strictEqual(entries.length, 2);

        const stored = await collection.findOne({ _id: key });
        assert.strictEqual(stored.value['content-length'], 1024);
        assert.strictEqual(stored.value.deleted, undefined);
    });

    it('should not revive an object deleted before an oplog-updating put', async () => {
        const key = 'vanished-object-key';
        const newValue = new ObjectMD().setKey(key).setDataStoreName('us-east-2').setContentLength(1024).getValue();

        const { entries } = await watchWrite(async () => {
            await assert.rejects(
                call(
                    metadata,
                    'putObjectMD',
                    BUCKET_NAME,
                    key,
                    newValue,
                    { versioning: false, needOplogUpdate: true, originOp: 's3:ReplaceArchivedObject' },
                    logger,
                ),
            );
        }, 0);

        assert.strictEqual(entries.length, 0);
        assert.strictEqual(await collection.countDocuments({ _id: key }), 0);
    });
});
