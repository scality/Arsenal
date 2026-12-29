'use strict';

const Extension = require('./Extension').default;

import { FilterState, FilterReturnValue } from './delimiter';

const Version = require('../../versioning/Version').Version;
const VSConst = require('../../versioning/constants').VersioningConstants;
const { inc, compareDbKeys, FILTER_END, FILTER_ACCEPT, FILTER_SKIP, SKIP_NONE } = require('./tools');

const VID_SEP = VSConst.VersionId.Separator;
const { DbPrefixes, BucketVersioningKeyFormat } = VSConst;

export const enum DelimiterVersionsFilterStateId {
    NotSkipping = 1,
    SkippingPrefix = 2,
    SkippingVersions = 3,
}

export interface DelimiterVersionsFilterState_NotSkipping extends FilterState {
    id: DelimiterVersionsFilterStateId.NotSkipping;
}

export interface DelimiterVersionsFilterState_SkippingPrefix extends FilterState {
    id: DelimiterVersionsFilterStateId.SkippingPrefix;
    prefix: string;
}

export interface DelimiterVersionsFilterState_SkippingVersions extends FilterState {
    id: DelimiterVersionsFilterStateId.SkippingVersions;
    gt: string;
}

type KeyHandler = (key: string, versionId: string | undefined, value: string) => FilterReturnValue;

type ResultObject = {
    CommonPrefixes: string[];
    Versions: {
        key: string;
        value: string;
        versionId: string;
    }[];
    IsTruncated: boolean;
    Delimiter?: string;
    NextKeyMarker?: string;
    NextVersionIdMarker?: string;
};

type GenMDParamsItem = {
    gt?: string;
    gte?: string;
    lt?: string;
    limit?: number;
};

/**
 * Handle object listing with parameters
 *
 * @prop {String[]} CommonPrefixes     - 'folders' defined by the delimiter
 * @prop {String[]} Contents           - 'files' to list
 * @prop {Boolean} IsTruncated         - truncated listing flag
 * @prop {String|undefined} NextMarker - marker per amazon format
 * @prop {Number} keys                 - count of listed keys
 * @prop {String|undefined} delimiter  - separator per amazon format
 * @prop {String|undefined} prefix     - prefix per amazon format
 * @prop {Number} maxKeys              - number of keys to list
 */
export class DelimiterVersions extends Extension {
    state: FilterState;
    keyHandlers: { [id: number]: KeyHandler };

    constructor(parameters, logger, vFormat) {
        super(parameters, logger);
        // original listing parameters
        this.delimiter = parameters.delimiter;
        this.prefix = parameters.prefix;
        this.maxKeys = parameters.maxKeys || 1000;
        // specific to version listing
        this.keyMarker = parameters.keyMarker;
        this.versionIdMarker = parameters.versionIdMarker;
        // internal state
        this.masterKey = undefined;
        this.masterVersionId = undefined;
        this.nullKey = null;
        this.vFormat = vFormat || BucketVersioningKeyFormat.v0;
        // listing results
        this.CommonPrefixes = [];
        this.Versions = [];
        this.IsTruncated = false;
        this.nextKeyMarker = parameters.keyMarker;
        this.nextVersionIdMarker = undefined;

        this.keyHandlers = {};

        Object.assign(
            this,
            {
                [BucketVersioningKeyFormat.v0]: {
                    genMDParams: this.genMDParamsV0,
                    getObjectKey: this.getObjectKeyV0,
                    skipping: this.skippingV0,
                },
                [BucketVersioningKeyFormat.v1]: {
                    genMDParams: this.genMDParamsV1,
                    getObjectKey: this.getObjectKeyV1,
                    skipping: this.skippingV1,
                },
            }[this.vFormat],
        );

        if (this.vFormat === BucketVersioningKeyFormat.v0) {
            this.setKeyHandler(DelimiterVersionsFilterStateId.NotSkipping, this.keyHandler_NotSkippingV0.bind(this));
        } else {
            this.setKeyHandler(DelimiterVersionsFilterStateId.NotSkipping, this.keyHandler_NotSkippingV1.bind(this));
        }
        this.setKeyHandler(DelimiterVersionsFilterStateId.SkippingPrefix, this.keyHandler_SkippingPrefix.bind(this));

        this.setKeyHandler(
            DelimiterVersionsFilterStateId.SkippingVersions,
            this.keyHandler_SkippingVersions.bind(this),
        );

        if (this.versionIdMarker) {
            this.state = <DelimiterVersionsFilterState_SkippingVersions>{
                id: DelimiterVersionsFilterStateId.SkippingVersions,
                gt: `${this.keyMarker}${VID_SEP}${this.versionIdMarker}`,
            };
        } else {
            this.state = <DelimiterVersionsFilterState_NotSkipping>{
                id: DelimiterVersionsFilterStateId.NotSkipping,
            };
        }
    }

    /**
     * Maximum number of entries a backend cursor may return for this
     * listing, or undefined to leave the cursor unbounded.
     *
     * Bounded lifecycle listings (DelimiterNonCurrent,
     * DelimiterOrphanDeleteMarker) stop themselves once filter() has seen
     * maxScannedLifecycleListingEntries entries, so anything the cursor
     * returns past that point is read off the shard and thrown away. On a
     * bucket whose pages return no results the budget is spent in full on
     * every page, and an unbounded MongoDB cursor fills a 16MB batch each
     * time.
     *
     * filter() counts EVERY entry the cursor delivers -- master keys and
     * version keys alike, in both v0 and v1 -- and returns FILTER_END on the
     * entry after the budget is spent. So the listing consumes at most
     * maxScannedLifecycleListingEntries + 1 entries, and that is the bound.
     *
     * No v0 doubling here. DelimiterCurrent multiplies by 2 on v0 because
     * its counter lives in addContents(), which v0 version keys never reach.
     * This counter lives in filter(), which every entry reaches. Copying
     * that factor would double the bound for nothing.
     *
     * @return {number|undefined} - cursor limit, or undefined for no limit
     */
    _cursorLimit(): number | undefined {
        if (!this.maxScannedLifecycleListingEntries) {
            return undefined;
        }
        // +1 so the listing always meets its own stopping condition before
        // the cursor runs dry: a cursor that ends early is indistinguishable
        // from the end of the keyspace, and would be reported as a complete
        // listing.
        return this.maxScannedLifecycleListingEntries + 1;
    }

    genMDParamsV0() {
        const params: GenMDParamsItem = {};
        if (this.prefix) {
            params.gte = this.prefix;
            params.lt = inc(this.prefix);
        }
        if (this.keyMarker && this.delimiter) {
            const commonPrefix = this.getCommonPrefix(this.keyMarker);
            if (commonPrefix) {
                const afterPrefix = inc(commonPrefix);
                if (!params.gte || compareDbKeys(afterPrefix, params.gte) > 0) {
                    params.gte = afterPrefix;
                }
            }
        }
        if (this.keyMarker && (!params.gte || compareDbKeys(this.keyMarker, params.gte) >= 0)) {
            delete params.gte;
            if (this.versionIdMarker) {
                // start from the beginning of versions so we can
                // check if there's a null key and fetch it
                // (afterwards, we can skip the rest of versions until
                // we reach versionIdMarker)
                params.gte = `${this.keyMarker}${VID_SEP}`;
            } else {
                params.gt = `${this.keyMarker}${inc(VID_SEP)}`;
            }
        }
        const limit = this._cursorLimit();
        if (limit) {
            params.limit = limit;
        }
        return params;
    }

    genMDParamsV1() {
        // return an array of two listing params sets to ask for
        // synchronized listing of M and V ranges
        const v0Params: GenMDParamsItem = this.genMDParamsV0();
        const mParams: GenMDParamsItem = {};
        const vParams: GenMDParamsItem = {};
        if (v0Params.gt) {
            mParams.gt = `${DbPrefixes.Master}${v0Params.gt}`;
            vParams.gt = `${DbPrefixes.Version}${v0Params.gt}`;
        } else if (v0Params.gte) {
            mParams.gte = `${DbPrefixes.Master}${v0Params.gte}`;
            vParams.gte = `${DbPrefixes.Version}${v0Params.gte}`;
        } else {
            mParams.gte = DbPrefixes.Master;
            vParams.gte = DbPrefixes.Version;
        }
        if (v0Params.lt) {
            mParams.lt = `${DbPrefixes.Master}${v0Params.lt}`;
            vParams.lt = `${DbPrefixes.Version}${v0Params.lt}`;
        } else {
            mParams.lt = inc(DbPrefixes.Master);
            vParams.lt = inc(DbPrefixes.Version);
        }
        const limit = this._cursorLimit();
        if (limit) {
            // Each range is served by its own cursor and the two are merged,
            // so either one can supply every entry the listing consumes: a
            // key with a long version history feeds the V range alone, a run
            // of single-version keys feeds the M range alone. Each carries
            // the full bound rather than a share of it.
            mParams.limit = limit;
            vParams.limit = limit;
        }
        return [mParams, vParams];
    }

    /**
     * check if the max keys count has been reached and set the
     * final state of the result if it is the case
     * @return {Boolean} - indicates if the iteration has to stop
     */
    _reachedMaxKeys(): boolean {
        if (this.keys >= this.maxKeys) {
            // In cases of maxKeys <= 0 -> IsTruncated = false
            this.IsTruncated = this.maxKeys > 0;
            return true;
        }
        return false;
    }

    /**
     * Used to synchronize listing of M and V prefixes by object key
     *
     * @param {object} masterObj object listed from first range
     * returned by genMDParamsV1() (the master keys range)
     * @param {object} versionObj object listed from second range
     * returned by genMDParamsV1() (the version keys range)
     * @return {number} comparison result:
     *   * -1 if master key < version key
     *   * 1 if master key > version key
     */
    compareObjects(masterObj, versionObj) {
        const masterKey = masterObj.key.slice(DbPrefixes.Master.length);
        const versionKey = versionObj.key.slice(DbPrefixes.Version.length);
        return compareDbKeys(masterKey, versionKey) < 0 ? -1 : 1;
    }

    /**
     * Parse a listing key into its nonversioned key and version ID components
     *
     * @param {string} key - full listing key
     * @return {object} obj
     * @return {string} obj.key - nonversioned part of key
     * @return {string} [obj.versionId] - version ID in the key
     */
    parseKey(fullKey: string): { key: string; versionId?: string } {
        const versionIdIndex = fullKey.indexOf(VID_SEP);
        if (versionIdIndex === -1) {
            return { key: fullKey };
        }
        const nonversionedKey: string = fullKey.slice(0, versionIdIndex);
        const versionId: string = fullKey.slice(versionIdIndex + 1);
        return { key: nonversionedKey, versionId };
    }

    /**
     * Include a key in the listing output, in the Versions or CommonPrefix result
     *
     * @param {string} key - key (without version ID)
     * @param {string} versionId - version ID
     * @param {string} value - metadata value
     * @return {undefined}
     */
    addKey(key: string, versionId: string, value: string) {
        // add the subprefix to the common prefixes if the key has the delimiter
        const commonPrefix = this.getCommonPrefix(key);
        if (commonPrefix) {
            this.addCommonPrefix(commonPrefix);
            // transition into SkippingPrefix state to skip all following keys
            // while they start with the same prefix
            this.setState(<DelimiterVersionsFilterState_SkippingPrefix>{
                id: DelimiterVersionsFilterStateId.SkippingPrefix,
                prefix: commonPrefix,
            });
        } else {
            this.addVersion(key, versionId, value);
        }
    }

    /**
     *  Add a (key, versionId, value) tuple to the listing.
     *  Set the NextMarker to the current key
     *  Increment the keys counter
     *  @param {String} key         - The key to add
     *  @param {String} versionId   - versionId
     *  @param {String} value       - The value of the key
     *  @return {undefined}
     */
    addVersion(key: string, versionId: string, value: string) {
        this.Versions.push({
            key,
            versionId,
            value: this.trimMetadata(value),
        });
        this.nextKeyMarker = key;
        this.nextVersionIdMarker = versionId;
        ++this.keys;
    }

    getCommonPrefix(key: string): string | undefined {
        if (!this.delimiter) {
            return undefined;
        }
        const baseIndex = this.prefix ? this.prefix.length : 0;
        const delimiterIndex = key.indexOf(this.delimiter, baseIndex);
        if (delimiterIndex === -1) {
            return undefined;
        }
        return key.substring(0, delimiterIndex + this.delimiter.length);
    }

    /**
     * Add a Common Prefix in the list
     * @param {String} commonPrefix   - common prefix to add
     * @return {undefined}
     */
    addCommonPrefix(commonPrefix: string): void {
        // add the new prefix to the list
        this.CommonPrefixes.push(commonPrefix);
        ++this.keys;
        this.nextKeyMarker = commonPrefix;
        this.nextVersionIdMarker = undefined;
    }

    /**
     * Cache the current null key, to save it for outputting it later at
     * the correct position
     *
     * @param {String} key        - nonversioned key of the null key
     * @param {String} versionId  - real version ID of the null key
     * @param {String} value      - value of the null key
     * @return {undefined}
     */
    cacheNullKey(key: string, versionId: string, value: string): void {
        this.nullKey = { key, versionId, value };
    }

    getObjectKeyV0(obj: { key: string }): string {
        return obj.key;
    }

    getObjectKeyV1(obj: { key: string }): string {
        return obj.key.slice(DbPrefixes.Master.length);
    }

    /**
     *  Filter to apply on each iteration, based on:
     *  - prefix
     *  - delimiter
     *  - maxKeys
     *  The marker is being handled directly by levelDB
     *  @param {Object} obj       - The key and value of the element
     *  @param {String} obj.key   - The key of the element
     *  @param {String} obj.value - The value of the element
     *  @return {number}          - indicates if iteration should continue
     */
    filter(obj: { key: string; value: string }): FilterReturnValue {
        const key = this.getObjectKey(obj);
        const value = obj.value;

        const { key: nonversionedKey, versionId: keyVersionId } = this.parseKey(key);
        if (this.nullKey) {
            if (this.nullKey.key !== nonversionedKey || this.nullKey.versionId < <string>keyVersionId) {
                const ret = this.handleKey(this.nullKey.key, this.nullKey.versionId, this.nullKey.value);
                this.nullKey = null;
                // If the cached null key did not fit in the results, the
                // listing is complete: return immediately instead of
                // carrying on scanning keys that cannot be returned
                // anymore. Other return values only qualify the cached
                // null key, so they are discarded: the current key is
                // evaluated on its own below, taking into account any
                // state change triggered by the above call.
                if (ret === FILTER_END) {
                    return FILTER_END;
                }
            }
        }
        if (keyVersionId === '') {
            // null key
            this.cacheNullKey(nonversionedKey, Version.from(value).getVersionId(), value);
            if (this.state.id === DelimiterVersionsFilterStateId.SkippingVersions) {
                return FILTER_SKIP;
            }
            return FILTER_ACCEPT;
        }
        return this.handleKey(nonversionedKey, keyVersionId, value);
    }

    setState(state: FilterState): void {
        this.state = state;
    }

    setKeyHandler(stateId: number, keyHandler: KeyHandler): void {
        this.keyHandlers[stateId] = keyHandler;
    }

    handleKey(key: string, versionId: string | undefined, value: string): FilterReturnValue {
        return this.keyHandlers[this.state.id](key, versionId, value);
    }

    /**
     * Hook called when a PHD master key is scanned. The default behavior
     * is to accept and skip it without any effect on the listing state.
     *
     * Bounded lifecycle listings (DelimiterOrphanDeleteMarker,
     * DelimiterNonCurrent) override this hook to record the PHD key as
     * the resume position: without it, a contiguous run of dangling PHD
     * masters longer than maxScannedLifecycleListingEntries exhausts the
     * scan budget without ever advancing the marker, so the truncated
     * listing carries no resume position and the next one restarts from
     * scratch, forever.
     *
     * Only the key is passed. A master key embeds no version ID, and the PHD
     * placeholder value is internal to metadata, so neither tells a listing
     * anything it can use.
     *
     * @param {string} key - master key holding the PHD placeholder
     * @return {number} - filter return value
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- no-op default
    handlePHDMaster(key: string): FilterReturnValue {
        return FILTER_ACCEPT;
    }

    keyHandler_NotSkippingV0(key: string, versionId: string | undefined, value: string): FilterReturnValue {
        if (key.startsWith(DbPrefixes.Replay)) {
            // skip internal replay prefix entirely
            this.setState(<DelimiterVersionsFilterState_SkippingPrefix>{
                id: DelimiterVersionsFilterStateId.SkippingPrefix,
                prefix: DbPrefixes.Replay,
            });
            return FILTER_SKIP;
        }
        if (Version.isPHD(value)) {
            return this.handlePHDMaster(key);
        }
        return this.filter_onNewKey(key, versionId, value);
    }

    keyHandler_NotSkippingV1(key: string, versionId: string | undefined, value: string): FilterReturnValue {
        // NOTE: this check on PHD is only useful for Artesca, S3C
        // does not use PHDs in V1 format
        if (Version.isPHD(value)) {
            return this.handlePHDMaster(key);
        }
        return this.filter_onNewKey(key, versionId, value);
    }

    filter_onNewKey(key: string, versionId: string | undefined, value: string): FilterReturnValue {
        if (this._reachedMaxKeys()) {
            return FILTER_END;
        }
        if (versionId === undefined) {
            this.masterKey = key;
            this.masterVersionId = Version.from(value).getVersionId() || 'null';
            this.addKey(this.masterKey, this.masterVersionId, value);
        } else {
            if (this.masterKey === key && this.masterVersionId === versionId) {
                // do not add a version key if it is the master version
                return FILTER_ACCEPT;
            }
            this.addKey(key, versionId, value);
        }
        return FILTER_ACCEPT;
    }

    keyHandler_SkippingPrefix(key: string, versionId: string | undefined, value: string): FilterReturnValue {
        const { prefix } = <DelimiterVersionsFilterState_SkippingPrefix>this.state;
        if (key.startsWith(prefix)) {
            return FILTER_SKIP;
        }
        this.setState(<DelimiterVersionsFilterState_NotSkipping>{
            id: DelimiterVersionsFilterStateId.NotSkipping,
        });
        return this.handleKey(key, versionId, value);
    }

    keyHandler_SkippingVersions(key: string, versionId: string | undefined, value: string): FilterReturnValue {
        if (key === this.keyMarker) {
            // since the nonversioned key equals the marker, there is
            // necessarily a versionId in this key
            const _versionId = <string>versionId;
            if (_versionId < this.versionIdMarker) {
                // skip all versions until marker
                return FILTER_SKIP;
            }
            if (_versionId === this.versionIdMarker) {
                // nothing left to skip, so return ACCEPT, but don't add this version
                return FILTER_ACCEPT;
            }
        }
        this.setState(<DelimiterVersionsFilterState_NotSkipping>{
            id: DelimiterVersionsFilterStateId.NotSkipping,
        });
        return this.handleKey(key, versionId, value);
    }

    skippingBase(): string | undefined {
        switch (this.state.id) {
            case DelimiterVersionsFilterStateId.SkippingPrefix: {
                const { prefix } = <DelimiterVersionsFilterState_SkippingPrefix>this.state;
                return inc(prefix);
            }

            case DelimiterVersionsFilterStateId.SkippingVersions: {
                const { gt } = <DelimiterVersionsFilterState_SkippingVersions>this.state;
                // the contract of skipping() is to return the first key
                // that can be skipped to, so adding a null byte to skip
                // over the existing versioned key set in 'gt'
                return `${gt}\0`;
            }

            default:
                return SKIP_NONE;
        }
    }

    skippingV0() {
        return this.skippingBase();
    }

    skippingV1() {
        const skipTo = this.skippingBase();
        if (skipTo === SKIP_NONE) {
            return SKIP_NONE;
        }
        // skip to the same object key in both M and V range listings
        return [`${DbPrefixes.Master}${skipTo}`, `${DbPrefixes.Version}${skipTo}`];
    }

    /**
     *  Return an object containing all mandatory fields to use once the
     *  iteration is done, doesn't show a NextMarker field if the output
     *  isn't truncated
     *  @return {Object} - following amazon format
     */
    result() {
        // Add the last null key if still in cache (when it is the
        // last version of the last key)
        //
        // NOTE: _reachedMaxKeys sets IsTruncated to true when it
        // returns true. Here we want this because either:
        //
        // - we did not reach the max keys yet so the result is not
        // - truncated, and there is still room for the null key in
        // - the results
        //
        // - OR we reached it already while having to process a new
        //   key (so the result is truncated even without the null key)
        //
        // - OR we are *just* below the limit but the null key to add
        //   does not fit, so we know the result is now truncated
        //   because there remains the null key to be output.
        //
        if (this.nullKey) {
            this.handleKey(this.nullKey.key, this.nullKey.versionId, this.nullKey.value);
        }
        const result: ResultObject = {
            CommonPrefixes: this.CommonPrefixes,
            Versions: this.Versions,
            IsTruncated: this.IsTruncated,
        };
        if (this.delimiter) {
            result.Delimiter = this.delimiter;
        }
        if (this.IsTruncated) {
            result.NextKeyMarker = this.nextKeyMarker;
            if (this.nextVersionIdMarker) {
                result.NextVersionIdMarker = this.nextVersionIdMarker;
            }
        }
        return result;
    }
}

module.exports = { DelimiterVersions };
