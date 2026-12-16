const assert = require('assert');
const sinon = require('sinon');
const werelogs = require('werelogs');

const BucketInfo = require('../../../../../lib/models/BucketInfo').default;
const {
    getBucketApplication,
    countBucketsByApplication,
    MAX_APPLICATION_NAME_LENGTH,
} = require('../../../../../lib/storage/metadata/mongoclient/bucketApplications');
const MongoClientInterface = require('../../../../../lib/storage/metadata/mongoclient/MongoClientInterface');
const DummyConfigObject = require('./utils/DummyConfigObject');

const logger = new werelogs.Logger('bucketApplications');

function bucketTaggedWith(tags) {
    const bucket = new BucketInfo('bucket', 'owner', 'ownerDisplayName', new Date().toJSON());
    bucket.setTags(tags);
    return bucket;
}

function bucketOf(application) {
    return bucketTaggedWith([{ Key: 'X-Scality-Application', Value: application }]);
}

describe('getBucketApplication', () => {
    it('returns undefined for a bucket without tags', () => {
        assert.strictEqual(getBucketApplication(undefined), undefined);
        assert.strictEqual(getBucketApplication([]), undefined);
    });

    it('ignores tags that do not name an application', () => {
        assert.strictEqual(getBucketApplication([{ Key: 'team', Value: 'finance' }]), undefined);
    });

    it('reads X-Scality-Application', () => {
        assert.strictEqual(getBucketApplication([{ Key: 'X-Scality-Application', Value: 'Commvault' }]), 'Commvault');
    });

    it('reads the legacy Veeam tag', () => {
        assert.strictEqual(
            getBucketApplication([{ Key: 'X-Scality-Veeam-Application', Value: 'Veeam Backup & Replication' }]),
            'Veeam Backup & Replication',
        );
    });

    it('prefers X-Scality-Application over the legacy Veeam tag', () => {
        const tags = [
            { Key: 'X-Scality-Veeam-Application', Value: 'Veeam Backup for Microsoft 365' },
            { Key: 'X-Scality-Application', Value: 'Veeam Backup for Microsoft 365 (v8+)' },
        ];
        assert.strictEqual(getBucketApplication(tags), 'Veeam Backup for Microsoft 365 (v8+)');
    });

    it('falls back to the legacy Veeam tag when X-Scality-Application is blank', () => {
        const tags = [
            { Key: 'X-Scality-Application', Value: '  ' },
            { Key: 'X-Scality-Veeam-Application', Value: 'Veeam Backup & Replication' },
        ];
        assert.strictEqual(getBucketApplication(tags), 'Veeam Backup & Replication');
    });

    it('trims the name and cuts it to the maximum length without splitting a character', () => {
        const long = `  ${'é'.repeat(MAX_APPLICATION_NAME_LENGTH - 1)}😀😀 `;
        const application = getBucketApplication([{ Key: 'X-Scality-Application', Value: long }]);
        assert.strictEqual(application, `${'é'.repeat(MAX_APPLICATION_NAME_LENGTH - 1)}😀`);
    });
});

describe('countBucketsByApplication', () => {
    it('returns an empty count when no bucket is tagged', () => {
        assert.deepStrictEqual(countBucketsByApplication([bucketTaggedWith([])]), {});
    });

    it('counts the buckets of each application', () => {
        const buckets = [bucketOf('Commvault'), bucketOf('Kasten'), bucketOf('Commvault'), bucketTaggedWith([])];
        assert.deepStrictEqual(countBucketsByApplication(buckets), { Commvault: 2, Kasten: 1 });
    });

    it('counts applications named after Object properties like any other', () => {
        const buckets = [bucketOf('constructor'), bucketOf('toString'), bucketOf('toString'), bucketOf('__proto__')];
        const counts = countBucketsByApplication(buckets);
        assert.deepStrictEqual(Object.entries(counts), [
            ['constructor', 1],
            ['toString', 2],
            ['__proto__', 1],
        ]);
    });
});

describe('MongoClientInterface::countItems', () => {
    it('reports the number of buckets of each application', done => {
        const mongoClient = new MongoClientInterface({ config: new DummyConfigObject() });
        const bucketInfos = [bucketOf('Commvault'), bucketOf('Commvault'), bucketOf('Kasten')];
        sinon.stub(mongoClient, 'getBucketInfos').yields(null, { bucketCount: bucketInfos.length, bucketInfos });
        sinon.stub(mongoClient, 'readCountItems').yields(null, { objects: 0, versions: 0, stalled: 0 });

        mongoClient.countItems(logger, (err, results) => {
            assert.ifError(err);
            assert.deepStrictEqual(results.bucketsByApplication, { Commvault: 2, Kasten: 1 });
            assert.strictEqual(results.buckets, 3);
            done();
        });
    });
});
