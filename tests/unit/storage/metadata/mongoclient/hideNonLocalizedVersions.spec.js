const assert = require('assert');
const werelogs = require('werelogs');
const sinon = require('sinon');
const logger = new werelogs.Logger('MongoClientInterface', 'debug', 'debug');
const MongoClientInterface = require('../../../../../lib/storage/metadata/mongoclient/MongoClientInterface');
const MongoReadStream = require('../../../../../lib/storage/metadata/mongoclient/readStream');
const utils = require('../../../../../lib/storage/metadata/mongoclient/utils');

const locations = {
    'us-east-1': { isCRR: false },
    'dr-source': { isCRR: true },
};

const nonLocalizedFilter = { 'value.dataStoreName': { $nin: ['dr-source'] } };
const notDeletedFilter = { 'value.deleted': { $in: [null, false] } };

describe('MongoClientInterface::hideNonLocalizedVersions', () => {
    let client;

    beforeEach(done => {
        client = new MongoClientInterface({ locations });
        sinon.stub(utils, 'formatMasterKey').callsFake(() => 'example-master-key');
        sinon.stub(utils, 'formatVersionKey').callsFake(() => 'example-version-key');
        sinon.stub(client, 'getBucketVFormat').callsFake((bucketName, log, cb) => cb(null, 'v0'));
        return done();
    });

    afterEach(done => {
        sinon.restore();
        return done();
    });

    describe('getObject', () => {
        const latest = { key: 'example-object', dataStoreName: 'us-east-1', latest: true };

        // a cached vFormat is what sends getObject down the findOne path; resolves
        // with what getObject() returns when findOne() finds `value` on the master
        function getObject(params, value) {
            client.bucketVFormatCache.add('example-bucket', 'v0');
            const findOne = sinon.spy(filter => {
                assert.deepStrictEqual(filter, { _id: 'example-master-key' });
                return Promise.resolve({ _id: 'example-master-key', value });
            });
            sinon.stub(client, 'getCollection').callsFake(() => ({ findOne }));
            sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](null, latest));
            return new Promise((resolve, reject) =>
                client.getObject('example-bucket', 'example-object', params, logger, (err, res) => {
                    if (err) {
                        return reject(err);
                    }
                    return resolve(res);
                }),
            );
        }

        // without a cached vFormat, the object is looked up along with it
        function getObjectOnCacheMiss(params, checkFilter) {
            client.bucketVFormatCache.remove('example-bucket');
            const aggregate = sinon.spy(pipeline => {
                const { $lookup } = pipeline.find(stage => stage.$lookup?.from === 'example-bucket');
                checkFilter($lookup.pipeline[0].$match);
                const doc = { bucket: [{}], vFormat: 'v0', obj: [{ value: { key: 'example-object' } }] };
                return { toArray: () => Promise.resolve([doc]) };
            });
            client.db = { aggregate };
            sinon.stub(client, 'getCollection').callsFake(() => ({}));
            return new Promise((resolve, reject) =>
                client.getObject('example-bucket', 'example-object', params, logger, err => {
                    try {
                        assert.ifError(err);
                        assert.strictEqual(aggregate.callCount, 1);
                        return resolve();
                    } catch (error) {
                        return reject(error);
                    }
                }),
            );
        }

        const crrValue = () => ({ key: 'example-object', dataStoreName: 'dr-source' });

        it('should skip a master in a non-localized location when the flag is set', async () => {
            assert.deepStrictEqual(await getObject({ hideNonLocalizedVersions: true }, crrValue()), latest);
        });

        it('should keep a master in a localized location when the flag is set', async () => {
            const value = { key: 'example-object', dataStoreName: 'us-east-1' };
            assert.deepStrictEqual(await getObject({ hideNonLocalizedVersions: true }, value), value);
        });

        it('should keep a master without dataStoreName when the flag is set', async () => {
            const value = { key: 'example-object' };
            assert.deepStrictEqual(await getObject({ hideNonLocalizedVersions: true }, value), value);
        });

        it('should exclude the non-localized locations on a vFormat cache miss', async () => {
            await getObjectOnCacheMiss({ hideNonLocalizedVersions: true }, filter => {
                assert.deepStrictEqual(filter['value.dataStoreName'], { $nin: ['dr-source'] });
            });
        });

        it('should not filter when the flag is not set', async () => {
            assert.deepStrictEqual(await getObject({}, crrValue()), crrValue());
        });

        it('should not filter on a vFormat cache miss when the flag is not set', async () => {
            await getObjectOnCacheMiss({}, filter => {
                assert.strictEqual(filter['value.dataStoreName'], undefined);
            });
        });

        it('should not filter when no location is flagged as non-localized', async () => {
            client = new MongoClientInterface({ locations: { 'us-east-1': { isCRR: false } } });
            assert.deepStrictEqual(await getObject({ hideNonLocalizedVersions: true }, crrValue()), crrValue());
        });

        it('should not filter when no location configuration is provided', async () => {
            client = new MongoClientInterface({});
            assert.deepStrictEqual(await getObject({ hideNonLocalizedVersions: true }, crrValue()), crrValue());
        });

        [true, 'token'].forEach(deleted => {
            it(`should treat a master with deleted=${deleted} as missing`, async () => {
                const value = { key: 'example-object', dataStoreName: 'us-east-1', deleted };
                assert.deepStrictEqual(await getObject({}, value), latest);
            });
        });

        // the same as NOT_DELETED_FILTER, where null also matches a missing field
        [false, null].forEach(deleted => {
            it(`should return a master with deleted=${deleted}`, async () => {
                const value = { key: 'example-object', dataStoreName: 'us-east-1', deleted };
                assert.deepStrictEqual(await getObject({}, value), value);
            });
        });
    });

    describe('getObjects', () => {
        function getObjects(params) {
            const objects = [{ key: 'example-object', params }];
            return new Promise(resolve => client.getObjects('example-bucket', objects, logger, resolve));
        }

        it('should exclude the non-localized locations when the flag is set', async () => {
            let filter;
            const collection = {
                find: query => {
                    filter = query;
                    return { toArray: () => Promise.resolve([]) };
                },
            };
            sinon.stub(client, 'getCollection').callsFake(() => collection);
            sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](null, {}));
            await getObjects({ hideNonLocalizedVersions: true });
            assert.deepStrictEqual(filter['value.dataStoreName'], { $nin: ['dr-source'] });
        });

        it('should not filter when the flag is not set', async () => {
            let filter;
            const collection = {
                find: query => {
                    filter = query;
                    return { toArray: () => Promise.resolve([]) };
                },
            };
            sinon.stub(client, 'getCollection').callsFake(() => collection);
            sinon.stub(client, 'getLatestVersion').callsFake((...args) => args[4](null, {}));
            await getObjects({});
            assert.strictEqual(filter['value.dataStoreName'], undefined);
        });
    });

    describe('getBucketAndObject', () => {
        function lookupMatch(mongoClient, params) {
            let pipeline;
            sinon.stub(mongoClient, 'getCollection').callsFake(() => ({
                aggregate: stages => {
                    pipeline = stages;
                    return { toArray: () => Promise.resolve([]) };
                },
            }));
            return new Promise(resolve =>
                mongoClient.getBucketAndObject('example-bucket', 'example-object', params, logger, () =>
                    resolve(pipeline.find(stage => stage.$lookup).$lookup.pipeline[0].$match),
                ),
            );
        }

        it('should exclude the non-localized locations when the flag is set', async () => {
            const match = await lookupMatch(client, { hideNonLocalizedVersions: true });
            assert.deepStrictEqual(match['value.dataStoreName'], { $nin: ['dr-source'] });
        });

        it('should not filter when the flag is not set', async () => {
            const match = await lookupMatch(client, {});
            assert.strictEqual(match['value.dataStoreName'], undefined);
        });

        it('should not filter when no location is flagged as non-localized', async () => {
            const match = await lookupMatch(new MongoClientInterface({ locations: { 'us-east-1': {} } }), {
                hideNonLocalizedVersions: true,
            });
            assert.strictEqual(match['value.dataStoreName'], undefined);
        });
    });

    describe('getLatestVersion', () => {
        function latestVersionQuery(mongoClient) {
            let query;
            const collection = {
                find: q => {
                    query = q;
                    return { sort: () => ({ limit: () => ({ toArray: () => Promise.resolve([]) }) }) };
                },
            };
            return new Promise(resolve =>
                mongoClient.getLatestVersion(collection, 'example-object', 'v0', logger, () => resolve(query)),
            );
        }

        it('should exclude the non-localized locations, whatever the caller asked for', async () => {
            const query = await latestVersionQuery(client);
            assert.deepStrictEqual(query['value.dataStoreName'], { $nin: ['dr-source'] });
        });

        it('should not filter when no location is flagged as non-localized', async () => {
            const query = await latestVersionQuery(new MongoClientInterface({ locations: { 'us-east-1': {} } }));
            assert.strictEqual(query['value.dataStoreName'], undefined);
        });
    });

    describe('listObject', () => {
        function captureListing(cb) {
            sinon.stub(client, 'internalListObject').callsFake((bucketName, internalParams) => cb(internalParams));
        }

        it('should hide the non-localized versions from a version listing', done => {
            captureListing(internalParams => {
                assert.strictEqual(internalParams.hideNonLocalizedVersions, true);
                return done();
            });
            client.listObject(
                'example-bucket',
                { listingType: 'DelimiterVersions', hideNonLocalizedVersions: true },
                logger,
                () => {},
            );
        });

        it('should not filter a master listing, the master always being localized', done => {
            captureListing(internalParams => {
                assert.strictEqual(internalParams.hideNonLocalizedVersions, false);
                return done();
            });
            client.listObject(
                'example-bucket',
                { listingType: 'DelimiterMaster', hideNonLocalizedVersions: true },
                logger,
                () => {},
            );
        });
    });
});

describe('MongoReadStream::hideNonLocalizedVersions', () => {
    function buildQuery(searchOptions, filter) {
        let query;
        const collection = {
            find: q => {
                query = q;
                return { sort: () => ({ next: () => Promise.resolve(null) }) };
            },
        };
        new MongoReadStream(collection, { gte: 'a', lt: 'b' }, searchOptions, filter);
        return query;
    }

    it('should not change the query when no filter is given', () => {
        const query = buildQuery(null, null);
        assert.strictEqual(query.$and, undefined);
    });

    it('should add the filter as an $and element', () => {
        const query = buildQuery(null, nonLocalizedFilter);
        assert.deepStrictEqual(query.$and, [nonLocalizedFilter]);
    });

    it('should keep the filter when the search query targets the same field', () => {
        const searchOptions = { 'value.dataStoreName': { $eq: 'dr-source' } };
        const query = buildQuery(searchOptions, nonLocalizedFilter);
        assert.deepStrictEqual(query.$and, [notDeletedFilter, searchOptions, nonLocalizedFilter]);
    });

    it('should keep the $and elements of the search query', () => {
        const searchOptions = { $and: [{ 'value.key': { $eq: 'example-object' } }] };
        const query = buildQuery(searchOptions, nonLocalizedFilter);
        assert.deepStrictEqual(query.$and, [notDeletedFilter, searchOptions, nonLocalizedFilter]);
    });

    it('should keep the deletion filter when the search query is a top-level $or', () => {
        const searchOptions = {
            $or: [{ 'value.key': { $eq: 'example-object' } }, { 'value.key': { $eq: 'other-object' } }],
        };
        const query = buildQuery(searchOptions, null);
        assert.deepStrictEqual(query.$and, [notDeletedFilter, searchOptions]);
    });
});
