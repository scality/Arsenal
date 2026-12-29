'use strict'; // eslint-disable-line strict

const assert = require('assert');

const DelimiterOrphanDeleteMarker =
    require('../../../../lib/algos/list/delimiterOrphanDeleteMarker').DelimiterOrphanDeleteMarker;
const { FILTER_ACCEPT, FILTER_END, inc } = require('../../../../lib/algos/list/tools');
const { orderMismatchKeys, listV1 } = require('./listV1');
const VSConst = require('../../../../lib/versioning/constants').VersioningConstants;
const { DbPrefixes } = VSConst;

const VID_SEP = VSConst.VersionId.Separator;
const EmptyResult = {
    Contents: [],
    IsTruncated: false,
};

const fakeLogger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    fatal: () => {},
};

function getListingKey(key, vFormat) {
    if (vFormat === 'v0') {
        return key;
    }
    if (vFormat === 'v1') {
        const keyPrefix = key.includes(VID_SEP) ? DbPrefixes.Version : DbPrefixes.Master;
        return `${keyPrefix}${key}`;
    }
    return assert.fail(`bad format ${vFormat}`);
}

['v0', 'v1'].forEach(v => {
    describe(`DelimiterOrphanDeleteMarker with ${v} bucket format`, () => {
        it('should return expected metadata parameters', () => {
            const prefix = 'pre';
            const marker = 'premark';
            const maxScannedLifecycleListingEntries = 2;
            const delimiter = new DelimiterOrphanDeleteMarker(
                {
                    prefix,
                    marker,
                    maxScannedLifecycleListingEntries,
                },
                fakeLogger,
                v,
            );

            // the cursor bound is maxScanned + 1: filter() counts every entry
            // the cursor delivers, so no v0 doubling (unlike DelimiterCurrent)
            const expectedLimit = maxScannedLifecycleListingEntries + 1;
            let expectedParams;
            if (v === 'v0') {
                expectedParams = {
                    gt: `premark${inc(VID_SEP)}`,
                    lt: 'prf',
                    limit: expectedLimit,
                };
            } else {
                expectedParams = [
                    {
                        gt: `${DbPrefixes.Master}premark${inc(VID_SEP)}`,
                        lt: `${DbPrefixes.Master}prf`,
                        limit: expectedLimit,
                    },
                    {
                        gt: `${DbPrefixes.Version}premark${inc(VID_SEP)}`,
                        lt: `${DbPrefixes.Version}prf`,
                        limit: expectedLimit,
                    },
                ];
            }
            assert.deepStrictEqual(delimiter.genMDParams(), expectedParams);
            assert.strictEqual(delimiter.maxScannedLifecycleListingEntries, 2);
        });

        it('should not bound the cursor when maxScannedLifecycleListingEntries is unset', () => {
            const delimiter = new DelimiterOrphanDeleteMarker({ prefix: 'pre' }, fakeLogger, v);

            const params = delimiter.genMDParams();
            const paramSets = Array.isArray(params) ? params : [params];
            paramSets.forEach(p => assert.strictEqual(p.limit, undefined));
        });

        it('should stop on its own before the cursor limit is exhausted', () => {
            // The invariant the cursor bound rests on. It matters more here
            // than anywhere else: result() flushes the held candidate as an
            // orphan whenever the scan budget was NOT reached, so a cursor
            // that runs dry early publishes a delete marker as orphaned while
            // unseen versions of that key are still behind the cursor.
            const maxScannedLifecycleListingEntries = 5;
            const delimiter = new DelimiterOrphanDeleteMarker({ maxScannedLifecycleListingEntries }, fakeLogger, v);

            const params = delimiter.genMDParams();
            const limit = (Array.isArray(params) ? params[0] : params).limit;

            let ended = false;
            for (let i = 0; i < limit; ++i) {
                const key = `key${String(i).padStart(3, '0')}`;
                const value = `{"versionId":"vid${i}","last-modified":"2020-01-01T00:00:00.000Z"}`;
                if (delimiter.filter({ key: getListingKey(key, v), value }) === FILTER_END) {
                    ended = true;
                    break;
                }
            }

            assert.strictEqual(ended, true, 'listing did not end within the cursor limit');
            assert.strictEqual(delimiter.result().IsTruncated, true);
        });
        it('should accept entry starting with prefix', () => {
            const delimiter = new DelimiterOrphanDeleteMarker({ prefix: 'prefix' }, fakeLogger, v);

            const listingKey = getListingKey('prefix1', v);
            assert.strictEqual(delimiter.filter({ key: listingKey, value: '' }), FILTER_ACCEPT);

            assert.deepStrictEqual(delimiter.result(), EmptyResult);
        });

        it('should accept a version and return an empty content', () => {
            const delimiter = new DelimiterOrphanDeleteMarker({}, fakeLogger, v);

            const masterKey = 'key';

            const versionId1 = 'version1';
            const versionKey1 = `${masterKey}${VID_SEP}${versionId1}`;
            const date1 = '1970-01-01T00:00:00.001Z';
            const value1 = `{"versionId":"${versionId1}","last-modified":"${date1}"}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            assert.deepStrictEqual(delimiter.result(), EmptyResult);
        });

        it('should accept an orphan delete marker and return it from the content', () => {
            const delimiter = new DelimiterOrphanDeleteMarker({}, fakeLogger, v);

            const masterKey = 'key';

            const versionId1 = 'version1';
            const versionKey1 = `${masterKey}${VID_SEP}${versionId1}`;
            const date1 = '1970-01-01T00:00:00.001Z';
            const value1 = `{"versionId":"${versionId1}","last-modified":"${date1}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            const expectedResult = {
                Contents: [
                    {
                        key: masterKey,
                        value: value1,
                    },
                ],
                IsTruncated: false,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        it('should accept two orphan delete markers and return them from the content', () => {
            const delimiter = new DelimiterOrphanDeleteMarker({}, fakeLogger, v);

            // filter the first orphan delete marker
            const masterKey1 = 'key1';
            const versionId1 = 'version1';
            const versionKey1 = `${masterKey1}${VID_SEP}${versionId1}`;
            const date1 = '1970-01-01T00:00:00.002Z';
            const value1 = `{"versionId":"${versionId1}","last-modified":"${date1}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            // filter the second orphan delete marker
            const masterKey2 = 'key2';
            const versionId2 = 'version2';
            const versionKey2 = `${masterKey2}${VID_SEP}${versionId2}`;
            const date2 = '1970-01-01T00:00:00.001Z';
            const value2 = `{"versionId":"${versionId2}","last-modified":"${date2}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey2, v),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );

            const expectedResult = {
                Contents: [
                    {
                        key: masterKey1,
                        value: value1,
                    },
                    {
                        key: masterKey2,
                        value: value2,
                    },
                ],
                IsTruncated: false,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        it('should accept two orphan delete markers and return truncated content with one', () => {
            const delimiter = new DelimiterOrphanDeleteMarker({ maxKeys: 1 }, fakeLogger, v);

            // filter the first orphan delete marker
            const masterKey1 = 'key1';
            const versionId1 = 'version1';
            const versionKey1 = `${masterKey1}${VID_SEP}${versionId1}`;
            const date1 = '1970-01-01T00:00:00.002Z';
            const value1 = `{"versionId":"${versionId1}","last-modified":"${date1}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            // filter the second orphan delete marker
            const masterKey2 = 'key2';
            const versionId2 = 'version2';
            const versionKey2 = `${masterKey2}${VID_SEP}${versionId2}`;
            const date2 = '1970-01-01T00:00:00.001Z';
            const value2 = `{"versionId":"${versionId2}","last-modified":"${date2}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey2, v),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );

            const expectedResult = {
                Contents: [
                    {
                        key: masterKey1,
                        value: value1,
                    },
                ],
                NextMarker: masterKey1,
                IsTruncated: true,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        it('should accept two orphan delete markers and return the one created before the beforeDate', () => {
            const date1 = '1970-01-01T00:00:00.002Z';
            const delimiter = new DelimiterOrphanDeleteMarker({ beforeDate: date1 }, fakeLogger, v);

            // filter the first orphan delete marker
            const masterKey1 = 'key1';
            const versionId1 = 'version1';
            const versionKey1 = `${masterKey1}${VID_SEP}${versionId1}`;
            const value1 = `{"versionId":"${versionId1}","last-modified":"${date1}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            // filter the second orphan delete marker
            const masterKey2 = 'key2';
            const versionId2 = 'version2';
            const versionKey2 = `${masterKey2}${VID_SEP}${versionId2}`;
            const date2 = '1970-01-01T00:00:00.001Z';
            const value2 = `{"versionId":"${versionId2}","last-modified":"${date2}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey2, v),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );

            const expectedResult = {
                Contents: [
                    {
                        key: masterKey2,
                        value: value2,
                    },
                ],
                IsTruncated: false,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        it('should end filtering if max keys reached', () => {
            const delimiter = new DelimiterOrphanDeleteMarker({ maxKeys: 1 }, fakeLogger, v);

            // filter the first orphan delete marker
            const masterKey1 = 'key1';
            const versionId1 = 'version1';
            const versionKey1 = `${masterKey1}${VID_SEP}${versionId1}`;
            const date1 = '1970-01-01T00:00:00.002Z';
            const value1 = `{"versionId":"${versionId1}","last-modified":"${date1}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            // filter the second orphan delete marker
            const masterKey2 = 'key2';
            const versionId2 = 'version2';
            const versionKey2 = `${masterKey2}${VID_SEP}${versionId2}`;
            const date2 = '1970-01-01T00:00:00.001Z';
            const value2 = `{"versionId":"${versionId2}","last-modified":"${date2}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey2, v),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );

            // filter the third orphan delete marker
            const masterKey3 = 'key3';
            const versionId3 = 'version3';
            const versionKey3 = `${masterKey3}${VID_SEP}${versionId3}`;
            const date3 = '1970-01-01T00:00:00.000Z';
            const value3 = `{"versionId":"${versionId3}","last-modified":"${date3}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey3, v),
                    value: value3,
                }),
                FILTER_END,
            );

            const expectedResult = {
                Contents: [
                    {
                        key: masterKey1,
                        value: value1,
                    },
                ],
                NextMarker: masterKey1,
                IsTruncated: true,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        it('should end filtering if max scanned entries value is reached', () => {
            const maxScannedLifecycleListingEntries = 2;
            const delimiter = new DelimiterOrphanDeleteMarker({ maxScannedLifecycleListingEntries }, fakeLogger, v);

            // filter the first orphan delete marker
            const masterKey1 = 'key1';
            const versionId1 = 'version1';
            const versionKey1 = `${masterKey1}${VID_SEP}${versionId1}`;
            const date1 = '1970-01-01T00:00:00.002Z';
            const value1 = `{"versionId":"${versionId1}","last-modified":"${date1}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            // filter the second orphan delete marker
            const masterKey2 = 'key2';
            const versionId2 = 'version2';
            const versionKey2 = `${masterKey2}${VID_SEP}${versionId2}`;
            const date2 = '1970-01-01T00:00:00.001Z';
            const value2 = `{"versionId":"${versionId2}","last-modified":"${date2}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey2, v),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );

            // filter the third orphan delete marker
            const masterKey3 = 'key3';
            const versionId3 = 'version3';
            const versionKey3 = `${masterKey3}${VID_SEP}${versionId3}`;
            const date3 = '1970-01-01T00:00:00.001Z';
            const value3 = `{"versionId":"${versionId3}","last-modified":"${date3}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey3, v),
                    value: value3,
                }),
                FILTER_END,
            );

            const expectedResult = {
                Contents: [
                    {
                        key: masterKey1,
                        value: value1,
                    },
                ],
                NextMarker: masterKey1,
                IsTruncated: true,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        it('should not consider the last delete marker scanned as an orphan if listing interrupted', () => {
            const maxScannedLifecycleListingEntries = 1;
            const delimiter = new DelimiterOrphanDeleteMarker({ maxScannedLifecycleListingEntries }, fakeLogger, v);

            // filter the delete marker (not orphan)
            const masterKey1 = 'key1';
            const versionId1 = 'version1';
            const versionKey1 = `${masterKey1}${VID_SEP}${versionId1}`;
            const date1 = '1970-01-01T00:00:00.001Z';
            const value1 = `{"versionId":"${versionId1}","last-modified":"${date1}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            const versionId2 = 'version2';
            const versionKey2 = `${masterKey1}${VID_SEP}${versionId2}`;
            const date2 = '1970-01-01T00:00:00.002Z';
            const value2 = `{"versionId":"${versionId2}","last-modified":"${date2}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey2, v),
                    value: value2,
                }),
                FILTER_END,
            );

            const expectedResult = {
                Contents: [],
                NextMarker: null,
                IsTruncated: true,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        it('should end filtering with empty content if max scanned entries value is reached', () => {
            const maxScannedLifecycleListingEntries = 2;
            const delimiter = new DelimiterOrphanDeleteMarker({ maxScannedLifecycleListingEntries }, fakeLogger, v);

            // not a delete marker
            const masterKey1 = 'key1';
            const versionId1 = 'version1';
            const versionKey1 = `${masterKey1}${VID_SEP}${versionId1}`;
            const date1 = '1970-01-01T00:00:00.002Z';
            const value1 = `{"versionId":"${versionId1}","last-modified":"${date1}"}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            // not a delete marker
            const masterKey2 = 'key2';
            const versionId2 = 'version2';
            const versionKey2 = `${masterKey2}${VID_SEP}${versionId2}`;
            const date2 = '1970-01-01T00:00:00.001Z';
            const value2 = `{"versionId":"${versionId2}","last-modified":"${date2}"}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey2, v),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );

            // orphan delete marker
            const masterKey3 = 'key3';
            const versionId3 = 'version3';
            const versionKey3 = `${masterKey3}${VID_SEP}${versionId3}`;
            const date3 = '1970-01-01T00:00:00.000Z';
            const value3 = `{"versionId":"${versionId3}","last-modified":"${date3}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey3, v),
                    value: value3,
                }),
                FILTER_END,
            );

            const expectedResult = {
                Contents: [],
                NextMarker: masterKey1,
                IsTruncated: true,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        it('should return NextMarker when the max scanned entries is reached while processing a non-orphan key', () => {
            // This approach prevents us from starting the next listing from the non-orphan key and, as a result,
            // avoids the need to revisit all its versions unnecessarily.
            const maxScannedLifecycleListingEntries = 2;
            const delimiter = new DelimiterOrphanDeleteMarker({ maxScannedLifecycleListingEntries }, fakeLogger, v);

            // key 1 is not an orphan
            const masterKey1 = 'key1';
            const versionId1 = 'version1';
            const versionKey1 = `${masterKey1}${VID_SEP}${versionId1}`;
            const date1 = '1970-01-01T00:00:00.002Z';
            const value1 = `{"versionId":"${versionId1}","last-modified":"${date1}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            const versionId2 = 'version2';
            const versionKey2 = `${masterKey1}${VID_SEP}${versionId2}`;
            const date2 = '1970-01-01T00:00:00.001Z';
            const value2 = `{"versionId":"${versionId2}","last-modified":"${date2}"}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey2, v),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );

            // orphan delete marker
            const masterKey3 = 'key3';
            const versionId3 = 'version3';
            const versionKey3 = `${masterKey3}${VID_SEP}${versionId3}`;
            const date3 = '1970-01-01T00:00:00.000Z';
            const value3 = `{"versionId":"${versionId3}","last-modified":"${date3}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey3, v),
                    value: value3,
                }),
                FILTER_END,
            );

            const expectedResult = {
                Contents: [],
                NextMarker: masterKey1,
                IsTruncated: true,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        // A null version is stored under a "null key": the version key with an empty
        // version id suffix (`<key>\0`). DelimiterVersions.filter() parks such a key in
        // this.nullKey and only hands it to addVersion() when a later entry shows where
        // it belongs, or at the end of the listing. The tests below cover that end-of-listing
        // path for orphan delete markers (ARSN-666 / S3C-11512).
        it('should return a single null-version orphan delete marker', () => {
            const delimiter = new DelimiterOrphanDeleteMarker({}, fakeLogger, v);

            const masterKey = 'key';
            const nullKey = `${masterKey}${VID_SEP}`;
            const date = '1970-01-01T00:00:00.001Z';
            const value = `{"versionId":"version1","isNull":true,"last-modified":"${date}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(nullKey, v),
                    value,
                }),
                FILTER_ACCEPT,
            );

            const expectedResult = {
                Contents: [
                    {
                        key: masterKey,
                        value,
                    },
                ],
                IsTruncated: false,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        it('should return all null-version orphan delete markers, including the last one', () => {
            const delimiter = new DelimiterOrphanDeleteMarker({}, fakeLogger, v);

            const date = '1970-01-01T00:00:00.001Z';
            const entries = ['key1', 'key2', 'key3'].map((masterKey, i) => ({
                masterKey,
                value: `{"versionId":"version${i}","isNull":true,"last-modified":"${date}","isDeleteMarker":true}`,
            }));

            entries.forEach(({ masterKey, value }) => {
                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey(`${masterKey}${VID_SEP}`, v),
                        value,
                    }),
                    FILTER_ACCEPT,
                );
            });

            const expectedResult = {
                Contents: entries.map(({ masterKey, value }) => ({ key: masterKey, value })),
                IsTruncated: false,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        it('should return truncated content when the last null-version orphan delete marker does not fit', () => {
            const delimiter = new DelimiterOrphanDeleteMarker({ maxKeys: 1 }, fakeLogger, v);

            const date = '1970-01-01T00:00:00.001Z';

            const masterKey1 = 'key1';
            const value1 = `{"versionId":"version1","isNull":true,"last-modified":"${date}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(`${masterKey1}${VID_SEP}`, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            const masterKey2 = 'key2';
            const value2 = `{"versionId":"version2","isNull":true,"last-modified":"${date}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(`${masterKey2}${VID_SEP}`, v),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );

            // key2 must be left for the next listing, which starts after NextMarker
            const expectedResult = {
                Contents: [
                    {
                        key: masterKey1,
                        value: value1,
                    },
                ],
                NextMarker: masterKey1,
                IsTruncated: true,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });

        it('should not return the last delete marker as an orphan when its key has an older null version', () => {
            const delimiter = new DelimiterOrphanDeleteMarker({}, fakeLogger, v);

            const masterKey = 'key';

            // the null key sorts first even though it is the older version
            const nullKey = `${masterKey}${VID_SEP}`;
            const date1 = '1970-01-01T00:00:00.001Z';
            const value1 = `{"versionId":"version2","isNull":true,"last-modified":"${date1}"}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(nullKey, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            // current version: delete marker, newer than the null version
            const versionId2 = 'version1';
            const versionKey2 = `${masterKey}${VID_SEP}${versionId2}`;
            const date2 = '1970-01-01T00:00:00.002Z';
            const value2 = `{"versionId":"${versionId2}","last-modified":"${date2}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey2, v),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );

            assert.deepStrictEqual(delimiter.result(), EmptyResult);
        });

        it('should not consider a parked null-version delete marker as an orphan if listing interrupted', () => {
            const maxScannedLifecycleListingEntries = 2;
            const delimiter = new DelimiterOrphanDeleteMarker({ maxScannedLifecycleListingEntries }, fakeLogger, v);

            // key1: orphan delete marker, kept as candidate
            const masterKey1 = 'key1';
            const versionId1 = 'version1';
            const versionKey1 = `${masterKey1}${VID_SEP}${versionId1}`;
            const date1 = '1970-01-01T00:00:00.001Z';
            const value1 = `{"versionId":"${versionId1}","last-modified":"${date1}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, v),
                    value: value1,
                }),
                FILTER_ACCEPT,
            );

            // key2: null delete marker, parked by DelimiterVersions
            const masterKey2 = 'key2';
            const value2 = `{"versionId":"version2","isNull":true,"last-modified":"${date1}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(`${masterKey2}${VID_SEP}`, v),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );

            // key3: triggers the interruption
            const masterKey3 = 'key3';
            const versionKey3 = `${masterKey3}${VID_SEP}version3`;
            const value3 = `{"versionId":"version3","last-modified":"${date1}","isDeleteMarker":true}`;

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey3, v),
                    value: value3,
                }),
                FILTER_END,
            );

            // nothing is decided on an interrupted listing: no false positive,
            // and the next listing restarts from the beginning (no key fully processed yet)
            const expectedResult = {
                Contents: [],
                NextMarker: null,
                IsTruncated: true,
            };

            assert.deepStrictEqual(delimiter.result(), expectedResult);
        });
    });
});

describe('DelimiterOrphanDeleteMarker over PHD master keys', () => {
    const valuePHD = '{"isPHD":true,"versionId":"phd-vid"}';

    ['v0', 'v1'].forEach(v => {
        describe(`with ${v} bucket format`, () => {
            it('should return a NextMarker when truncation happens inside a run of dangling PHD masters', () => {
                const maxScannedLifecycleListingEntries = 5;
                const delimiter = new DelimiterOrphanDeleteMarker({ maxScannedLifecycleListingEntries }, fakeLogger, v);

                // 8 dangling PHD masters: a single raw key each, no version keys
                for (let i = 1; i <= 5; i++) {
                    assert.strictEqual(
                        delimiter.filter({
                            key: getListingKey(`img-00${i}`, v),
                            value: valuePHD,
                        }),
                        FILTER_ACCEPT,
                    );
                }
                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey('img-006', v),
                        value: valuePHD,
                    }),
                    FILTER_END,
                );

                const result = delimiter.result();
                assert.strictEqual(result.IsTruncated, true);
                // the resume marker trails one key behind the last processed PHD;
                // before the fix it was null and the next listing restarted from
                // scratch, looping forever on a desert longer than the scan limit
                assert.strictEqual(result.NextMarker, 'img-004');
                assert.deepStrictEqual(result.Contents, []);
            });

            it('should never list a dangling PHD master as an orphan delete marker', () => {
                const delimiter = new DelimiterOrphanDeleteMarker({}, fakeLogger, v);

                for (let i = 1; i <= 8; i++) {
                    assert.strictEqual(
                        delimiter.filter({
                            key: getListingKey(`img-00${i}`, v),
                            value: valuePHD,
                        }),
                        FILTER_ACCEPT,
                    );
                }

                assert.deepStrictEqual(delimiter.result(), EmptyResult);
            });

            it('should list a lone delete marker under a PHD master as an orphan', () => {
                const delimiter = new DelimiterOrphanDeleteMarker({}, fakeLogger, v);

                const masterKey = 'img-001';
                const versionId = 'version1';
                const date = '1970-01-01T00:00:00.000Z';
                const value = `{"versionId":"${versionId}",` + `"last-modified":"${date}","isDeleteMarker":true}`;

                // the master still holds a PHD placeholder: the repair job has
                // not promoted the surviving version back to master yet
                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey(masterKey, v),
                        value: valuePHD,
                    }),
                    FILTER_ACCEPT,
                );

                // the only surviving version is a delete marker, so it is an
                // orphan. The PHD must not take the key slot and swallow it.
                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey(`${masterKey}${VID_SEP}${versionId}`, v),
                        value,
                    }),
                    FILTER_ACCEPT,
                );

                assert.deepStrictEqual(delimiter.result(), {
                    Contents: [{ key: masterKey, value }],
                    IsTruncated: false,
                });
            });

            it('should not list a delete marker under a PHD master that has a second version', () => {
                const delimiter = new DelimiterOrphanDeleteMarker({}, fakeLogger, v);

                const masterKey = 'img-001';
                const date = '1970-01-01T00:00:00.000Z';
                const dmValue = `{"versionId":"version1",` + `"last-modified":"${date}","isDeleteMarker":true}`;
                const value2 = `{"versionId":"version2","last-modified":"${date}"}`;

                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey(masterKey, v),
                        value: valuePHD,
                    }),
                    FILTER_ACCEPT,
                );

                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey(`${masterKey}${VID_SEP}version1`, v),
                        value: dmValue,
                    }),
                    FILTER_ACCEPT,
                );

                // a second surviving version: the delete marker is not an orphan
                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey(`${masterKey}${VID_SEP}version2`, v),
                        value: value2,
                    }),
                    FILTER_ACCEPT,
                );

                assert.deepStrictEqual(delimiter.result(), EmptyResult);
            });

            it('should keep the marker behind a PHD whose version is still undecided', () => {
                const maxScannedLifecycleListingEntries = 3;
                const delimiter = new DelimiterOrphanDeleteMarker({ maxScannedLifecycleListingEntries }, fakeLogger, v);

                const date = '1970-01-01T00:00:00.000Z';
                const dmValue = `{"versionId":"v1",` + `"last-modified":"${date}","isDeleteMarker":true}`;

                // aaa's delete marker is held as a candidate
                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey(`aaa${VID_SEP}v1`, v),
                        value: dmValue,
                    }),
                    FILTER_ACCEPT,
                );

                // a PHD for another key: aaa is proven orphan and emitted
                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey('apple', v),
                        value: valuePHD,
                    }),
                    FILTER_ACCEPT,
                );

                // apple's only version, held as a candidate. It is still
                // undecided, so prevKeyName must NOT move onto apple.
                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey(`apple${VID_SEP}v1`, v),
                        value: dmValue,
                    }),
                    FILTER_ACCEPT,
                );

                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey('zebra', v),
                        value: valuePHD,
                    }),
                    FILTER_END,
                );

                const result = delimiter.result();
                assert.strictEqual(result.IsTruncated, true);
                // 'apple', not 'aaa', would make the next listing skip apple
                // entirely and lose its delete marker for good
                assert.strictEqual(result.NextMarker, 'aaa');
                assert.deepStrictEqual(result.Contents, [{ key: 'aaa', value: dmValue }]);
            });
        });
    });

    describe('crawling a v0 keyspace with marker feedback', () => {
        // replays the pagination loop of a lifecycle bucket processor: each page
        // is a fresh listing resumed from the previous page's NextMarker, over a
        // static raw v0 keyspace filtered by genMDParams
        function crawlOrphanListing(keyspace, maxScannedLifecycleListingEntries, maxPages) {
            const pages = [];
            let marker;
            for (let i = 0; i < maxPages; i++) {
                const delimiter = new DelimiterOrphanDeleteMarker(
                    { marker, maxScannedLifecycleListingEntries },
                    fakeLogger,
                    'v0',
                );
                const params = delimiter.genMDParams();
                for (const entry of keyspace) {
                    if (params.gt !== undefined && entry.key <= params.gt) {
                        continue;
                    }
                    if (params.gte !== undefined && entry.key < params.gte) {
                        continue;
                    }
                    if (delimiter.filter(entry) === FILTER_END) {
                        break;
                    }
                }
                const result = delimiter.result();
                pages.push(result);
                if (!result.IsTruncated) {
                    return pages;
                }
                assert(
                    result.NextMarker,
                    `truncated page ${pages.length} returned no NextMarker: ` +
                        'the next listing would restart from scratch',
                );
                if (marker !== undefined) {
                    assert(result.NextMarker > marker, `NextMarker did not advance: ${marker} -> ${result.NextMarker}`);
                }
                marker = result.NextMarker;
            }
            throw new Error(
                `listing did not terminate within ${maxPages} pages: ` +
                    'markerless truncation restarts it from scratch',
            );
        }

        it('should cross a PHD desert longer than the scan limit and list the orphan DM beyond it', () => {
            const dmVersionId = 'vid-dm';
            const dmValue =
                `{"versionId":"${dmVersionId}","last-modified":"1970-01-01T00:00:00.001Z",` + '"isDeleteMarker":true}';
            const keyspace = [];
            for (let i = 1; i <= 8; i++) {
                keyspace.push({ key: `img-00${i}`, value: valuePHD });
            }
            keyspace.push({ key: 'zebra', value: dmValue });
            keyspace.push({ key: `zebra${VID_SEP}${dmVersionId}`, value: dmValue });

            const pages = crawlOrphanListing(keyspace, 5, 10);

            assert.strictEqual(pages.length, 3);
            const listedKeys = pages.reduce((acc, page) => acc.concat(page.Contents.map(c => c.key)), []);
            assert.deepStrictEqual(listedKeys, ['zebra']);
        });

        it('should emit an orphan DM held as candidate when the desert begins', () => {
            const dmVersionId = 'vid-dm';
            const dmValue =
                `{"versionId":"${dmVersionId}","last-modified":"1970-01-01T00:00:00.001Z",` + '"isDeleteMarker":true}';
            const keyspace = [
                { key: 'banana', value: dmValue },
                { key: `banana${VID_SEP}${dmVersionId}`, value: dmValue },
            ];
            for (let i = 1; i <= 8; i++) {
                keyspace.push({ key: `phd-00${i}`, value: valuePHD });
            }

            const pages = crawlOrphanListing(keyspace, 5, 10);

            // the first PHD key proves the held candidate belongs to another key,
            // so the orphan DM must be emitted on the very page that scanned past
            // it; bookmarking the PHDs without that emission would strand the DM
            // behind the marker forever
            assert.deepStrictEqual(
                pages[0].Contents.map(c => c.key),
                ['banana'],
            );
            const listedKeys = pages.reduce((acc, page) => acc.concat(page.Contents.map(c => c.key)), []);
            assert.deepStrictEqual(listedKeys, ['banana']);
            assert.strictEqual(pages.length, 3);
        });
    });
});

describe('DelimiterOrphanDeleteMarker synchronized listing of M and V prefixes in v1 format', () => {
    it('should not list a noncurrent delete marker following a null master', async () => {
        const date = '1970-01-01T00:00:00.001Z';
        const nullMaster = JSON.stringify({ versionId: 'v1', 'last-modified': date, isNull: true });
        const noncurrentDM = JSON.stringify({ versionId: 'v2', 'last-modified': date, isDeleteMarker: true });
        const other = JSON.stringify({ versionId: 'v3', 'last-modified': date });
        const dbEntries = [
            { key: `${DbPrefixes.Master}${orderMismatchKeys.dbFirst}`, value: nullMaster },
            { key: `${DbPrefixes.Master}${orderMismatchKeys.dbSecond}`, value: other },
            { key: `${DbPrefixes.Version}${orderMismatchKeys.dbFirst}${VID_SEP}v2`, value: noncurrentDM },
            { key: `${DbPrefixes.Version}${orderMismatchKeys.dbSecond}${VID_SEP}v3`, value: other },
        ];
        const result = await listV1(DelimiterOrphanDeleteMarker, dbEntries, {}, fakeLogger);
        assert.deepStrictEqual(result, EmptyResult);
    });
});
