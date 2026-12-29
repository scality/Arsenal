const { DbPrefixes } = require('../../versioning/constants').VersioningConstants;

// constants for extensions
const SKIP_NONE = undefined; // to be inline with the values of NextMarker
const FILTER_ACCEPT = 1;
const FILTER_SKIP = 0;
const FILTER_END = -1;

/**
 * This function check if number is valid
 * To be valid a number need to be an Integer and be lower than the limit
 *                  if specified
 * If the number is not valid the limit is returned
 * @param {Number} number - The number to check
 * @param {Number} limit - The limit to respect
 * @return {Number} - The parsed number || limit
 */
function checkLimit(number, limit) {
    const parsed = Number.parseInt(number, 10);
    const valid = !Number.isNaN(parsed) && (!limit || parsed <= limit);
    return valid ? parsed : limit;
}

/**
 * Increment the charCode of the last character of a valid string.
 *
 * @param {string} str - the input string
 * @return {string} - the incremented string
 *                    or the input if it is not valid
 */
function inc(str) {
    return str ? str.slice(0, str.length - 1) + String.fromCharCode(str.charCodeAt(str.length - 1) + 1) : str;
}

// UTF-16 code units encoding characters above U+FFFF, by pairs
const SURROGATE_REGEX = /[\ud800-\udfff]/;

/**
 * Compare two keys by their UTF-8 bytes, which is the order of the
 * database: comparing JS strings uses UTF-16 code units, whose order
 * differs for characters above U+FFFF (e.g. emojis).
 *
 * Performance: the two orders are the same without surrogates, so keys
 * are only encoded to UTF-8 if they have some. Approximate time per call
 * with 100-character keys on Node.js 22:
 * - ASCII or Latin-1 keys: 60 ns (20 ns with '<', 200+ ns if always encoding)
 * - other keys without surrogates, e.g. Chinese: 400 ns (80 ns with '<',
 *   600 ns if always encoding), as the regex has to scan them
 *
 * @param {string} key1 - first key
 * @param {string} key2 - second key
 * @return {number} - negative if key1 is before key2 in the database,
 * positive if it is after, 0 if they are equal
 */
function compareDbKeys(key1, key2) {
    if (SURROGATE_REGEX.test(key1) || SURROGATE_REGEX.test(key2)) {
        return Buffer.compare(Buffer.from(key1), Buffer.from(key2));
    }
    if (key1 === key2) {
        return 0;
    }
    return key1 < key2 ? -1 : 1;
}

/**
 * Transform listing parameters for v0 versioning key format to make
 * it compatible with v1 format
 *
 * @param {object} v0params - listing parameters for v0 format
 * @return {object} - listing parameters for v1 format
 */
function listingParamsMasterKeysV0ToV1(v0params) {
    const v1params = Object.assign({}, v0params);
    if (v0params.gt !== undefined) {
        v1params.gt = `${DbPrefixes.Master}${v0params.gt}`;
    } else if (v0params.gte !== undefined) {
        v1params.gte = `${DbPrefixes.Master}${v0params.gte}`;
    } else {
        v1params.gte = DbPrefixes.Master;
    }
    if (v0params.lt !== undefined) {
        v1params.lt = `${DbPrefixes.Master}${v0params.lt}`;
    } else if (v0params.lte !== undefined) {
        v1params.lte = `${DbPrefixes.Master}${v0params.lte}`;
    } else {
        v1params.lt = inc(DbPrefixes.Master); // stop after the last master key
    }
    return v1params;
}

module.exports = {
    checkLimit,
    inc,
    compareDbKeys,
    listingParamsMasterKeysV0ToV1,
    SKIP_NONE,
    FILTER_END,
    FILTER_SKIP,
    FILTER_ACCEPT,
};
