'use strict'; // eslint-disable-line strict

const assert = require('assert');
const DelimiterVersions = require('../../../../lib/algos/list/delimiterVersions').DelimiterVersions;
const { FILTER_ACCEPT, FILTER_SKIP, FILTER_END, SKIP_NONE, inc } = require('../../../../lib/algos/list/tools');
const Werelogs = require('werelogs').Logger;
const logger = new Werelogs('listTest');
const zpad = require('../../helpers').zpad;
const { orderMismatchKeys, listV1, listAllPagesV1 } = require('./listV1');
const VSConst = require('../../../../lib/versioning/constants').VersioningConstants;
const Version = require('../../../../lib/versioning/Version').Version;
const { generateVersionId } = require('../../../../lib/versioning/VersionID');
const { DbPrefixes } = VSConst;
const VID_SEP = VSConst.VersionId.Separator;
const EmptyResult = {
    Versions: [],
    CommonPrefixes: [],
    IsTruncated: false,
};

class Test {
    constructor(name, input, genMDParams, output, filter) {
        this.name = name;
        this.input = input;
        this.genMDParams = genMDParams;
        this.output = output;
        this.filter = filter || this._defaultFilter;
    }

    _defaultFilter() {
        return true;
    }
}

const value = '{"hello":"world"}';
const foo = '{"versionId":"foo"}';
const bar = '{"versionId":"bar"}';
const qux = '{"versionId":"qux"}';
const valuePHD = '{"isPHD":"true","versionId":"1234567890abcdefg"}';
const fooDM = '{"hello":"world","isDeleteMarker":"true","versionId":"foo"}';
const barDM = '{"hello":"world","isDeleteMarker":"true","versionId":"bar"}';
const quxDM = '{"hello":"world","isDeleteMarker":"true","versionId":"qux"}';
const nullVersionMD = '{"hello":"world","isNull":true,"isNull2":true,"versionId":"vnull"}';
const nullDMMD = '{"hello":"world","isNull":true,"isNull2":true,"isDeleteMarker":"true","versionId":"bar"}';
const dataVersioned = {
    v0: [
        { key: 'Pâtisserie=中文-español-English', value: bar },
        { key: `Pâtisserie=中文-español-English${VID_SEP}bar`, value: bar },
        { key: `Pâtisserie=中文-español-English${VID_SEP}foo`, value: foo },
        { key: 'notes/spring/1.txt', value: bar },
        { key: `notes/spring/1.txt${VID_SEP}bar`, value: bar },
        { key: `notes/spring/1.txt${VID_SEP}foo`, value: foo },
        { key: `notes/spring/1.txt${VID_SEP}qux`, value: qux },
        { key: 'notes/spring/2.txt', value: valuePHD },
        { key: `notes/spring/2.txt${VID_SEP}bar`, value: barDM },
        { key: `notes/spring/2.txt${VID_SEP}foo`, value: foo },
        { key: 'notes/spring/march/1.txt', value: '{"versionId":"null","isNull":true}' },
        { key: `notes/spring/march/1.txt${VID_SEP}bar`, value: bar },
        { key: `notes/spring/march/1.txt${VID_SEP}foo`, value: foo },
        { key: 'notes/summer/1.txt', value: bar },
        { key: `notes/summer/1.txt${VID_SEP}bar`, value: bar },
        { key: `notes/summer/1.txt${VID_SEP}foo`, value: foo },
        { key: 'notes/summer/2.txt', value: bar },
        { key: `notes/summer/2.txt${VID_SEP}bar`, value: bar },
        { key: 'notes/summer/4.txt', value: valuePHD },
        { key: `notes/summer/4.txt${VID_SEP}bar`, value: barDM },
        { key: `notes/summer/4.txt${VID_SEP}foo`, value: fooDM },
        { key: `notes/summer/4.txt${VID_SEP}qux`, value: quxDM },
        { key: 'notes/summer/44.txt', value: valuePHD },
        { key: 'notes/summer/444.txt', value: fooDM },
        { key: 'notes/summer/4444.txt', value: valuePHD },
        { key: 'notes/summer/44444.txt', value: fooDM },
        { key: 'notes/summer/444444.txt', value: valuePHD },
        { key: 'notes/summer/august/1.txt', value },
        { key: 'notes/year.txt', value },
        { key: 'notes/yore.rs', value },
        { key: 'notes/zaphod/Beeblebrox.txt', value },
        { key: 'nullkey/1.txt', value: bar },
        { key: `nullkey/1.txt${VID_SEP}`, value: foo },
        { key: 'nullkey/2.txt', value: valuePHD },
        { key: `nullkey/2.txt${VID_SEP}`, value: qux },
        { key: 'nullkey/3.txt', value: foo },
        { key: `nullkey/3.txt${VID_SEP}`, value: qux },
        { key: `nullkey/3.txt${VID_SEP}foo`, value: foo },
        { key: 'nullkey/4.txt', value: valuePHD },
        { key: `nullkey/4.txt${VID_SEP}`, value: foo },
        { key: `nullkey/4.txt${VID_SEP}bar`, value: bar },
        { key: `nullkey/4.txt${VID_SEP}qux`, value: qux },
        { key: 'nullkey/5.txt', value: valuePHD },
        { key: `nullkey/5.txt${VID_SEP}`, value: qux },
        { key: `nullkey/5.txt${VID_SEP}bar`, value: bar },
        { key: `nullkey/5.txt${VID_SEP}foo`, value: foo },
        { key: 'nullkey2/1.txt', value: fooDM },
        { key: `nullkey2/1.txt${VID_SEP}`, value: nullVersionMD },
        { key: `nullkey2/1.txt${VID_SEP}foo`, value: fooDM }, // current version
        { key: 'nullkey3/1.txt', value: nullDMMD }, // current version
        { key: `nullkey3/1.txt${VID_SEP}foo`, value: fooDM },
    ],
    v1: [
        // we add M and V prefixes in getTestListing() due to the
        // test cases needing the original key to filter
        { key: 'Pâtisserie=中文-español-English', value: bar },
        { key: `Pâtisserie=中文-español-English${VID_SEP}bar`, value: bar },
        { key: `Pâtisserie=中文-español-English${VID_SEP}foo`, value: foo },
        { key: 'notes/spring/1.txt', value: bar },
        { key: `notes/spring/1.txt${VID_SEP}bar`, value: bar },
        { key: `notes/spring/1.txt${VID_SEP}foo`, value: foo },
        { key: `notes/spring/1.txt${VID_SEP}qux`, value: qux },
        { key: `notes/spring/2.txt${VID_SEP}bar`, value: barDM },
        { key: `notes/spring/2.txt${VID_SEP}foo`, value: foo },
        { key: 'notes/spring/march/1.txt', value: '{"versionId":"null","isNull":true}' },
        { key: `notes/spring/march/1.txt${VID_SEP}bar`, value: bar },
        { key: `notes/spring/march/1.txt${VID_SEP}foo`, value: foo },
        { key: 'notes/summer/1.txt', value: bar },
        { key: `notes/summer/1.txt${VID_SEP}bar`, value: bar },
        { key: `notes/summer/1.txt${VID_SEP}foo`, value: foo },
        { key: 'notes/summer/2.txt', value: bar },
        { key: `notes/summer/2.txt${VID_SEP}bar`, value: bar },
        { key: `notes/summer/4.txt${VID_SEP}bar`, value: barDM },
        { key: `notes/summer/4.txt${VID_SEP}foo`, value: fooDM },
        { key: `notes/summer/4.txt${VID_SEP}qux`, value: quxDM },
        // Compared to v0, the two following keys are version keys
        // that have a version ID, because delete markers do not
        // have a master key in v1.
        { key: `notes/summer/444.txt${VID_SEP}foo`, value: fooDM },
        { key: `notes/summer/44444.txt${VID_SEP}foo`, value: fooDM },
        { key: 'notes/summer/august/1.txt', value },
        { key: 'notes/year.txt', value },
        { key: 'notes/yore.rs', value },
        { key: 'notes/zaphod/Beeblebrox.txt', value },
        { key: 'nullkey/1.txt', value: bar },
        { key: `nullkey/1.txt${VID_SEP}`, value: foo },
        { key: `nullkey/2.txt${VID_SEP}`, value: qux },
        { key: 'nullkey/3.txt', value: foo },
        { key: `nullkey/3.txt${VID_SEP}`, value: qux },
        { key: `nullkey/3.txt${VID_SEP}foo`, value: foo },
        { key: `nullkey/4.txt${VID_SEP}`, value: foo },
        { key: `nullkey/4.txt${VID_SEP}bar`, value: bar },
        { key: `nullkey/4.txt${VID_SEP}qux`, value: qux },
        { key: `nullkey/5.txt${VID_SEP}`, value: qux },
        { key: `nullkey/5.txt${VID_SEP}bar`, value: bar },
        { key: `nullkey/5.txt${VID_SEP}foo`, value: foo },
        { key: `nullkey2/1.txt${VID_SEP}`, value: nullVersionMD },
        { key: `nullkey2/1.txt${VID_SEP}foo`, value: fooDM }, // current version
        { key: `nullkey3/1.txt${VID_SEP}`, value: nullDMMD }, // current version
        { key: `nullkey3/1.txt${VID_SEP}foo`, value: fooDM },
    ],
};
const receivedData = [
    { key: 'Pâtisserie=中文-español-English', value: bar, versionId: 'bar' },
    { key: 'Pâtisserie=中文-español-English', value: foo, versionId: 'foo' },
    { key: 'notes/spring/1.txt', value: bar, versionId: 'bar' },
    { key: 'notes/spring/1.txt', value: foo, versionId: 'foo' },
    { key: 'notes/spring/1.txt', value: qux, versionId: 'qux' },
    { key: 'notes/spring/2.txt', value: barDM, versionId: 'bar' },
    { key: 'notes/spring/2.txt', value: foo, versionId: 'foo' },
    { key: 'notes/spring/march/1.txt', value: '{"versionId":"null","isNull":true}', versionId: 'null' },
    { key: 'notes/spring/march/1.txt', value: bar, versionId: 'bar' },
    { key: 'notes/spring/march/1.txt', value: foo, versionId: 'foo' },
    { key: 'notes/summer/1.txt', value: bar, versionId: 'bar' },
    { key: 'notes/summer/1.txt', value: foo, versionId: 'foo' },
    { key: 'notes/summer/2.txt', value: bar, versionId: 'bar' },
    { key: 'notes/summer/4.txt', value: barDM, versionId: 'bar' },
    { key: 'notes/summer/4.txt', value: fooDM, versionId: 'foo' },
    { key: 'notes/summer/4.txt', value: quxDM, versionId: 'qux' },
    { key: 'notes/summer/444.txt', value: fooDM, versionId: 'foo' },
    { key: 'notes/summer/44444.txt', value: fooDM, versionId: 'foo' },
    { key: 'notes/summer/august/1.txt', value, versionId: 'null' },
    { key: 'notes/year.txt', value, versionId: 'null' },
    { key: 'notes/yore.rs', value, versionId: 'null' },
    { key: 'notes/zaphod/Beeblebrox.txt', value, versionId: 'null' },
    { key: 'nullkey/1.txt', value: bar, versionId: 'bar' },
    { key: 'nullkey/1.txt', value: foo, versionId: 'foo' },
    { key: 'nullkey/2.txt', value: qux, versionId: 'qux' },
    { key: 'nullkey/3.txt', value: foo, versionId: 'foo' },
    { key: 'nullkey/3.txt', value: qux, versionId: 'qux' },
    { key: 'nullkey/4.txt', value: bar, versionId: 'bar' },
    { key: 'nullkey/4.txt', value: foo, versionId: 'foo' },
    { key: 'nullkey/4.txt', value: qux, versionId: 'qux' },
    { key: 'nullkey/5.txt', value: bar, versionId: 'bar' },
    { key: 'nullkey/5.txt', value: foo, versionId: 'foo' },
    { key: 'nullkey/5.txt', value: qux, versionId: 'qux' },
    { key: 'nullkey2/1.txt', value: fooDM, versionId: 'foo' },
    { key: 'nullkey2/1.txt', value: nullVersionMD, versionId: 'vnull' },
    { key: 'nullkey3/1.txt', value: nullDMMD, versionId: 'bar' },
    { key: 'nullkey3/1.txt', value: fooDM, versionId: 'foo' },
];
const tests = [
    new Test(
        'all versions',
        {},
        {
            v0: {},
            v1: [
                { gte: DbPrefixes.Master, lt: inc(DbPrefixes.Master) },
                { gte: DbPrefixes.Version, lt: inc(DbPrefixes.Version) },
            ],
        },
        {
            Versions: receivedData,
            CommonPrefixes: [],
            IsTruncated: false,
        },
    ),
    new Test(
        'with valid key marker',
        {
            keyMarker: receivedData[3].key,
        },
        {
            v0: {
                gt: `${receivedData[3].key}${inc(VID_SEP)}`,
            },
            v1: [
                {
                    gt: `${DbPrefixes.Master}${receivedData[3].key}${inc(VID_SEP)}`,
                    lt: inc(DbPrefixes.Master),
                },
                {
                    gt: `${DbPrefixes.Version}${receivedData[3].key}${inc(VID_SEP)}`,
                    lt: inc(DbPrefixes.Version),
                },
            ],
        },
        {
            Versions: receivedData.slice(5),
            CommonPrefixes: [],
            IsTruncated: false,
        },
    ),
    new Test(
        'with bad key marker',
        {
            keyMarker: 'zzzz',
            delimiter: '/',
        },
        {
            v0: {
                gt: `zzzz${inc(VID_SEP)}`,
            },
            v1: [
                {
                    gt: `${DbPrefixes.Master}zzzz${inc(VID_SEP)}`,
                    lt: inc(DbPrefixes.Master),
                },
                {
                    gt: `${DbPrefixes.Version}zzzz${inc(VID_SEP)}`,
                    lt: inc(DbPrefixes.Version),
                },
            ],
        },
        {
            Versions: [],
            CommonPrefixes: [],
            Delimiter: '/',
            IsTruncated: false,
        },
    ),
    new Test(
        'with maxKeys',
        {
            maxKeys: 3,
        },
        {
            v0: {},
            v1: [
                {
                    gte: DbPrefixes.Master,
                    lt: inc(DbPrefixes.Master),
                },
                {
                    gte: DbPrefixes.Version,
                    lt: inc(DbPrefixes.Version),
                },
            ],
        },
        {
            Versions: receivedData.slice(0, 3),
            CommonPrefixes: [],
            IsTruncated: true,
            NextKeyMarker: 'notes/spring/1.txt',
            NextVersionIdMarker: 'bar',
        },
    ),
    new Test(
        'with big maxKeys',
        {
            maxKeys: 15000,
        },
        {
            v0: {},
            v1: [
                {
                    gte: DbPrefixes.Master,
                    lt: inc(DbPrefixes.Master),
                },
                {
                    gte: DbPrefixes.Version,
                    lt: inc(DbPrefixes.Version),
                },
            ],
        },
        {
            Versions: receivedData,
            CommonPrefixes: [],
            IsTruncated: false,
        },
    ),
    new Test(
        'with delimiter',
        {
            delimiter: '/',
        },
        {
            v0: {},
            v1: [
                {
                    gte: DbPrefixes.Master,
                    lt: inc(DbPrefixes.Master),
                },
                {
                    gte: DbPrefixes.Version,
                    lt: inc(DbPrefixes.Version),
                },
            ],
        },
        {
            Versions: [receivedData[0], receivedData[1]],
            CommonPrefixes: ['notes/', 'nullkey/', 'nullkey2/', 'nullkey3/'],
            Delimiter: '/',
            IsTruncated: false,
        },
    ),
    new Test(
        'with long delimiter',
        {
            delimiter: 'notes/summer',
        },
        {
            v0: {},
            v1: [
                {
                    gte: DbPrefixes.Master,
                    lt: inc(DbPrefixes.Master),
                },
                {
                    gte: DbPrefixes.Version,
                    lt: inc(DbPrefixes.Version),
                },
            ],
        },
        {
            Versions: receivedData.filter(entry => entry.key.indexOf('notes/summer') < 0),
            CommonPrefixes: ['notes/summer'],
            Delimiter: 'notes/summer',
            IsTruncated: false,
        },
    ),
    new Test(
        'with bad key marker and good prefix',
        {
            delimiter: '/',
            prefix: 'notes/summer/',
            keyMarker: 'notes/summer0',
        },
        {
            v0: {
                gt: `notes/summer0${inc(VID_SEP)}`,
                lt: `notes/summer${inc('/')}`,
            },
            v1: [
                {
                    gt: `${DbPrefixes.Master}notes/summer0${inc(VID_SEP)}`,
                    lt: `${DbPrefixes.Master}notes/summer${inc('/')}`,
                },
                {
                    gt: `${DbPrefixes.Version}notes/summer0${inc(VID_SEP)}`,
                    lt: `${DbPrefixes.Version}notes/summer${inc('/')}`,
                },
            ],
        },
        {
            Versions: [],
            CommonPrefixes: [],
            Delimiter: '/',
            IsTruncated: false,
        },
    ),
    new Test(
        'with delimiter and prefix (related to #147)',
        {
            delimiter: '/',
            prefix: 'notes/',
        },
        {
            v0: {
                gte: 'notes/',
                lt: `notes${inc('/')}`,
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}notes/`,
                    lt: `${DbPrefixes.Master}notes${inc('/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}notes/`,
                    lt: `${DbPrefixes.Version}notes${inc('/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[19], receivedData[20]],
            CommonPrefixes: ['notes/spring/', 'notes/summer/', 'notes/zaphod/'],
            Delimiter: '/',
            IsTruncated: false,
        },
    ),
    new Test(
        'with delimiter, prefix and marker (related to #147)',
        {
            delimiter: '/',
            prefix: 'notes/',
            keyMarker: 'notes/year.txt',
        },
        {
            v0: {
                gt: `notes/year.txt${inc(VID_SEP)}`,
                lt: `notes${inc('/')}`,
            },
            v1: [
                {
                    gt: `${DbPrefixes.Master}notes/year.txt${inc(VID_SEP)}`,
                    lt: `${DbPrefixes.Master}notes${inc('/')}`,
                },
                {
                    gt: `${DbPrefixes.Version}notes/year.txt${inc(VID_SEP)}`,
                    lt: `${DbPrefixes.Version}notes${inc('/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[20]],
            CommonPrefixes: ['notes/zaphod/'],
            Delimiter: '/',
            IsTruncated: false,
        },
    ),
    new Test(
        'with all parameters 1/5',
        {
            delimiter: '/',
            prefix: 'notes/',
            keyMarker: 'notes/',
            maxKeys: 1,
        },
        {
            v0: {
                gt: `notes/${inc(VID_SEP)}`,
                lt: `notes${inc('/')}`,
            },
            v1: [
                {
                    gt: `${DbPrefixes.Master}notes/${inc(VID_SEP)}`,
                    lt: `${DbPrefixes.Master}notes${inc('/')}`,
                },
                {
                    gt: `${DbPrefixes.Version}notes/${inc(VID_SEP)}`,
                    lt: `${DbPrefixes.Version}notes${inc('/')}`,
                },
            ],
        },
        {
            Versions: [],
            CommonPrefixes: ['notes/spring/'],
            Delimiter: '/',
            IsTruncated: true,
            NextKeyMarker: 'notes/spring/',
        },
    ),

    new Test(
        'with all parameters 2/5',
        {
            delimiter: '/',
            prefix: 'notes/',
            keyMarker: 'notes/spring/',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `notes/spring${inc('/')}`,
                lt: `notes${inc('/')}`,
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}notes/spring${inc('/')}`,
                    lt: `${DbPrefixes.Master}notes${inc('/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}notes/spring${inc('/')}`,
                    lt: `${DbPrefixes.Version}notes${inc('/')}`,
                },
            ],
        },
        {
            Versions: [],
            CommonPrefixes: ['notes/summer/'],
            Delimiter: '/',
            IsTruncated: true,
            NextKeyMarker: 'notes/summer/',
        },
    ),

    new Test(
        'with all parameters 3/5',
        {
            delimiter: '/',
            prefix: 'notes/',
            keyMarker: 'notes/summer/',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `notes/summer${inc('/')}`,
                lt: `notes${inc('/')}`,
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}notes/summer${inc('/')}`,
                    lt: `${DbPrefixes.Master}notes${inc('/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}notes/summer${inc('/')}`,
                    lt: `${DbPrefixes.Version}notes${inc('/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[19]],
            CommonPrefixes: [],
            Delimiter: '/',
            IsTruncated: true,
            NextKeyMarker: 'notes/year.txt',
            NextVersionIdMarker: receivedData[19].versionId,
        },
    ),

    new Test(
        'with all parameters 4/5',
        {
            delimiter: '/',
            prefix: 'notes/',
            keyMarker: 'notes/year.txt',
            maxKeys: 1,
        },
        {
            v0: {
                gt: `notes/year.txt${inc(VID_SEP)}`,
                lt: `notes${inc('/')}`,
            },
            v1: [
                {
                    gt: `${DbPrefixes.Master}notes/year.txt${inc(VID_SEP)}`,
                    lt: `${DbPrefixes.Master}notes${inc('/')}`,
                },
                {
                    gt: `${DbPrefixes.Version}notes/year.txt${inc(VID_SEP)}`,
                    lt: `${DbPrefixes.Version}notes${inc('/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[20]],
            CommonPrefixes: [],
            Delimiter: '/',
            IsTruncated: true,
            NextKeyMarker: 'notes/yore.rs',
            NextVersionIdMarker: receivedData[20].versionId,
        },
    ),

    new Test(
        'with all parameters 5/5',
        {
            delimiter: '/',
            prefix: 'notes/',
            keyMarker: 'notes/yore.rs',
            maxKeys: 1,
        },
        {
            v0: {
                gt: `notes/yore.rs${inc(VID_SEP)}`,
                lt: `notes${inc('/')}`,
            },
            v1: [
                {
                    gt: `${DbPrefixes.Master}notes/yore.rs${inc(VID_SEP)}`,
                    lt: `${DbPrefixes.Master}notes${inc('/')}`,
                },
                {
                    gt: `${DbPrefixes.Version}notes/yore.rs${inc(VID_SEP)}`,
                    lt: `${DbPrefixes.Version}notes${inc('/')}`,
                },
            ],
        },
        {
            Versions: [],
            CommonPrefixes: ['notes/zaphod/'],
            Delimiter: '/',
            IsTruncated: false,
        },
    ),
    new Test(
        'with null key 1/11',
        {
            prefix: 'nullkey/',
            maxKeys: 1,
        },
        {
            v0: {
                gte: 'nullkey/',
                lt: inc('nullkey/'),
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}nullkey/`,
                    lt: `${DbPrefixes.Master}${inc('nullkey/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}nullkey/`,
                    lt: `${DbPrefixes.Version}${inc('nullkey/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[22]],
            CommonPrefixes: [],
            IsTruncated: true,
            NextKeyMarker: 'nullkey/1.txt',
            NextVersionIdMarker: 'bar',
        },
    ),
    new Test(
        'with null key 2/11',
        {
            prefix: 'nullkey/',
            keyMarker: 'nullkey/1.txt',
            versionIdMarker: 'bar',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `nullkey/1.txt${VID_SEP}`,
                lt: inc('nullkey/'),
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}nullkey/1.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Master}${inc('nullkey/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}nullkey/1.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Version}${inc('nullkey/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[23]],
            CommonPrefixes: [],
            IsTruncated: true,
            NextKeyMarker: 'nullkey/1.txt',
            NextVersionIdMarker: 'foo',
        },
    ),
    new Test(
        'with null key 3/11',
        {
            prefix: 'nullkey/',
            keyMarker: 'nullkey/1.txt',
            versionIdMarker: 'foo',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `nullkey/1.txt${VID_SEP}`,
                lt: inc('nullkey/'),
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}nullkey/1.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Master}${inc('nullkey/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}nullkey/1.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Version}${inc('nullkey/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[24]],
            CommonPrefixes: [],
            IsTruncated: true,
            NextKeyMarker: 'nullkey/2.txt',
            NextVersionIdMarker: 'qux',
        },
    ),
    new Test(
        'with null key 4/11',
        {
            prefix: 'nullkey/',
            keyMarker: 'nullkey/2.txt',
            versionIdMarker: 'qux',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `nullkey/2.txt${VID_SEP}`,
                lt: inc('nullkey/'),
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}nullkey/2.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Master}${inc('nullkey/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}nullkey/2.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Version}${inc('nullkey/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[25]],
            CommonPrefixes: [],
            IsTruncated: true,
            NextKeyMarker: 'nullkey/3.txt',
            NextVersionIdMarker: 'foo',
        },
    ),
    new Test(
        'with null key 5/11',
        {
            prefix: 'nullkey/',
            keyMarker: 'nullkey/3.txt',
            versionIdMarker: 'foo',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `nullkey/3.txt${VID_SEP}`,
                lt: inc('nullkey/'),
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}nullkey/3.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Master}${inc('nullkey/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}nullkey/3.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Version}${inc('nullkey/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[26]],
            CommonPrefixes: [],
            IsTruncated: true,
            NextKeyMarker: 'nullkey/3.txt',
            NextVersionIdMarker: 'qux',
        },
    ),
    new Test(
        'with null key 6/11',
        {
            prefix: 'nullkey/',
            keyMarker: 'nullkey/3.txt',
            versionIdMarker: 'qux',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `nullkey/3.txt${VID_SEP}`,
                lt: inc('nullkey/'),
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}nullkey/3.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Master}${inc('nullkey/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}nullkey/3.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Version}${inc('nullkey/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[27]],
            CommonPrefixes: [],
            IsTruncated: true,
            NextKeyMarker: 'nullkey/4.txt',
            NextVersionIdMarker: 'bar',
        },
    ),
    new Test(
        'with null key 7/11',
        {
            prefix: 'nullkey/',
            keyMarker: 'nullkey/4.txt',
            versionIdMarker: 'bar',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `nullkey/4.txt${VID_SEP}`,
                lt: inc('nullkey/'),
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}nullkey/4.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Master}${inc('nullkey/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}nullkey/4.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Version}${inc('nullkey/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[28]],
            CommonPrefixes: [],
            IsTruncated: true,
            NextKeyMarker: 'nullkey/4.txt',
            NextVersionIdMarker: 'foo',
        },
    ),
    new Test(
        'with null key 8/11',
        {
            prefix: 'nullkey/',
            keyMarker: 'nullkey/4.txt',
            versionIdMarker: 'foo',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `nullkey/4.txt${VID_SEP}`,
                lt: inc('nullkey/'),
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}nullkey/4.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Master}${inc('nullkey/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}nullkey/4.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Version}${inc('nullkey/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[29]],
            CommonPrefixes: [],
            IsTruncated: true,
            NextKeyMarker: 'nullkey/4.txt',
            NextVersionIdMarker: 'qux',
        },
    ),
    new Test(
        'with null key 9/11',
        {
            prefix: 'nullkey/',
            keyMarker: 'nullkey/4.txt',
            versionIdMarker: 'qux',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `nullkey/4.txt${VID_SEP}`,
                lt: inc('nullkey/'),
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}nullkey/4.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Master}${inc('nullkey/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}nullkey/4.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Version}${inc('nullkey/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[30]],
            CommonPrefixes: [],
            IsTruncated: true,
            NextKeyMarker: 'nullkey/5.txt',
            NextVersionIdMarker: 'bar',
        },
    ),
    new Test(
        'with null key 10/11',
        {
            prefix: 'nullkey/',
            keyMarker: 'nullkey/5.txt',
            versionIdMarker: 'bar',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `nullkey/5.txt${VID_SEP}`,
                lt: inc('nullkey/'),
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}nullkey/5.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Master}${inc('nullkey/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}nullkey/5.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Version}${inc('nullkey/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[31]],
            CommonPrefixes: [],
            IsTruncated: true,
            NextKeyMarker: 'nullkey/5.txt',
            NextVersionIdMarker: 'foo',
        },
    ),
    new Test(
        'with null key 11/11',
        {
            prefix: 'nullkey/',
            keyMarker: 'nullkey/5.txt',
            versionIdMarker: 'foo',
            maxKeys: 1,
        },
        {
            v0: {
                gte: `nullkey/5.txt${VID_SEP}`,
                lt: inc('nullkey/'),
            },
            v1: [
                {
                    gte: `${DbPrefixes.Master}nullkey/5.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Master}${inc('nullkey/')}`,
                },
                {
                    gte: `${DbPrefixes.Version}nullkey/5.txt${VID_SEP}`,
                    lt: `${DbPrefixes.Version}${inc('nullkey/')}`,
                },
            ],
        },
        {
            Versions: [receivedData[32]],
            CommonPrefixes: [],
            IsTruncated: false,
        },
    ),
];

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

function getTestListing(mdParams, data, vFormat) {
    return data
        .map(e => ({
            key: getListingKey(e.key, vFormat),
            value: e.value,
        }))
        .filter(e => {
            const _mdParams = Array.isArray(mdParams) ? mdParams : [mdParams];
            return _mdParams.some(
                mdParamsItem =>
                    (!mdParamsItem.gt || e.key > mdParamsItem.gt) &&
                    (!mdParamsItem.gte || e.key >= mdParamsItem.gte) &&
                    (!mdParamsItem.lt || e.key < mdParamsItem.lt),
            );
        });
}

['v0', 'v1'].forEach(vFormat => {
    describe(`Delimiter All Versions listing algorithm vFormat=${vFormat}`, () => {
        it('Should return good skipping value for DelimiterVersions', () => {
            const delimiter = new DelimiterVersions({ delimiter: '/' }, logger, vFormat);
            for (let i = 0; i < 100; i++) {
                delimiter.filter({
                    key: `${vFormat === 'v1' ? DbPrefixes.Master : ''}foo/${zpad(i)}`,
                    value: '{}',
                });
            }
            if (vFormat === 'v1') {
                assert.deepStrictEqual(delimiter.skipping(), [`${DbPrefixes.Master}foo0`, `${DbPrefixes.Version}foo0`]);
            } else {
                assert.strictEqual(delimiter.skipping(), 'foo0');
            }
        });

        if (vFormat === 'v0') {
            it('Should return good skipping value for DelimiterVersions on replay keys', () => {
                const delimiter = new DelimiterVersions({ delimiter: '/' }, logger, vFormat);
                for (let i = 0; i < 10; i++) {
                    delimiter.filter({
                        key: `foo/${zpad(i)}`,
                        value: '{}',
                    });
                }
                // simulate a listing that goes through a replay key, ...
                assert.strictEqual(
                    delimiter.filter({
                        key: `${DbPrefixes.Replay}xyz`,
                        value: 'abcdef',
                    }),
                    FILTER_SKIP,
                );
                // ...it should skip the whole replay prefix
                assert.strictEqual(delimiter.skipping(), inc(DbPrefixes.Replay));

                // simulate a listing that reaches regular object keys
                // beyond the replay prefix, ...
                assert.strictEqual(
                    delimiter.filter({
                        key: `${inc(DbPrefixes.Replay)}foo/bar`,
                        value: '{}',
                    }),
                    FILTER_ACCEPT,
                );
                // ...it should return to skipping by prefix as usual
                assert.strictEqual(delimiter.skipping(), `${inc(DbPrefixes.Replay)}foo0`);
            });
        }

        tests.forEach(test => {
            it(`Should return metadata listing params to list ${test.name}`, () => {
                const listing = new DelimiterVersions(test.input, logger, vFormat);
                const params = listing.genMDParams();
                assert.deepStrictEqual(params, test.genMDParams[vFormat]);
            });
            it(`Should list ${test.name}`, () => {
                const listing = new DelimiterVersions(test.input, logger, vFormat);
                const mdParams = listing.genMDParams();
                assert.strictEqual(typeof mdParams, 'object');
                const rawEntries = getTestListing(mdParams, dataVersioned[vFormat], vFormat);
                for (const entry of rawEntries) {
                    listing.filter(entry);
                }
                const res = listing.result();
                assert.deepStrictEqual(res, test.output);
            });
        });

        [undefined, '/'].forEach(delimiter => {
            it(`should compare marker and prefix in database order (delimiter=${delimiter})`, () => {
                const { dbFirst, dbSecond } = orderMismatchKeys;
                const genMDParams = params =>
                    [new DelimiterVersions({ delimiter, ...params }, logger, vFormat).genMDParams()].flat();
                const dbPrefixes = vFormat === 'v1' ? [DbPrefixes.Master, DbPrefixes.Version] : [''];

                // marker before the prefix: list the whole prefix
                assert.deepStrictEqual(
                    genMDParams({ prefix: dbSecond, keyMarker: `${dbFirst}/a` }),
                    dbPrefixes.map(p => ({ gte: `${p}${dbSecond}`, lt: `${p}${inc(dbSecond)}` })),
                );
                // marker after the prefix: nothing to list
                const afterMarker = delimiter ? { gte: `${dbSecond}0` } : { gt: `${dbSecond}/a${inc(VID_SEP)}` };
                const [[bound, key]] = Object.entries(afterMarker);
                assert.deepStrictEqual(
                    genMDParams({ prefix: dbFirst, keyMarker: `${dbSecond}/a` }),
                    dbPrefixes.map(p => ({ [bound]: `${p}${key}`, lt: `${p}${inc(dbFirst)}` })),
                );
            });
        });

        it('skipping() should return SKIP_NONE when NextMarker is undefined', () => {
            const delimiter = new DelimiterVersions({ delimiter: '/' }, logger, vFormat);

            assert.strictEqual(delimiter.nextKeyMarker, undefined);
            assert.strictEqual(delimiter.skipping(), SKIP_NONE);
        });

        it('skipping() should return SKIP_NONE when marker is set and ' + 'does not contain the delimiter', () => {
            const key = 'foo';
            const delimiter = new DelimiterVersions({ delimiter: '/', marker: key }, logger, vFormat);

            /* Filter a master version to set NextMarker. */
            const listingKey = getListingKey(key, vFormat);
            delimiter.filter({ key: listingKey, value: '' });
            assert.strictEqual(delimiter.nextKeyMarker, 'foo');
            assert.strictEqual(delimiter.skipping(), SKIP_NONE);
        });

        it('skipping() should return prefix to skip when marker is set and ' + 'contains the delimiter', () => {
            const key = 'foo/bar';
            const delimiter = new DelimiterVersions({ delimiter: '/', marker: key }, logger, vFormat);

            /* Filter a master version to set NextMarker. */
            const listingKey = getListingKey(key, vFormat);
            delimiter.filter({ key: listingKey, value: '' });
            assert.strictEqual(delimiter.nextKeyMarker, 'foo/');

            if (vFormat === 'v0') {
                assert.strictEqual(delimiter.skipping(), 'foo0');
            } else {
                assert.deepStrictEqual(delimiter.skipping(), [`${DbPrefixes.Master}foo0`, `${DbPrefixes.Version}foo0`]);
            }
        });

        it('skipping() should return prefix when marker is set and ' + 'ends with the delimiter', () => {
            const key = 'foo/';
            const delimiter = new DelimiterVersions({ delimiter: '/', marker: key }, logger, vFormat);

            /* Filter a master version to set NextMarker. */
            const listingKey = getListingKey(key, vFormat);
            delimiter.filter({ key: listingKey, value: '' });
            assert.strictEqual(delimiter.nextKeyMarker, 'foo/');

            if (vFormat === 'v0') {
                assert.strictEqual(delimiter.skipping(), 'foo0');
            } else {
                assert.deepStrictEqual(delimiter.skipping(), [`${DbPrefixes.Master}foo0`, `${DbPrefixes.Version}foo0`]);
            }
        });

        it('should accept a master version', () => {
            const delimiter = new DelimiterVersions({}, logger, vFormat);
            const key = 'key';
            const value = '';

            const listingKey = getListingKey(key, vFormat);
            assert.strictEqual(delimiter.filter({ key: listingKey, value }), FILTER_ACCEPT);
            assert.strictEqual(delimiter.nextKeyMarker, key);
            assert.deepStrictEqual(delimiter.result(), {
                CommonPrefixes: [],
                Versions: [
                    {
                        key: 'key',
                        value: '',
                        versionId: 'null',
                    },
                ],
                IsTruncated: false,
            });
        });

        it('should return good values for entries with different common prefixes', () => {
            const delimiter = new DelimiterVersions({ delimiter: '/' }, logger, vFormat);

            /* Filter the first entry with a common prefix. It should be
             * accepted and added to the result. */
            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey('commonPrefix1/key1', vFormat),
                    value: '',
                }),
                FILTER_ACCEPT,
            );
            assert.deepStrictEqual(delimiter.result(), {
                CommonPrefixes: ['commonPrefix1/'],
                Versions: [],
                Delimiter: '/',
                IsTruncated: false,
            });

            /* Filter the second entry with the same common prefix than the
             * first entry. It should be skipped and not added to the result. */
            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey('commonPrefix1/key2', vFormat),
                    value: '',
                }),
                FILTER_SKIP,
            );
            assert.deepStrictEqual(delimiter.result(), {
                CommonPrefixes: ['commonPrefix1/'],
                Versions: [],
                Delimiter: '/',
                IsTruncated: false,
            });

            /* Filter an entry with a new common prefix. It should be accepted
             * and not added to the result. */
            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey('commonPrefix2/key1', vFormat),
                    value: '',
                }),
                FILTER_ACCEPT,
            );
            assert.deepStrictEqual(delimiter.result(), {
                CommonPrefixes: ['commonPrefix1/', 'commonPrefix2/'],
                Versions: [],
                Delimiter: '/',
                IsTruncated: false,
            });
        });

        it('should accept a delete marker version', () => {
            const delimiter = new DelimiterVersions({}, logger, vFormat);
            const version = new Version({ isDeleteMarker: true });
            const key = 'key';
            const obj = {
                key: getListingKey(`${key}${VID_SEP}version`, vFormat),
                value: version.toString(),
            };

            /* When filtered, it should return FILTER_ACCEPT and
             * should be added to the result content. */
            assert.strictEqual(delimiter.filter(obj), FILTER_ACCEPT);
            assert.strictEqual(delimiter.nextKeyMarker, key);
            assert.deepStrictEqual(delimiter.result(), {
                CommonPrefixes: [],
                Versions: [
                    {
                        key: 'key',
                        value: version.toString(),
                        versionId: 'version',
                    },
                ],
                IsTruncated: false,
            });
        });

        it('should accept a version after a delete marker master', () => {
            const delimiter = new DelimiterVersions({}, logger, vFormat);
            const version = new Version({ isDeleteMarker: true });
            const key = 'key';
            const versionKey = `${key}${VID_SEP}version`;

            delimiter.filter({ key: getListingKey(key, vFormat), value: version.toString() });
            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey, vFormat),
                    value: 'value',
                }),
                FILTER_ACCEPT,
            );
            assert.strictEqual(delimiter.nextKeyMarker, key);
            assert.deepStrictEqual(delimiter.result(), {
                CommonPrefixes: [],
                Versions: [
                    {
                        key: 'key',
                        value: version.toString(),
                        versionId: 'null',
                    },
                    {
                        key: 'key',
                        value: 'value',
                        versionId: 'version',
                    },
                ],
                IsTruncated: false,
            });
        });

        it('should accept a new master key w/ version after a delete marker master', () => {
            const delimiter = new DelimiterVersions({}, logger, vFormat);
            const version = new Version({ isDeleteMarker: true });
            const key1 = 'key1';
            const key2 = 'key2';
            const value2 = '{"versionId":"version"}';

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(key1, vFormat),
                    value: version.toString(),
                }),
                FILTER_ACCEPT,
            );
            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(key2, vFormat),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );
            assert.strictEqual(delimiter.nextKeyMarker, key2);
            assert.deepStrictEqual(delimiter.result(), {
                CommonPrefixes: [],
                IsTruncated: false,
                Versions: [
                    {
                        key: 'key1',
                        value: '{"isDeleteMarker":true}',
                        versionId: 'null',
                    },
                    {
                        key: 'key2',
                        value: '{"versionId":"version"}',
                        versionId: 'version',
                    },
                ],
            });
        });

        it('should accept a version after skipping an object because of its commonPrefix', () => {
            const commonPrefix1 = 'commonPrefix1/';
            const commonPrefix2 = 'commonPrefix2/';
            const prefix1Key1 = 'commonPrefix1/key1';
            const prefix1Key2 = 'commonPrefix1/key2';
            const prefix2VersionKey1 = `commonPrefix2/key1${VID_SEP}version`;
            const value = '{"versionId":"version"}';

            const delimiter = new DelimiterVersions({ delimiter: '/' }, logger, vFormat);

            /* Filter the two first entries with the same common prefix to add
             * it to the result and reach the state where an entry is skipped
             * because of an already present common prefix in the result. */
            delimiter.filter({ key: getListingKey(prefix1Key1, vFormat), value });
            delimiter.filter({ key: getListingKey(prefix1Key2, vFormat), value });

            /* Filter an object with a key containing a version part and a new
             * common prefix. It should be accepted and the new common prefix
             * added to the result. */
            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(prefix2VersionKey1, vFormat),
                    value,
                }),
                FILTER_ACCEPT,
            );
            assert.deepStrictEqual(delimiter.result(), {
                CommonPrefixes: [commonPrefix1, commonPrefix2],
                Versions: [],
                Delimiter: '/',
                IsTruncated: false,
            });
        });

        it('should not add first version key if equal to master', () => {
            const delimiter = new DelimiterVersions({}, logger, vFormat);
            const masterKey = 'key';
            const versionKey1 = `${masterKey}${VID_SEP}version1`;
            const versionKey2 = `${masterKey}${VID_SEP}version2`;
            const value2 = 'value2';

            /* Filter the master version for version1 */
            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(masterKey, vFormat),
                    value: '{"versionId":"version1"}',
                }),
                FILTER_ACCEPT,
            );

            /* Filter the version key for version1 */
            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey1, vFormat),
                    value: '{"versionId":"version1"}',
                }),
                FILTER_ACCEPT,
            );

            /* Filter the version key for version2 */
            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(versionKey2, vFormat),
                    value: value2,
                }),
                FILTER_ACCEPT,
            );

            assert.deepStrictEqual(delimiter.result(), {
                CommonPrefixes: [],
                Versions: [
                    {
                        key: 'key',
                        value: '{"versionId":"version1"}',
                        versionId: 'version1',
                    },
                    {
                        key: 'key',
                        value: 'value2',
                        versionId: 'version2',
                    },
                ],
                IsTruncated: false,
            });
        });

        it('should skip master and version key if under a known prefix', () => {
            const commonPrefix1 = 'commonPrefix/';
            const prefixKey1 = 'commonPrefix/key1';
            const prefixKey2 = 'commonPrefix/key2';
            const prefixVersionKey1 = `commonPrefix/key2${VID_SEP}version`;
            const value = '{"versionId":"version"}';

            const delimiter = new DelimiterVersions({ delimiter: '/' }, logger, vFormat);

            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(prefixKey1, vFormat),
                    value,
                }),
                FILTER_ACCEPT,
            );
            /* The second master key of the same common prefix should be skipped */
            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(prefixKey2, vFormat),
                    value,
                }),
                FILTER_SKIP,
            );

            /* The version key of the same common prefix should also be skipped */
            assert.strictEqual(
                delimiter.filter({
                    key: getListingKey(prefixVersionKey1, vFormat),
                    value,
                }),
                FILTER_SKIP,
            );
            assert.deepStrictEqual(delimiter.result(), {
                CommonPrefixes: [commonPrefix1],
                Versions: [],
                Delimiter: '/',
                IsTruncated: false,
            });
        });

        it('should skip versions of first key when VersionIdMarker is set before null key', () => {
            const listing = new DelimiterVersions(
                {
                    keyMarker: 'key',
                    versionIdMarker: 'version3',
                },
                logger,
                vFormat,
            );
            const nullVersionKey = `key${VID_SEP}`;
            const nullVersion = 'version3.1';
            const versionKey1 = `key${VID_SEP}version1`;
            const versionKey2 = `key${VID_SEP}version2`;
            const versionKey3 = `key${VID_SEP}version3`;
            const versionKey4 = `key${VID_SEP}version4`;

            const listingParams = listing.genMDParams();
            if (vFormat === 'v0') {
                assert.deepStrictEqual(listingParams, { gte: `key${VID_SEP}` });
            } else {
                assert.deepStrictEqual(listingParams, [
                    { gte: `${DbPrefixes.Master}key${VID_SEP}`, lt: inc(DbPrefixes.Master) },
                    { gte: `${DbPrefixes.Version}key${VID_SEP}`, lt: inc(DbPrefixes.Version) },
                ]);
            }

            /* Filter the version key for null key */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey(nullVersionKey, vFormat),
                    value: `{"versionId":"${nullVersion}"}`,
                }),
                FILTER_SKIP,
            );

            if (vFormat === 'v0') {
                assert.deepStrictEqual(listing.skipping(), `key${VID_SEP}version3\0`);
            } else {
                assert.deepStrictEqual(listing.skipping(), [
                    `${DbPrefixes.Master}key${VID_SEP}version3\0`,
                    `${DbPrefixes.Version}key${VID_SEP}version3\0`,
                ]);
            }

            /* Filter the version key for version1 */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey(versionKey1, vFormat),
                    value: '{"versionId":"version1"}',
                }),
                FILTER_SKIP,
            );

            /* Filter the version key for version2 */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey(versionKey2, vFormat),
                    value: '{"versionId":"version2"}',
                }),
                FILTER_SKIP,
            );

            /* Filter the version key for version3 */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey(versionKey3, vFormat),
                    value: '{"versionId":"version3"}',
                }),
                FILTER_ACCEPT,
            );

            /* Filter the version key for version4 */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey(versionKey4, vFormat),
                    value: '{"versionId":"version4"}',
                }),
                FILTER_ACCEPT,
            );

            /* Filter the next master key */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey('key2', vFormat),
                    value: '{"versionId":"k2-version1"}',
                }),
                FILTER_ACCEPT,
            );

            assert.deepStrictEqual(listing.result(), {
                CommonPrefixes: [],
                Versions: [
                    {
                        key: 'key',
                        value: `{"versionId":"${nullVersion}"}`,
                        versionId: nullVersion,
                    },
                    {
                        key: 'key',
                        value: '{"versionId":"version4"}',
                        versionId: 'version4',
                    },
                    {
                        key: 'key2',
                        value: '{"versionId":"k2-version1"}',
                        versionId: 'k2-version1',
                    },
                ],
                IsTruncated: false,
            });
        });

        it('should skip versions of first key when VersionIdMarker is set after null key', () => {
            const listing = new DelimiterVersions(
                {
                    keyMarker: 'key',
                    versionIdMarker: 'version3',
                },
                logger,
                vFormat,
            );
            const nullVersionKey = `key${VID_SEP}`;
            const nullVersion = 'version2.1';
            const versionKey1 = `key${VID_SEP}version1`;
            const versionKey2 = `key${VID_SEP}version2`;
            const versionKey3 = `key${VID_SEP}version3`;
            const versionKey4 = `key${VID_SEP}version4`;

            const listingParams = listing.genMDParams();
            if (vFormat === 'v0') {
                assert.deepStrictEqual(listingParams, { gte: `key${VID_SEP}` });
            } else {
                assert.deepStrictEqual(listingParams, [
                    { gte: `${DbPrefixes.Master}key${VID_SEP}`, lt: inc(DbPrefixes.Master) },
                    { gte: `${DbPrefixes.Version}key${VID_SEP}`, lt: inc(DbPrefixes.Version) },
                ]);
            }

            /* Filter the version key for null key */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey(nullVersionKey, vFormat),
                    value: `{"versionId":"${nullVersion}"}`,
                }),
                FILTER_SKIP,
            );

            if (vFormat === 'v0') {
                assert.deepStrictEqual(listing.skipping(), `key${VID_SEP}version3\0`);
            } else {
                assert.deepStrictEqual(listing.skipping(), [
                    `${DbPrefixes.Master}key${VID_SEP}version3\0`,
                    `${DbPrefixes.Version}key${VID_SEP}version3\0`,
                ]);
            }

            /* Filter the version key for version1 */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey(versionKey1, vFormat),
                    value: '{"versionId":"version1"}',
                }),
                FILTER_SKIP,
            );

            /* Filter the version key for version2 */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey(versionKey2, vFormat),
                    value: '{"versionId":"version2"}',
                }),
                FILTER_SKIP,
            );

            /* Filter the version key for version3 */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey(versionKey3, vFormat),
                    value: '{"versionId":"version3"}',
                }),
                FILTER_ACCEPT,
            );

            /* Filter the version key for version4 */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey(versionKey4, vFormat),
                    value: '{"versionId":"version4"}',
                }),
                FILTER_ACCEPT,
            );

            /* Filter the next master key */
            assert.strictEqual(
                listing.filter({
                    key: getListingKey('key2', vFormat),
                    value: '{"versionId":"k2-version1"}',
                }),
                FILTER_ACCEPT,
            );

            assert.deepStrictEqual(listing.result(), {
                CommonPrefixes: [],
                Versions: [
                    {
                        key: 'key',
                        value: '{"versionId":"version4"}',
                        versionId: 'version4',
                    },
                    {
                        key: 'key2',
                        value: '{"versionId":"k2-version1"}',
                        versionId: 'k2-version1',
                    },
                ],
                IsTruncated: false,
            });
        });

        it('should end the listing when maxKeys is reached while flushing a null key', () => {
            // Series of consecutive null keys: each new null key
            // flushes the previously cached one into the results, so
            // the listing has to end as soon as such a flushed key
            // does not fit in the results anymore, instead of keeping
            // on scanning null keys that cannot be returned.
            const listing = new DelimiterVersions({ maxKeys: 2 }, logger, vFormat);
            const filterResults = [];
            for (let i = 0; i < 100; ++i) {
                const ret = listing.filter({
                    key: getListingKey(`key${zpad(i)}${VID_SEP}`, vFormat),
                    value: `{"versionId":"v${i}"}`,
                });
                filterResults.push(ret);
                if (ret === FILTER_END) {
                    break;
                }
            }
            // the two first null keys fill the results, the third one
            // is cached, then the fourth one triggers the flush of the
            // third one which does not fit: the listing ends there
            assert.deepStrictEqual(filterResults, [FILTER_ACCEPT, FILTER_ACCEPT, FILTER_ACCEPT, FILTER_END]);
            assert.deepStrictEqual(listing.result(), {
                CommonPrefixes: [],
                Versions: [
                    {
                        key: `key${zpad(0)}`,
                        value: '{"versionId":"v0"}',
                        versionId: 'v0',
                    },
                    {
                        key: `key${zpad(1)}`,
                        value: '{"versionId":"v1"}',
                        versionId: 'v1',
                    },
                ],
                IsTruncated: true,
                NextKeyMarker: `key${zpad(1)}`,
                NextVersionIdMarker: 'v1',
            });
        });

        it('should not crash if key contains "undefined" with no delimiter', () => {
            const delimiter = new DelimiterVersions({}, logger, vFormat);
            const value = '';

            const listingKey = getListingKey('undefinedfoo', vFormat);
            assert.strictEqual(delimiter.filter({ key: listingKey, value }), FILTER_ACCEPT);
            assert.deepStrictEqual(delimiter.result(), {
                CommonPrefixes: [],
                Versions: [
                    {
                        key: 'undefinedfoo',
                        value: '',
                        versionId: 'null',
                    },
                ],
                IsTruncated: false,
            });
        });

        // NOTE changed this test for Artesca (8.1) to also run PHD
        // tests in v1 format, kept the check as is to minimize
        // changes with 7.x branches
        if (['v0', 'v1'].includes(vFormat)) {
            it('should accept a PHD version as first input', () => {
                const delimiter = new DelimiterVersions({}, logger, vFormat);
                const keyPHD = 'keyPHD';
                const objPHD = {
                    key: getListingKey(keyPHD, vFormat),
                    value: Version.generatePHDVersion(generateVersionId('', '')),
                };

                /* When filtered, it should return FILTER_ACCEPT and set the prvKey
                 * to undefined. It should not be added to the result content or common
                 * prefixes. */
                assert.strictEqual(delimiter.filter(objPHD), FILTER_ACCEPT);
                assert.strictEqual(delimiter.nextKeyMarker, undefined);
                assert.deepStrictEqual(delimiter.result(), EmptyResult);
            });

            it('should accept a PHD version', () => {
                const delimiter = new DelimiterVersions({}, logger, vFormat);
                const key = 'keyA';
                const value = '';
                const keyPHD = 'keyBPHD';
                const objPHD = {
                    key: getListingKey(keyPHD, vFormat),
                    value: Version.generatePHDVersion(generateVersionId('', '')),
                };

                /* Filter a master version to set the NextMarker and add
                 * and element in result content. */
                delimiter.filter({
                    key: getListingKey(key, vFormat),
                    value,
                });

                /* When filtered, it should return FILTER_ACCEPT. It
                 * should not be added to the result content or common
                 * prefixes. */
                assert.strictEqual(delimiter.filter(objPHD), FILTER_ACCEPT);
                assert.strictEqual(delimiter.nextKeyMarker, key);
                assert.deepStrictEqual(delimiter.result(), {
                    CommonPrefixes: [],
                    Versions: [
                        {
                            key: 'keyA',
                            value: '',
                            versionId: 'null',
                        },
                    ],
                    IsTruncated: false,
                });
            });

            it('should accept a version after a PHD', () => {
                const delimiter = new DelimiterVersions({}, logger, vFormat);
                const masterKey = 'key';
                const keyVersion = `${masterKey}${VID_SEP}version`;
                const value = '';
                const objPHD = {
                    key: getListingKey(masterKey, vFormat),
                    value: Version.generatePHDVersion(generateVersionId('', '')),
                };

                /* Filter the PHD object. */
                delimiter.filter(objPHD);

                /* The filtering of the PHD object has no impact, the version is
                 * accepted and added to the result. */
                assert.strictEqual(
                    delimiter.filter({
                        key: getListingKey(keyVersion, vFormat),
                        value,
                    }),
                    FILTER_ACCEPT,
                );
                assert.strictEqual(delimiter.nextKeyMarker, masterKey);
                assert.deepStrictEqual(delimiter.result(), {
                    CommonPrefixes: [],
                    Versions: [
                        {
                            key: 'key',
                            value: '',
                            versionId: 'version',
                        },
                    ],
                    IsTruncated: false,
                });
            });
        }
    });
});

describe('DelimiterVersions PHD master handling stays inert', () => {
    // The capped lifecycle listings (DelimiterOrphanDeleteMarker,
    // DelimiterNonCurrent) override handlePHDMaster to advance their resume
    // marker over PHD masters. The base class hook must stay a strict no-op:
    // moving the marker advance into the base class would change the
    // S3-visible ListObjectVersions pagination semantics.
    const { FILTER_END } = require('../../../../lib/algos/list/tools');

    ['v0', 'v1'].forEach(v => {
        it(`with ${v} bucket format: a PHD master is not listed and does not advance the marker`, () => {
            const delimiter = new DelimiterVersions({ maxKeys: 1 }, logger, v);
            const getKey = key => (v === 'v0' ? key : `${DbPrefixes.Master}${key}`);

            assert.strictEqual(delimiter.filter({ key: getKey('key1'), value: foo }), FILTER_ACCEPT);
            assert.strictEqual(delimiter.filter({ key: getKey('key2'), value: valuePHD }), FILTER_ACCEPT);
            assert.strictEqual(delimiter.filter({ key: getKey('key3'), value: foo }), FILTER_END);

            const result = delimiter.result();
            assert.strictEqual(result.IsTruncated, true);
            // the PHD master 'key2' was scanned after 'key1' but must appear
            // neither in the listing nor in the resume marker
            assert.deepStrictEqual(result.Versions, [{ key: 'key1', versionId: 'foo', value: foo }]);
            assert.strictEqual(result.NextKeyMarker, 'key1');
            assert.strictEqual(result.NextVersionIdMarker, 'foo');
        });
    });
});

describe('DelimiterVersions synchronized listing of M and V prefixes in v1 format', () => {
    const versionedObjects = [
        { key: `${DbPrefixes.Master}${orderMismatchKeys.dbFirst}`, value: bar },
        { key: `${DbPrefixes.Master}${orderMismatchKeys.dbSecond}`, value: qux },
        { key: `${DbPrefixes.Version}${orderMismatchKeys.dbFirst}${VID_SEP}bar`, value: bar },
        { key: `${DbPrefixes.Version}${orderMismatchKeys.dbFirst}${VID_SEP}foo`, value: foo },
        { key: `${DbPrefixes.Version}${orderMismatchKeys.dbSecond}${VID_SEP}qux`, value: qux },
    ];
    const versionedObjectsListing = [
        { key: orderMismatchKeys.dbFirst, versionId: 'bar', value: bar },
        { key: orderMismatchKeys.dbFirst, versionId: 'foo', value: foo },
        { key: orderMismatchKeys.dbSecond, versionId: 'qux', value: qux },
    ];

    it('should not list a delete marker before the master key of a preceding object', async () => {
        const dbEntries = [
            { key: `${DbPrefixes.Master}${orderMismatchKeys.dbFirst}`, value: foo },
            { key: `${DbPrefixes.Version}${orderMismatchKeys.dbSecond}${VID_SEP}bar`, value: barDM },
        ];
        const result = await listV1(DelimiterVersions, dbEntries, {}, logger);
        assert.deepStrictEqual(result, {
            ...EmptyResult,
            Versions: [
                { key: orderMismatchKeys.dbFirst, versionId: 'foo', value: foo },
                { key: orderMismatchKeys.dbSecond, versionId: 'bar', value: barDM },
            ],
        });
    });

    it('should not list the master version of an object twice, nor split its versions', async () => {
        const result = await listV1(DelimiterVersions, versionedObjects, {}, logger);
        assert.deepStrictEqual(result, { ...EmptyResult, Versions: versionedObjectsListing });
    });

    [1, 2, 3].forEach(maxKeys => {
        it(`should list each version once across pages with maxKeys=${maxKeys}`, async () => {
            const pages = await listAllPagesV1(DelimiterVersions, versionedObjects, { maxKeys }, logger);
            assert.deepStrictEqual(
                pages.flatMap(page => page.Versions),
                versionedObjectsListing,
            );
        });
    });
});
