const assert = require('assert');
const {
    actionMapBP,
    actionMapBucketLevel,
    actionMapObjectLevel,
    actionMapRQ,
} = require('../../../../lib/policyEvaluator/utils/actionMaps');

describe('bucket level and object level action maps', () => {
    it('should not share any method', () => {
        const shared = Object.keys(actionMapBucketLevel).filter(method => method in actionMapObjectLevel);
        assert.deepStrictEqual(shared, []);
    });

    it('should not share any action', () => {
        const objectActions = new Set(Object.values(actionMapObjectLevel));
        const shared = Object.values(actionMapBucketLevel).filter(action => objectActions.has(action));
        assert.deepStrictEqual(shared, []);
    });

    it('should together with serviceGet make up the request and bucket policy maps', () => {
        const expected = {
            serviceGet: 's3:ListAllMyBuckets',
            ...actionMapBucketLevel,
            ...actionMapObjectLevel,
        };
        assert.deepStrictEqual(actionMapRQ, expected);
        assert.deepStrictEqual(actionMapBP, expected);
    });

    [
        'bucketGetObjectLock',
        'bucketPutObjectLock',
        'listMultipartUploads',
        'listObjectVersions',
        'listObjectsV2OptionalAttributes',
    ].forEach(method => {
        it(`should put ${method} at the bucket level`, () => {
            assert(method in actionMapBucketLevel);
        });
    });

    ['bypassGovernanceRetention', 'listParts', 'multipartDelete', 'objectGetAttributesCustom'].forEach(method => {
        it(`should put ${method} at the object level`, () => {
            assert(method in actionMapObjectLevel);
        });
    });
});
