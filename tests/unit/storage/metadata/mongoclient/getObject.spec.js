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
        // a cached vFormat is what sends getObject down the find path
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

    it('should throw noSuchKey without a second query when the bucket is not in the metastore', done => {
        client.bucketVFormatCache.remove('example-bucket');
        client.db = { aggregate: () => ({ toArray: () => Promise.resolve([{ bucket: [], obj: [] }]) }) };
        sinon.stub(client, 'getCollection').callsFake(() => ({}));
        const getLatestVersion = sinon.spy(client, 'getLatestVersion');
        client.getObject('example-bucket', 'example-object', {}, logger, err => {
            assert.deepStrictEqual(err, errors.NoSuchKey);
            assert.strictEqual(getLatestVersion.callCount, 0);
            return done();
        });
    });

    // the warm path reads the master and the versions of the key in one find
    let limit;
    const stubFind = (docs, error) => {
        limit = sinon.stub().returns({
            toArray: () => (error ? Promise.reject(error) : Promise.resolve(docs)),
        });
        const find = sinon.stub().callsFake(() => ({ sort: () => ({ limit }) }));
        sinon.stub(client, 'getCollection').callsFake(() => ({ find }));
        sinon.spy(client, 'getLatestVersion');
        return find;
    };

    const master = { _id: 'example-master-key', value: { isPHD: false, last: true } };
    const version = { _id: 'example-version-key1', value: { last: false } };

    it('should fail when the find fails', done => {
        stubFind(null, errors.InternalError);
        client.getObject('example-bucket', 'example-object', {}, logger, err => {
            assert.deepStrictEqual(err, errors.InternalError);
            return done();
        });
    });

    it('should throw noSuchKey when no documents found', done => {
        const find = stubFind([]);
        client.getObject('example-bucket', 'example-object', {}, logger, err => {
            assert.deepStrictEqual(err, errors.NoSuchKey);
            assert.strictEqual(find.callCount, 1);
            assert.strictEqual(client.getLatestVersion.callCount, 0);
            return done();
        });
    });

    // a PHD master is left out by the query itself, so the first document
    // read is the answer
    it('should read a single document that is not a PHD', done => {
        const find = stubFind([version]);
        client.getObject('example-bucket', 'example-object', {}, logger, err => {
            assert.ifError(err);
            assert.deepStrictEqual(find.firstCall.args[0]['value.isPHD'], { $ne: true });
            assert(limit.calledOnceWith(1));
            return done();
        });
    });

    it('should return the latest version when there is no master', done => {
        const find = stubFind([version]);
        client.getObject('example-bucket', 'example-object', {}, logger, (err, res) => {
            assert.ifError(err);
            assert.deepStrictEqual(res, version.value);
            assert.strictEqual(find.callCount, 1);
            assert.strictEqual(client.getLatestVersion.callCount, 0);
            return done();
        });
    });

    it('should return master', done => {
        const find = stubFind([master]);
        client.getObject('example-bucket', 'example-object', {}, logger, (err, res) => {
            assert.ifError(err);
            assert.deepStrictEqual(res, master.value);
            assert.strictEqual(find.callCount, 1);
            return done();
        });
    });

    it('should return the requested version with a single findOne', done => {
        const findOne = sinon.stub().resolves(version);
        sinon.stub(client, 'getCollection').callsFake(() => ({ findOne }));
        client.getObject('example-bucket', 'example-object', { versionId: '1' }, logger, (err, res) => {
            assert.ifError(err);
            assert.deepStrictEqual(res, version.value);
            assert.strictEqual(findOne.callCount, 1);
            return done();
        });
    });

    it('should throw noSuchKey when the requested version does not exist', done => {
        sinon.stub(client, 'getCollection').callsFake(() => ({ findOne: () => Promise.resolve(null) }));
        client.getObject('example-bucket', 'example-object', { versionId: '1' }, logger, err => {
            assert.deepStrictEqual(err, errors.NoSuchKey);
            return done();
        });
    });
});

describe('MongoClientInterface:getLatestVersion', () => {
    const client = new MongoClientInterface({});

    // the handlers are taken from the read itself, so that a throw from cb
    // can be watched without an unhandled rejection
    it('should not call back again when the callback throws', () => {
        let handlers;
        const read = {
            then: (...args) => {
                handlers = args;
            },
        };
        const c = { find: () => ({ sort: () => ({ limit: () => ({ toArray: () => read }) }) }) };
        const cb = sinon.stub().throws(new Error('caller failure'));
        client.getLatestVersion(c, 'k', 'v0', logger, cb);
        assert.throws(() => handlers[0]([{ value: { key: 'k' } }]), /caller failure/);
        assert.strictEqual(cb.callCount, 1);
        assert.ifError(cb.firstCall.args[0]);
    });
});
