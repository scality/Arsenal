const assert = require('assert');
const werelogs = require('werelogs');
const logger = new werelogs.Logger('MongoClientInterface', 'debug', 'debug');
const errors = require('../../../../../lib/errors').default;
const sinon = require('sinon');
const MongoClientInterface = require('../../../../../lib/storage/metadata/mongoclient/MongoClientInterface');
const utils = require('../../../../../lib/storage/metadata/mongoclient/utils');

describe('MongoClientInterface:getObjectNoVer', () => {
    let client;

    beforeAll(done => {
        client = new MongoClientInterface({});
        return done();
    });

    beforeEach(done => {
        sinon.stub(utils, 'formatMasterKey').callsFake(() => 'example-master-key');
        sinon.stub(utils, 'formatVersionKey').callsFake(() => 'example-version-key');
        // a cached vFormat is what sends getObject down the findOne path
        client.bucketVFormatCache.add('example-bucket', 'v0');
        return done();
    });

    afterEach(done => {
        sinon.restore();
        client.bucketVFormatCache.remove('example-bucket');
        client.db = null;
        return done();
    });

    it('should fail when the metastore aggregation fails', done => {
        client.bucketVFormatCache.remove('example-bucket');
        client.db = { aggregate: () => ({ toArray: () => Promise.reject(errors.InternalError) }) };
        sinon.stub(client, 'getCollection').callsFake(() => ({}));
        client.getObject('example-bucket', 'example-object', {}, logger, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it('should look up the latest v0 version when the bucket is not in the metastore', done => {
        client.bucketVFormatCache.remove('example-bucket');
        client.db = { aggregate: () => ({ toArray: () => Promise.resolve([{ bucket: [], obj: [] }]) }) };
        sinon.stub(client, 'getCollection').callsFake(() => ({}));
        const getLatestVersion = sinon
            .stub(client, 'getLatestVersion')
            .callsFake((...args) => args[4](errors.NoSuchKey));
        client.getObject('example-bucket', 'example-object', {}, logger, err => {
            assert.deepStrictEqual(err, errors.NoSuchKey);
            assert.strictEqual(getLatestVersion.firstCall.args[2], 'v0');
            return done();
        });
    });

    it('should fail when findOne fails', done => {
        const collection = {
            findOne: () => Promise.reject(errors.InternalError),
        };
        sinon.stub(client, 'getCollection').callsFake(() => collection);
        client.getObject('example-bucket', 'example-object', {}, logger, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it('should throw noSuchKey when no documents found', done => {
        const collection = {
            findOne: () => Promise.resolve(null),
        };
        sinon.stub(client, 'getCollection').callsFake(() => collection);
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](errors.NoSuchKey));
        client.getObject('example-bucket', 'example-object', {}, logger, err => {
            assert.deepStrictEqual(err, errors.NoSuchKey);
            return done();
        });
    });

    it('should fail when getLatestVersion fails', done => {
        const doc = {
            value: {
                isPHD: true,
            },
        };
        const collection = {
            findOne: () => Promise.resolve(doc),
        };
        sinon.stub(client, 'getCollection').callsFake(() => collection);
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](errors.InternalError));
        client.getObject('example-bucket', 'example-object', {}, logger, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it('should return latest version when master is PHD', done => {
        const doc = {
            value: {
                isPHD: true,
                last: false,
            },
        };
        const collection = {
            findOne: () => Promise.resolve(doc),
        };
        sinon.stub(client, 'getCollection').callsFake(() => collection);
        doc.value.last = true;
        sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](null, doc.value));
        client.getObject('example-bucket', 'example-object', {}, logger, (err, res) => {
            assert.deepStrictEqual(err, null);
            assert.deepStrictEqual(res, doc.value);
            return done();
        });
    });

    it('should return master', done => {
        const doc = {
            value: {
                isPHD: false,
                last: true,
            },
        };
        const collection = {
            findOne: () => Promise.resolve(doc),
        };
        sinon.stub(client, 'getCollection').callsFake(() => collection);
        client.getObject('example-bucket', 'example-object', {}, logger, (err, res) => {
            assert.deepStrictEqual(err, null);
            assert.deepStrictEqual(res, doc.value);
            return done();
        });
    });
});

describe('MongoClientInterface: latest version lookups', () => {
    const client = new MongoClientInterface({});
    // The throw from the callback rejects the promise derived from the query, which
    // would fail the run as an unhandled rejection: each derived promise is marked as
    // handled, so that the lookup's own handlers alone decide whether cb runs again.
    class HandledPromise extends Promise {
        then(onFulfilled, onRejected) {
            const derived = super.then(onFulfilled, onRejected);
            Promise.prototype.then.call(derived, undefined, () => {});
            return derived;
        }
    }
    const collection = keys => ({
        find: () => ({ sort: () => ({ limit: () => ({ toArray: () => HandledPromise.resolve(keys) }) }) }),
    });

    // the callback throws on its first call only, as a caller's would on a bug,
    // then gets a few ticks to be called a second time
    async function callOnceWhenCallbackThrows(lookup) {
        const cb = sinon.stub();
        cb.onFirstCall().throws(new Error('thrown by the caller'));
        lookup(cb);
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.strictEqual(cb.callCount, 1);
        assert.strictEqual(cb.firstCall.args[0], null);
    }

    it('getLatestVersion should not call back twice when the callback throws', () =>
        callOnceWhenCallbackThrows(cb =>
            client.getLatestVersion(collection([{ _id: 'k', value: { key: 'k' } }]), 'k', 'v0', logger, cb),
        ));

    it('getLatestVersion should fail once when the version cannot be read', done => {
        sinon.stub(utils, 'unserialize').throws(new Error('bad document'));
        client.getLatestVersion(collection([{ _id: 'k', value: { key: 'k' } }]), 'k', 'v0', logger, (err, value) => {
            sinon.restore();
            assert.deepStrictEqual(err, errors.InternalError);
            assert.strictEqual(value, undefined);
            done();
        });
    });
});
