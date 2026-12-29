'use strict';

const assert = require('assert');
const { Readable } = require('stream');

const MergeStream = require('../../../../lib/algos/stream/MergeStream');
const { compareDbKeys, FILTER_END } = require('../../../../lib/algos/list/tools');

// The database sorts keys by their UTF-8 bytes, while JS compares
// strings by UTF-16 code units. The two orders differ between
// characters above U+FFFF, stored as surrogate pairs (0xD800-0xDFFF)
// in UTF-16, and those in the range U+E000-U+FFFF:
//
//                                  UTF-8         UTF-16
// fullwidth exclamation mark       EF BC 81      FF01
// grinning face emoji              F0 9F 98 80   D83D DE00
//
// These keys are crafted to have a different order in the database and in JS.
const orderMismatchKeys = {
    dbFirst: '\uff01',
    dbSecond: '\u{1f600}',
};

const MAX_PAGES = 10;

// mock of a database read stream, dbEntries must be in database order
function createReadStream(dbEntries, { gt, gte, lt }) {
    return Readable.from(
        dbEntries.filter(
            ({ key }) =>
                (gt === undefined || compareDbKeys(key, gt) > 0) &&
                (gte === undefined || compareDbKeys(key, gte) >= 0) &&
                (lt === undefined || compareDbKeys(key, lt) < 0),
        ),
    );
}

/**
 * List a page of a mock bucket in v1 format the same way as Metadata
 * does, with a synchronized listing of the M and V prefixes
 *
 * @param {class} Extension - DelimiterVersions or a derived class
 * @param {object[]} dbEntries - { key, value } entries, in database order
 * @param {object} params - listing parameters
 * @param {object} logger - logger
 * @return {Promise<object>} - listing result
 */
async function listV1(Extension, dbEntries, params, logger) {
    const extension = new Extension(params, logger, 'v1');
    const [masterParams, versionParams] = extension.genMDParams();
    const mergeStream = new MergeStream(
        createReadStream(dbEntries, masterParams),
        createReadStream(dbEntries, versionParams),
        extension.compareObjects.bind(extension),
    );
    for await (const entry of mergeStream) {
        if (extension.filter(entry) === FILTER_END) {
            break;
        }
    }
    return extension.result();
}

/**
 * List all pages of a mock bucket in v1 format, see listV1()
 *
 * @param {class} Extension - DelimiterVersions or a derived class
 * @param {object[]} dbEntries - { key, value } entries, in database order
 * @param {object} params - listing parameters
 * @param {object} logger - logger
 * @return {Promise<object[]>} - listing result of each page
 */
async function listAllPagesV1(Extension, dbEntries, params, logger) {
    const pages = [];
    let pageParams = params;
    let page;
    do {
        assert(pages.length < MAX_PAGES, `listing not complete after ${MAX_PAGES} pages`);
        page = await listV1(Extension, dbEntries, pageParams, logger);
        pages.push(page);
        pageParams = {
            ...params,
            keyMarker: page.NextKeyMarker,
            versionIdMarker: page.NextVersionIdMarker,
        };
    } while (page.IsTruncated);
    return pages;
}

module.exports = {
    orderMismatchKeys,
    listV1,
    listAllPagesV1,
};
