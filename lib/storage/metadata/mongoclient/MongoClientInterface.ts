/*
 * we assume good default setting of write concern is good for all
 * bulk writes. Note that bulk writes are not transactions but ordered
 * writes. They may fail in between. To some extend those situations
 * may generate orphans but not alter the proper conduct of operations
 * (what he user wants and what we acknowledge to the user).
 *
 * Orphan situations may be recovered by the Lifecycle.
 *
 * We use proper atomic operations when needed.
 */
import async from 'async';

import * as constants from '../../../constants';
import * as werelogs from 'werelogs';

import { ErrorLike, reshapeExceptionError } from '../../../errorUtils';
import errors, { ArsenalError, errorInstances } from '../../../errors';
import BucketInfo, { BucketMetadata, Capabilities } from '../../../models/BucketInfo';
import { ObjectMDData } from '../../../models/ObjectMD';
import { getActiveTraceContext, stampActiveTraceContext } from '../captureTraceContext';
import * as jsutil from '../../../jsutil';
import { ArsenalCallback, NestedOmit } from '../../../types';

import {
    MongoClient,
    Long,
    Db,
    MongoClientOptions,
    ReadPreferenceMode,
    WithId,
    Filter,
    Collection,
    AnyBulkWriteOperation,
    ClientBulkWriteModel,
    UpdateFilter,
    MongoServerError,
    MongoBulkWriteError,
    WriteError,
    Document as MongoDocument,
} from 'mongodb';
import { v4 as uuidv4 } from 'uuid';

import { generateVersionId } from '../../../versioning/VersionID';
import * as listAlgos from '../../../algos/list/exportAlgos';
import LRUCache from '../../../algos/cache/LRUCache';

import MongoReadStream from './readStream';
import * as MongoUtils from './utils';
import Skip from '../../../algos/list/skip';
import MergeStream from '../../../algos/stream/MergeStream';
import { Transform } from 'stream';
import { Version } from '../../../versioning/Version';

import { formatMasterKey, formatVersionKey } from './utils';
import { VeeamCapacityInfo } from '../../../models/Veeam';
import { BucketVersioningFormat } from '../../../versioning/constants';

const VID_NONE = '';

const USERSBUCKET = '__usersbucket';
const METASTORE = '__metastore';
const INFOSTORE = '__infostore';
const __UUID = 'uuid';
const PENSIEVE = 'PENSIEVE';
const __COUNT_ITEMS = 'countitems';
const ASYNC_REPAIR_TIMEOUT = 15000;
const MONGODB_DUPLICATE_KEY_ERROR = 11000;

const MONGO_CONNECT_TIMEOUT_MS = process.env.MONGO_CONNECT_TIMEOUT_MS;
const MONGO_SOCKET_TIMEOUT_MS = process.env.MONGO_SOCKET_TIMEOUT_MS;
const MONGO_POOL_SIZE = process.env.MONGO_POOL_SIZE;
// MongoDB default
const CONNECT_TIMEOUT_MS = MONGO_CONNECT_TIMEOUT_MS ? Number.parseInt(MONGO_CONNECT_TIMEOUT_MS, 10) : 5000;
const SOCKET_TIMEOUT_MS = MONGO_SOCKET_TIMEOUT_MS ? Number.parseInt(MONGO_SOCKET_TIMEOUT_MS, 10) : 360000;
const CONCURRENT_CURSORS = process.env.CONCURRENT_CURSORS ? Number.parseInt(process.env.CONCURRENT_CURSORS, 10) : 10;

const initialInstanceID = process.env.INITIAL_INSTANCE_ID;

const BUCKET_VERSIONS = require('../../../versioning/constants').VersioningConstants.BucketVersioningKeyFormat;
const DEFAULT_BUCKET_KEY_FORMAT = [<string>BUCKET_VERSIONS.v0, <string>BUCKET_VERSIONS.v1].includes(
    process.env.DEFAULT_BUCKET_KEY_FORMAT!,
)
    ? <BucketVersioningFormat>process.env.DEFAULT_BUCKET_KEY_FORMAT
    : BUCKET_VERSIONS.v1;

const DB_PREFIXES = require('../../../versioning/constants').VersioningConstants.DbPrefixes;

function inc(str) {
    return str ? str.slice(0, str.length - 1) + String.fromCharCode(str.charCodeAt(str.length - 1) + 1) : str;
}

/**
 * The users bucket, PENSIEVE and the MPU shadow buckets are always created
 * with the v0 key format, so their format is known from their name alone.
 */
function getBucketVFormatFromName(bucketName: string): BucketVersioningFormat | undefined {
    if (
        bucketName === constants.usersBucket ||
        bucketName === PENSIEVE ||
        bucketName.startsWith(constants.mpuBucketPrefix)
    ) {
        return BUCKET_VERSIONS.v0;
    }
    return undefined;
}

// filtering out objects flagged for deletion
const NOT_DELETED_FILTER = {
    $or: [{ 'value.deleted': { $exists: false } }, { 'value.deleted': { $eq: false } }],
};

/**
 * Keys to read the latest version of an object from: its master, and the
 * exclusive (lo, hi) bounds of its versions.
 */
function latestVersionKeys(objName: string, vFormat: string) {
    const master = formatMasterKey(objName, vFormat);
    // version id is added at the end of the key so giving it an empty
    // string gives us the first key in the range
    const versionKey = formatVersionKey(objName, VID_NONE, vFormat);
    return {
        master,
        // v0 keeps the master in the same range as the versions, so it is the
        // bound to start from
        lo: vFormat === BUCKET_VERSIONS.v0 ? master : versionKey,
        hi: inc(versionKey),
    };
}

/**
 * Builds the write marking an object as deleted: it rewrites the whole `value`
 * server-side, so that the oplog event carries the object metadata (delete
 * events carry none) without a client-side read.
 *
 * Only an object not already marked matches, so of several concurrent requests
 * exactly one wins; `token` identifies it, and only the operation carrying that
 * token may then delete or replace the object.
 *
 * @param namespace collection the object lives in, as `<database>.<collection>`
 * @param key object key
 * @param filter additional query filters
 * @param token unique marker of this request
 * @param originOp origin operation to report to oplog consumers
 * @param traceContext trace context of the request
 * @return bulkWrite operation
 */
function markObjectDeletedOperation(
    namespace: string,
    key: string,
    filter: UpdateFilter<ObjectMetastoreDocument>,
    token: string,
    originOp: string,
    traceContext: ObjectMDData['traceContext'],
): ClientBulkWriteModel<ObjectNamespaces> {
    return {
        name: 'updateOne',
        namespace,
        filter: {
            '_id': key,
            'value.deleted': { $in: [null, false] },
            ...filter,
        },
        update: [
            {
                // locations are the bulk of a multipart object and no consumer of the
                // event reads them; a stored trace context belongs to an earlier request
                $unset: ['value.location', 'value.traceContext'],
            },
            {
                $set: {
                    value: {
                        $mergeObjects: [
                            // `deleted` set first so that mongo does not reduce the write
                            // to a diff, which would drop the unmodified fields — i.e. the
                            // whole metadata — from the oplog entry
                            { deleted: token },
                            '$value',
                            // repeated, as the stored value may carry `deleted: false`
                            { deleted: token, originOp, ...(traceContext ? { traceContext } : {}) },
                        ],
                    },
                },
            },
        ],
        upsert: false,
    };
}

/**
 * Builds the BucketInfo out of a metastore document: quota and Veeam capacity
 * are stored as Long, and have to be converted back to strings.
 */
function bucketInfoFromMetastoreDoc(doc: BucketMetastoreDocument): BucketInfo {
    const bucketMetadata = {
        ...doc.value,
        quotaMax: doc.value.quotaMax?.toString() || '0',
        capabilities: {
            ...doc.value.capabilities,
            VeeamSOSApi: doc.value.capabilities?.VeeamSOSApi && {
                ...doc.value.capabilities.VeeamSOSApi,
                // Long values are automatically serialized to strings
                CapacityInfo:
                    doc.value.capabilities.VeeamSOSApi.CapacityInfo &&
                    VeeamCapacityInfo.serialize(doc.value.capabilities.VeeamSOSApi.CapacityInfo),
            },
        },
    };
    return BucketInfo.fromJson(bucketMetadata);
}

export type MongoDBClientInterfaceParameters = {
    replicaSetHosts: string;
    writeConcern: string;
    replicaSet: string;
    readPreference: ReadPreferenceMode;
    path: string;
    database: string;
    logger: werelogs.Logger;
    instanceId: string;
    replicationGroupId: string;
    authCredentials: MongoUtils.AuthCredentials;
    isLocationTransient: Function;
    shardCollections: boolean;
    locations?: Record<string, { isCRR?: boolean }>;
};

export type BucketMetadataMongoDB = Omit<Omit<BucketMetadata, 'quotaMax'>, 'capabilities'> & {
    // Old buckets might not have a quotaMax
    quotaMax?: Long;
    capabilities?: NestedOmit<Capabilities, 'VeeamSOSApi.CapacityInfo'> & {
        VeeamSOSApi?: {
            CapacityInfo?: {
                Capacity: Long;
                Available: Long;
                Used: Long;
                LastModified?: string;
            };
        };
    };
};

export interface BucketMetastoreDocument extends Document {
    _id: string;
    value: BucketMetadataMongoDB;
    vFormat?: BucketVersioningFormat;
}

export interface ObjectMetastoreDocument extends Document {
    _id: string;
    value: ObjectMDData;
}

export type ObjectNamespaces = Record<string, ObjectMetastoreDocument>;

export type ObjectMDOperationParams = {
    vFormat: string;
    versionId: string;
    repairMaster: boolean;
    versioning: boolean;
    needOplogUpdate: boolean;
    originOp: string;
    conditions: any;
    hideNonLocalizedVersions?: boolean;
};

export type InternalListObjectParams = {
    mainStreamParams: {
        gte: string;
    };
    secondaryStreamParams?: {
        gte: string;
    };
    mongifiedSearch?: object;
    listingType?: string;
    start?: undefined;
    gt?: undefined;
    hideNonLocalizedVersions?: boolean;
};

export interface UsedCapacityMetrics {
    current: Long | number;
    nonCurrent: Long | number;
    _currentCold: Long | number;
    _nonCurrentCold: Long | number;
    _currentRestored: Long | number;
    _currentRestoring: Long | number;
    _nonCurrentRestored: Long | number;
    _nonCurrentRestoring: Long | number;
    _incompleteMPUParts: Long | number;
    // present on per-location and inflight-tagged bucket entries
    _inflightsPreScan?: Long | number;
}

export interface ObjectCountMetrics {
    current: Long | number;
    nonCurrent: Long | number;
    deleteMarker: Long | number;
    _currentCold: Long | number;
    _nonCurrentCold: Long | number;
    _currentRestored: Long | number;
    _currentRestoring: Long | number;
    _nonCurrentRestored: Long | number;
    _nonCurrentRestoring: Long | number;
    _incompleteMPUUploads: Long | number;
}

export interface InfostoreDocument extends Document {
    _id: string | 'uuid';
    value?: string | ObjectMDStats;
    measuredOn?: string;
    objectCount?: ObjectCountMetrics;
    usedCapacity?: UsedCapacityMetrics;
    locations: {
        [key: string]: {
            usedCapacity: UsedCapacityMetrics;
            objectCount: ObjectCountMetrics;
        };
    };
}

// Canonical zero-value capacity/count metrics for an empty bucket, matching the
// structure downstream metric readers expect.
const emptyBucketCapacityMetrics: { usedCapacity: UsedCapacityMetrics; objectCount: ObjectCountMetrics } = {
    usedCapacity: {
        current: 0,
        nonCurrent: 0,
        _currentCold: 0,
        _nonCurrentCold: 0,
        _currentRestored: 0,
        _currentRestoring: 0,
        _nonCurrentRestored: 0,
        _nonCurrentRestoring: 0,
        _incompleteMPUParts: 0,
    },
    objectCount: {
        current: 0,
        nonCurrent: 0,
        deleteMarker: 0,
        _currentCold: 0,
        _nonCurrentCold: 0,
        _currentRestored: 0,
        _currentRestoring: 0,
        _nonCurrentRestored: 0,
        _nonCurrentRestoring: 0,
        _incompleteMPUUploads: 0,
    },
};

export type ObjectMDStats = {
    versions: number;
    objects: any;
    dataManaged: {
        total: {
            curr: number;
            prev: number;
        };
        byLocation?: {};
    };
    bucketList?: {
        name: string;
        location: string | null;
        isVersioned: boolean;
        ownerCanonicalId: string;
        ingestion: boolean;
    }[];
    locations?: any;
    buckets?: number;
    bucketWithQuotaCount?: number;
    stalled: number;
};

/**
 * @constructor
 *
 * @param {MongoDBClientInterfaceParameters} params - constructor params
 */
class MongoClientInterface {
    private mongoUrl: string;
    private logger: werelogs.Logger;
    // only set once setup() connected; every caller goes through the API, which
    // cannot be reached before that
    private client!: MongoClient;
    private db: Db | null;
    private path: string;
    private instanceId: string;
    private replicationGroupId: string;
    private database: string;
    private isLocationTransient: Function;
    private nonLocalizedQuery: Filter<ObjectMetastoreDocument> | null;
    private nonLocalizedLocations: Set<string>;
    private shardCollections: boolean;
    private concurrentCursors: number;
    private bucketVFormatCache: LRUCache;
    private readonly defaultBucketKeyFormat: BucketVersioningFormat;
    private cacheHit: number;
    private cacheMiss: number;
    private cacheHitMissLoggerInterval: NodeJS.Timer | null;
    private adminDb: Db | null;

    private isConnected = false;

    readonly supportsHideNonLocalizedVersions = true;

    constructor(params: MongoDBClientInterfaceParameters) {
        const {
            replicaSetHosts,
            writeConcern,
            replicaSet,
            readPreference,
            path,
            database,
            logger,
            instanceId,
            replicationGroupId,
            authCredentials,
            isLocationTransient,
            shardCollections,
            locations,
        } = params;
        const cred = MongoUtils.credPrefix(authCredentials);
        this.mongoUrl = `mongodb://${cred}${replicaSetHosts}/?w=${writeConcern}&readPreference=${readPreference}`;

        if (!shardCollections) {
            this.mongoUrl += `&replicaSet=${replicaSet}`;
        }

        this.db = null;
        this.adminDb = null;
        this.logger = logger;
        this.path = path;
        this.instanceId = instanceId;
        this.replicationGroupId = replicationGroupId;
        this.database = database;
        this.isLocationTransient = isLocationTransient;
        const nonLocalizedLocations = Object.entries(locations ?? {})
            .filter(([, location]) => location?.isCRR)
            .map(([name]) => name);
        this.nonLocalizedLocations = new Set(nonLocalizedLocations);
        this.nonLocalizedQuery = nonLocalizedLocations.length
            ? { 'value.dataStoreName': { $nin: nonLocalizedLocations } }
            : null;
        this.shardCollections = shardCollections;

        this.concurrentCursors = CONCURRENT_CURSORS;

        this.bucketVFormatCache = new LRUCache(constants.maxCachedBuckets);
        this.defaultBucketKeyFormat = DEFAULT_BUCKET_KEY_FORMAT;

        this.cacheHit = 0;
        this.cacheMiss = 0;
        this.cacheHitMissLoggerInterval = null;
    }

    setup(cb: Function) {
        // FIXME: constructors shall not have side effect so there
        // should be an async_init(cb) method in the wrapper to
        // initialize this backend
        if (
            (MONGO_CONNECT_TIMEOUT_MS && Number.isNaN(MONGO_CONNECT_TIMEOUT_MS)) ||
            (MONGO_SOCKET_TIMEOUT_MS && Number.isNaN(MONGO_SOCKET_TIMEOUT_MS))
        ) {
            this.logger.error('MongoDB connect and socket timeouts must be a number. Using default value(s).');
        }
        const connectTimeoutMS = CONNECT_TIMEOUT_MS;
        const socketTimeoutMS = SOCKET_TIMEOUT_MS;
        const options: MongoClientOptions = {
            connectTimeoutMS,
            socketTimeoutMS,
        };
        if (MONGO_POOL_SIZE && !Number.isNaN(MONGO_POOL_SIZE)) {
            options.minPoolSize = Number.parseInt(MONGO_POOL_SIZE, 10);
            options.maxPoolSize = Number.parseInt(MONGO_POOL_SIZE, 10);
        }
        const client = new MongoClient(this.mongoUrl, options);

        return client
            .connect()
            .then(client => {
                this.logger.info('connected to mongodb');
                this.client = client;
                this.isConnected = true;
                this.db = client.db(this.database, {
                    ignoreUndefined: true,
                });
                this.adminDb = client.db('admin');
                // log cache hit/miss every 5min
                this.cacheHitMissLoggerInterval = setInterval(() => {
                    const hitRatio = this.cacheHit / (this.cacheHit + this.cacheMiss) || 0;
                    this.logger.debug('MongoClientInterface: Bucket vFormat cache hit/miss (5min)', {
                        hits: this.cacheHit,
                        misses: this.cacheMiss,
                        hitRatio: hitRatio.toFixed(3),
                    });
                    this.cacheHit = 0;
                    this.cacheMiss = 0;
                }, 300000);

                this.client.on('close', reason => {
                    this.logger.error('disconnected from MongoDB', { reason });
                    this.isConnected = false;
                });
                return this.usersBucketHack(cb);
            })
            .catch(err => {
                this.logger.error('error connecting to mongodb', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    usersBucketHack(cb) {
        /* FIXME: Since the bucket creation API is expecting the
           usersBucket to have attributes, we pre-create the
           usersBucket attributes here (see bucketCreation.js line
           36)*/
        const log = this.logger;
        const usersBucketAttr = new BucketInfo(
            constants.usersBucket,
            'admin',
            'admin',
            new Date().toJSON(),
            BucketInfo.currentModelVersion(),
        );
        return this.createBucket(constants.usersBucket, usersBucketAttr, log, createErr => {
            if (createErr?.is?.BucketAlreadyExists) {
                return cb();
            }
            if (createErr) {
                log.fatal('error writing usersBucket attributes to metastore', { error: createErr });
                throw errors.InternalError;
            }
            return cb();
        });
    }

    close(cb) {
        if (this.client) {
            if (this.cacheHitMissLoggerInterval) {
                clearInterval(this.cacheHitMissLoggerInterval as NodeJS.Timeout);
            }
            return this.client
                .close(true)
                .then(() => cb())
                .catch(() => cb());
        }
        return cb();
    }

    /* mongo has a problem with .. in collection names */
    getCollectionName(name: string): string {
        return name === constants.usersBucket ? USERSBUCKET : name;
    }

    getCollection<T extends Document>(name): Collection<T> {
        return this.db!.collection<T>(this.getCollectionName(name));
    }

    /**
     * Creates a bucket with the provided metadata
     * @param {string} bucketName bucket name
     * @param {Object} bucketMD bucket metadata
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    createBucket(bucketName: string, bucketMD: BucketInfo, log: werelogs.Logger, cb: ArsenalCallback<void>) {
        // FIXME: there should be a version of BucketInfo.serialize()
        // that does not JSON.stringify()
        const newBucketMD = (
            bucketMD instanceof BucketInfo ? bucketMD : BucketInfo.fromObj(bucketMD)
        ).makeSerializable();
        const m = this.getCollection<BucketMetastoreDocument>(METASTORE);

        const vFormat = getBucketVFormatFromName(bucketName) || this.defaultBucketKeyFormat;

        const payload = {
            $setOnInsert: {
                _id: bucketName,
                value: {
                    ...newBucketMD,
                    quotaMax: new Long(newBucketMD.quotaMax || '0'),
                    capabilities: newBucketMD.capabilities && {
                        ...newBucketMD.capabilities,
                        VeeamSOSApi: newBucketMD.capabilities.VeeamSOSApi && {
                            ...newBucketMD.capabilities.VeeamSOSApi,
                            CapacityInfo: newBucketMD.capabilities.VeeamSOSApi.CapacityInfo && {
                                Capacity: new Long(newBucketMD.capabilities.VeeamSOSApi.CapacityInfo.Capacity || '0'),
                                Available: new Long(newBucketMD.capabilities.VeeamSOSApi.CapacityInfo.Available || '0'),
                                Used: new Long(newBucketMD.capabilities.VeeamSOSApi.CapacityInfo.Used || '0'),
                                LastModified: (newBucketMD.capabilities.VeeamSOSApi.CapacityInfo as any).LastModified,
                            },
                        },
                    },
                },
                vFormat,
            },
        };

        // we don't have to test bucket existence here as it is done
        // on the upper layers
        return m
            .updateOne(
                {
                    _id: bucketName,
                },
                payload,
                {
                    upsert: true,
                },
            )
            .then(result => {
                if (result.matchedCount === 0 && result.modifiedCount === 0 && result.upsertedCount === 0) {
                    log.debug('createBucket: failed to create bucket', { bucketName, result });
                    throw errors.InternalError;
                }
                if (result.matchedCount > 0 && result.upsertedCount === 0) {
                    log.debug('createBucket: bucket already exists in metastore', { bucketName, result });
                    throw errors.BucketAlreadyExists;
                }
                // caching bucket vFormat
                this.bucketVFormatCache.add(bucketName, vFormat);
                // NOTE: We do not need to create a collection for
                // "constants.usersBucket" and "PENSIEVE" since it has already
                // been created
                if (bucketName !== constants.usersBucket && bucketName !== PENSIEVE) {
                    return this.db!.createCollection(bucketName)
                        .catch(err => {
                            if (err.codeName !== 'NamespaceExists') {
                                log.error('createBucket: error creating collection', {
                                    bucketName,
                                    error: err.message,
                                });
                                throw errors.InternalError;
                            }
                            // Metastore insert succeeded: an orphaned backing
                            // collection is not a bucket-level duplicate.
                            log.debug('createBucket: collection already exists', { bucketName });
                        })
                        .then(() => {
                            if (!this.shardCollections) {
                                return undefined;
                            }
                            const cmd = {
                                shardCollection: `${this.database}.${bucketName}`,
                                key: { _id: 1 },
                            };
                            return this.adminDb!.command(cmd, {}).catch(err => {
                                if (err.codeName !== 'AlreadyInitialized') {
                                    log.error('createBucket: enabling sharding', { error: err });
                                    throw errors.InternalError;
                                }
                                log.debug('createBucket: collection already sharded', { bucketName });
                                return undefined;
                            });
                        });
                }
                return undefined;
            })
            .then(
                () => cb(null),
                err => {
                    if (err?.is) {
                        return cb(err);
                    }
                    log.error('createBucket: error creating bucket', { error: err.message });
                    return cb(errors.InternalError);
                },
            );
    }

    /**
     * Gets bucket metadata
     * @param {String} bucketName bucket name
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    getBucketAttributes(bucketName: string, log: werelogs.Logger, cb: ArsenalCallback<BucketInfo>) {
        this._getBucketAttributes(bucketName, undefined, log, (err, doc?) => {
            if (err) {
                return cb(err);
            }
            // the key format comes along: cache it for the object operations
            // that usually follow
            this.bucketVFormatCache.add(bucketName, doc!.vFormat || BUCKET_VERSIONS.v0);
            return cb(null, bucketInfoFromMetastoreDoc(doc!));
        });
        return undefined;
    }

    /**
     * Reads the metastore document of a bucket
     * @param {String} bucketName bucket name
     * @param {Object} [projection] fields to read, the whole document by default
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    _getBucketAttributes(
        bucketName: string,
        projection: Record<string, 1> | undefined,
        log: werelogs.Logger,
        cb: ArsenalCallback<BucketMetastoreDocument>,
    ) {
        const m = this.getCollection<BucketMetastoreDocument>(METASTORE);
        m.findOne({ _id: bucketName }, { projection }).then(
            doc => {
                if (!doc) {
                    return cb(errors.NoSuchBucket);
                }
                return cb(null, doc);
            },
            err => {
                log.error('getBucketAttributes: error getting bucket attributes', {
                    bucket: bucketName,
                    error: err.message,
                });
                return cb(errors.InternalError);
            },
        );
        return undefined;
    }

    /**
     * Gets the bucket key format when it is known without querying the
     * metastore, from the bucket name or from the cache, keeping track of the
     * cache hit ratio.
     * @param {String} bucketName bucket name
     * @return {String|undefined} the bucket key format, if known
     */
    getKnownBucketVFormat(bucketName: string): BucketVersioningFormat | undefined {
        const namedVFormat = getBucketVFormatFromName(bucketName);
        if (namedVFormat) {
            return namedVFormat;
        }
        const cachedVFormat = this.bucketVFormatCache.get(bucketName);
        if (cachedVFormat) {
            this.cacheHit++;
            return cachedVFormat;
        }
        this.cacheMiss++;
        return undefined;
    }

    /**
     * Gets the bucket key format
     * @param {String} bucketName bucket name
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    getBucketVFormat(bucketName: string, log: werelogs.Logger, cb: ArsenalCallback<BucketVersioningFormat>) {
        const knownVFormat = this.getKnownBucketVFormat(bucketName);
        if (knownVFormat) {
            return cb(null, knownVFormat);
        }
        return this._getBucketAttributes(bucketName, { vFormat: 1 }, log, (err, doc?) => {
            if (err?.is.NoSuchBucket) {
                return cb(null, BUCKET_VERSIONS.v0);
            }
            if (err) {
                return cb(err);
            }
            const vFormat = doc!.vFormat || BUCKET_VERSIONS.v0;
            this.bucketVFormatCache.add(bucketName, vFormat);
            return cb(null, vFormat);
        });
    }

    /**
     * Builds the aggregation stages looking up an object in the bucket
     * collection, with the key format of the `vFormat` field of the current
     * document. That format is only known from the metastore, so both candidate
     * keys are computed upfront and the pipeline picks the right one, unless the format
     * is already cached.
     *
     * The same join also covers the cases where the master cannot answer (no
     * master yet, PHD master, or a delete marker as the latest version) by
     * taking in the versions of the key: the master sorts before its own
     * versions in both formats, and a placeholder master is left out like a
     * deleted one, so the lowest key left is the answer.
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {object} params params
     * @param {String} params.versionId version of object (optional)
     * @param {String} [knownVFormat] bucket key format, when already cached
     * @return {Object[]} aggregation stages, adding the object to `obj`
     */
    _objectLookupStages(
        bucketName: string,
        objName: string,
        params: ObjectMDOperationParams | null,
        knownVFormat?: BucketVersioningFormat,
    ): MongoDocument[] {
        const [keyV0, keyV1] = params?.versionId
            ? [
                  formatVersionKey(objName, params.versionId, BUCKET_VERSIONS.v0),
                  formatVersionKey(objName, params.versionId, BUCKET_VERSIONS.v1),
              ]
            : [formatMasterKey(objName, BUCKET_VERSIONS.v0), formatMasterKey(objName, BUCKET_VERSIONS.v1)];
        const nonLocalizedFilter = params?.hideNonLocalizedVersions ? this.nonLocalizedQuery : null;
        // $literal, as object keys may start with a $ and would otherwise be
        // read as a field path or a variable
        const byVFormat = (v1: string, v0: string) => ({
            $cond: [{ $eq: ['$vFormat', BUCKET_VERSIONS.v1] }, { $literal: v1 }, { $literal: v0 }],
        });

        if (params?.versionId) {
            // a specific version is answered by its own key alone: there is no
            // latest-version fallback to make
            return [
                { $set: { objKey: byVFormat(keyV1, keyV0) } },
                {
                    $lookup: {
                        from: this.getCollectionName(bucketName),
                        localField: 'objKey',
                        foreignField: '_id',
                        pipeline: [{ $match: { ...NOT_DELETED_FILTER, ...nonLocalizedFilter } }],
                        as: 'obj',
                    },
                },
            ];
        } else if (knownVFormat) {
            // the keys of the known format go in as plain values, which the
            // planner handles much better than the expressions below
            return [
                {
                    $lookup: {
                        from: this.getCollectionName(bucketName),
                        pipeline: [
                            {
                                $match: this.latestVersionFilter(
                                    objName,
                                    knownVFormat,
                                    params?.hideNonLocalizedVersions,
                                ),
                            },
                            { $sort: { _id: 1 } },
                            { $limit: 1 },
                        ],
                        as: 'obj',
                    },
                },
            ];
        } else {
            const v0 = latestVersionKeys(objName, BUCKET_VERSIONS.v0);
            const v1 = latestVersionKeys(objName, BUCKET_VERSIONS.v1);
            // $and only where it is needed: wrapping the whole filter in one
            // measurably slows the join down
            const localizedFilter = !this.nonLocalizedQuery
                ? null
                : params?.hideNonLocalizedVersions
                  ? this.nonLocalizedQuery
                  : // the master is the latest localized version, so it is kept
                    // wherever it lives; the versions behind it are not
                    { $and: [{ $or: [{ $expr: { $eq: ['$_id', '$$m'] } }, this.nonLocalizedQuery] }] };
            return [
                {
                    $lookup: {
                        from: this.getCollectionName(bucketName),
                        let: {
                            m: byVFormat(v1.master, v0.master),
                            lo: byVFormat(v1.lo, v0.lo),
                            hi: byVFormat(v1.hi, v0.hi),
                        },
                        pipeline: [
                            {
                                $match: {
                                    '$expr': {
                                        $or: [
                                            { $eq: ['$_id', '$$m'] },
                                            { $and: [{ $gt: ['$_id', '$$lo'] }, { $lt: ['$_id', '$$hi'] }] },
                                        ],
                                    },
                                    ...NOT_DELETED_FILTER,
                                    // only a master is ever a placeholder
                                    'value.isPHD': { $ne: true },
                                    ...localizedFilter,
                                },
                            },
                            { $sort: { _id: 1 } },
                            { $limit: 1 },
                        ],
                        as: 'obj',
                    },
                },
            ];
        }
    }

    /**
     * Gets the bucket metadata along with the object metadata, in a single
     * aggregation joining the bucket collection to the metastore.
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {object} params params
     * @param {String} params.versionId version of object (optional)
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    getBucketAndObject(
        bucketName: string,
        objName: string,
        params: ObjectMDOperationParams | null,
        log: werelogs.Logger,
        cb: ArsenalCallback<{ bucket: string; obj?: ObjectMDData }>,
    ) {
        const knownVFormat = this.getKnownBucketVFormat(bucketName);
        const m = this.getCollection<BucketMetastoreDocument>(METASTORE);
        m.aggregate<BucketMetastoreDocument & { obj: ObjectMetastoreDocument[] }>([
            { $match: { _id: bucketName } },
            ...this._objectLookupStages(bucketName, objName, params, knownVFormat),
        ])
            .toArray()
            .then(
                docs => {
                    const doc = docs[0];
                    if (!doc) {
                        return cb(errors.NoSuchBucket);
                    }
                    const vFormat = doc.vFormat || BUCKET_VERSIONS.v0;
                    // the metastore read gives us the vFormat for free
                    this.bucketVFormatCache.add(bucketName, vFormat);
                    if (knownVFormat && knownVFormat !== vFormat && !params?.versionId) {
                        // the bucket was recreated with another key format
                        // since it was cached: read again with the right keys
                        return this.getBucketAndObject(bucketName, objName, params, log, cb);
                    }

                    const bucket = bucketInfoFromMetastoreDoc(doc).serialize();
                    const value = doc.obj[0]?.value;
                    if (!value) {
                        return cb(null, { bucket });
                    }
                    MongoUtils.unserialize(value);
                    return cb(null, { bucket, obj: value });
                },
                err => {
                    log.error('getBucketAndObject: error getting bucket and object', {
                        bucket: bucketName,
                        object: objName,
                        error: err.message,
                    });
                    return cb(errors.InternalError);
                },
            );
    }

    putBucketAttributes(bucketName: string, bucketMD: BucketInfo, log: werelogs.Logger, cb: ArsenalCallback<void>) {
        // FIXME: there should be a version of BucketInfo.serialize()
        // that does not JSON.stringify()
        const bucketInfo = BucketInfo.fromObj(bucketMD);
        const bucketMDStr = bucketInfo.serialize();
        const newBucketMD = JSON.parse(bucketMDStr);
        // Quota must be stored as a Long to account for values larger than
        // Number.MAX_SAFE_INTEGER.

        newBucketMD.quotaMax = new Long(newBucketMD.quotaMax || 0);
        const m = this.getCollection<BucketMetastoreDocument>(METASTORE);
        m.updateOne(
            {
                _id: bucketName,
            },
            {
                $set: {
                    _id: bucketName,
                    value: newBucketMD,
                },
            },
            {
                upsert: true,
            },
        )
            .then(result => {
                if (result.matchedCount === 0 && result.modifiedCount === 0 && result.upsertedCount === 0) {
                    log.debug('putBucketAttributes: failed to update bucket', { bucketName });
                    return cb(errors.InternalError);
                }
                return cb(null);
            })
            .catch(err => {
                log.error('putBucketAttributes: error putting bucket attributes', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    /**
     *
     * @param {String} bucketName - name of bucket
     * @param {String} capabilityName - name of capability
     * @param {String} [capabilityField] - name of capability field
     * @param {Object} capability - capability object
     * @param {Sbject} log - logger
     * @param {Function} cb - callback
     * @return {undefined}
     */
    putBucketAttributesCapabilities(
        bucketName: string,
        capabilityName: string,
        capabilityField: string | null,
        capability: { [K in keyof Capabilities]: unknown },
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        const m = this.getCollection<BucketMetastoreDocument>(METASTORE);
        const updateString = capabilityField
            ? `value.capabilities.${capabilityName}.${capabilityField}`
            : `value.capabilities.${capabilityName}`;
        m.updateOne(
            {
                _id: bucketName,
            },
            {
                $set: {
                    _id: bucketName,
                    [updateString]: capability,
                },
            },
            {
                upsert: true,
            },
        )
            .then(result => {
                if (result.matchedCount === 0 && result.modifiedCount === 0 && result.upsertedCount === 0) {
                    log.error('putBucketAttributesCapabilities: failed to update bucket', { bucketName });
                    return cb(errors.InternalError);
                }
                return cb(null);
            })
            .catch(err => {
                log.error('putBucketAttributesCapabilities: error putting bucket attributes', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    /**
     * Delete bucket attributes capability
     * @param {String} bucketName - name of bucket
     * @param {String} capabilityName - name of capability
     * @param {String} [capabilityField] - name of capability field
     * @param {Object} log - logger
     * @param {Function} cb - callback
     * @return {undefined}
     **/
    deleteBucketAttributesCapability(
        bucketName: string,
        capabilityName: string,
        capabilityField: { [K in keyof Capabilities]: unknown },
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        const m = this.getCollection<BucketMetastoreDocument>(METASTORE);
        const updateString = capabilityField
            ? `value.capabilities.${capabilityName}.${capabilityField}`
            : `value.capabilities.${capabilityName}`;
        m.updateOne(
            {
                _id: bucketName,
            },
            {
                $unset: {
                    [updateString]: '',
                },
            },
        )
            .then(result => {
                if (result.matchedCount === 0 && result.modifiedCount === 0) {
                    log.debug('deleteBucketAttributesCapability: bucket not found or capability not present', {
                        bucketName,
                    });
                    return cb(errors.NoSuchBucket);
                }
                return cb(null);
            })
            .catch(err => {
                if (err) {
                    log.error('deleteBucketAttributesCapability: error deleting bucket attributes', {
                        error: err.message,
                    });
                    return cb(errors.InternalError);
                }
                return cb(null);
            });
    }

    /*
     * Delete bucket from metastore
     */
    deleteBucketStep2(bucketName: string, log: werelogs.Logger, cb: ArsenalCallback<void>) {
        const m = this.getCollection<BucketMetastoreDocument>(METASTORE);
        m.findOneAndDelete(
            {
                _id: bucketName,
            },
            {
                includeResultMetadata: true,
            },
        )
            .then(result => {
                if (result.ok !== 1) {
                    log.error('deleteBucketStep2: failed deleting bucket');
                    return cb(errors.InternalError);
                }
                // removing cached bucket metadata
                this.bucketVFormatCache.remove(bucketName);
                return cb(null);
            })
            .catch(err => {
                log.error('deleteBucketStep2: error deleting bucket', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    /*
     * Drop the bucket then process to step 2. Checking
     * the count is already done by the upper layer. We don't need to be
     * atomic because the call is protected by a delete_pending flag
     * in the upper layer.
     * 2 cases here:
     * 1) the collection may not yet exist (or being already dropped
     * by a previous call)
     * 2) the collection may exist.
     */
    deleteBucket(bucketName: string, log: werelogs.Logger, cb: ArsenalCallback<void>) {
        const c = this.getCollection<ObjectMetastoreDocument>(bucketName);
        c.drop({})
            .then(() => {
                this.deleteBucketStep2(bucketName, log, err => {
                    if (err) {
                        return cb(err);
                    }
                    return cb(null);
                });
            })
            .catch(err => {
                if (err.codeName === 'NamespaceNotFound') {
                    return this.deleteBucketStep2(bucketName, log, cb);
                }
                log.error('deleteBucket: error deleting bucket', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    /**
     * Returns the suitable mongo operation to perform
     * depending on the version being put
     * In v1 the master gets deleted instead of being
     * updated like in v0 when the last version is a delete
     * marker
     * @param {Boolean} isDeleteMarker isDeleteMarker tag
     * @param {String} vFormat vFormat of bucket
     * @param {Object} filter filter to get master
     * @param {Object} update value to update master with
     * @param {Boolean} upsert if upserting is needed
     * @return {Object} mongo operation
     */
    updateDeleteMaster(
        isDeleteMarker: boolean,
        vFormat: string,
        filter: any,
        update: any,
        upsert: boolean,
    ): AnyBulkWriteOperation<ObjectMetastoreDocument> {
        // delete master when we are in v1 and the version is a delete
        // marker
        if (isDeleteMarker && vFormat === BUCKET_VERSIONS.v1) {
            return {
                deleteOne: {
                    filter,
                },
            };
        }

        // in v0 or if the version is not a delete marker the master
        // simply gets updated
        return {
            updateOne: {
                filter,
                update,
                upsert,
            },
        };
    }

    /**
     * A version is non-localized when its location points to data living on
     * a different site.
     * @param {Object} objVal object metadata
     * @return {Boolean} true unless the version is non-localized
     */
    isLocalized(objVal: ObjectMDData): boolean {
        return !this.nonLocalizedLocations.has(objVal.dataStoreName);
    }

    /**
     * In this case we generate a versionId and
     * sequentially create the object THEN update the master.
     * Master is deleted when version put is a delete marker
     *
     * It is possible that 2 version creations are inverted
     * in flight so we also check that we update a master only
     * if the version in place is greater that the one we set.
     *
     * We also test the existence of the versionId property
     * to manage the case of an object created before the
     * versioning was enabled.
     * @param {Object} c bucket collection
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} objVal object metadata
     * @param {Object} params params
     * @param {String} params.vFormat object key format
     * @param {Object} log logger
     * @param {Function} cb callback
     * @param {boolean} isRetry is function call a retry
     * @return {undefined}
     */
    putObjectVerCase1(
        c: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        objVal: ObjectMDData,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<string>,
        isRetry?: boolean,
    ) {
        const versionId = generateVersionId(this.instanceId, this.replicationGroupId);
        objVal.versionId = versionId;
        const versionKey = formatVersionKey(objName, versionId, params.vFormat);
        const masterKey = formatMasterKey(objName, params.vFormat);
        // initiating array of operations with version creation
        const ops: AnyBulkWriteOperation<ObjectMetastoreDocument>[] = [
            {
                insertOne: {
                    document: {
                        _id: versionKey,
                        value: objVal,
                    } as ObjectMetastoreDocument,
                },
            },
        ];
        // filter to get master
        const filter = {
            _id: masterKey,
            $or: [{ 'value.versionId': { $exists: false } }, { 'value.versionId': { $gt: objVal.versionId } }],
        };
        // values to update master
        const update = {
            $set: { _id: masterKey, value: objVal },
        };
        // updating or deleting master depending on the last version put
        // in v0 the master gets updated, in v1 the master gets deleted if version is
        // a delete marker or updated otherwise.
        // a master never holds a non-localized version, see Mongoclient.md
        if (this.isLocalized(objVal)) {
            const masterOp = this.updateDeleteMaster(
                objVal.isDeleteMarker || false,
                params.vFormat,
                filter,
                update,
                true,
            );
            ops.push(masterOp);
        }
        c.bulkWrite(ops, {
            ordered: true,
        })
            .then(() => cb(null, `{"versionId": "${versionId}"}`))
            .catch((err: MongoBulkWriteError) => {
                /*
                 * Previously related to https://jira.mongodb.org/browse/SERVER-14322
                 * the issue has been fixed in MongoDB v5.0+.
                 * It happens when we are pushing two versions "at the same time"
                 * and the master one does not exist. In MongoDB, two threads are
                 * trying to create the same key, the master version, and one of
                 * them, the one with the highest versionID (less recent one),
                 * fails.
                 *
                 * The conflict error may still happen if the version IDs generated
                 * are the same (affecting the first operation), or if the master
                 * version is updated concurrently.
                 */
                if (err.code === MONGODB_DUPLICATE_KEY_ERROR) {
                    log.debug('putObjectVerCase1: error putting object version', {
                        code: err.code,
                        error: err.errmsg,
                        isRetry: !!isRetry,
                    });

                    // When entering this catch, we are guaranteed to have at least one
                    // error ("OneOrMore<WriteError"). As the operation os ordered, we
                    // also have one more guarantee: the operation stops at the first error
                    // encountered, and thus won't execute any pending operation.
                    // As a result, checking for the [0] error is enough to know, after checking
                    // its index, what operation failed.
                    const bulkError: WriteError = err.writeErrors[0];
                    // Check index of the operation that failed (0 = version, 1 = master).
                    // A non-localized version writes no master op, so index 1 cannot occur.
                    const isMasterOpError = bulkError.index === 1;

                    // Master operation failed but version succeeded.
                    // This error is expected, it means that two differents version were
                    // put at the same time.
                    if (isMasterOpError) {
                        return cb(null, `{"versionId": "${versionId}"}`);
                    }

                    // If no upserts succeeded and this is not a retry yet, try again with a new version ID
                    if (!isRetry) {
                        log.error('putObjectVerCase1: race condition upserting versionId', {
                            error: err.errmsg,
                        });
                        return process.nextTick(() =>
                            this.putObjectVerCase1(c, bucketName, objName, objVal, params, log, cb, true),
                        );
                    }

                    // Version operation failed twice, reject the operation.
                    log.error('putObjectVerCase1: version operation failed twice', {
                        error: err.errmsg,
                    });
                    return cb(errors.InternalError);
                }

                log.error('putObjectVerCase1: error putting object version', {
                    error: err.errmsg,
                });
                return cb(errors.InternalError);
            });
    }

    /**
     * Case used when versioning has been disabled after objects
     * have been created with versions
     * @param {Object} c bucket collection
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} objVal object metadata
     * @param {Object} params params
     * @param {String} params.vFormat object key format
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    putObjectVerCase2(
        c: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        objVal: ObjectMDData,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<string>,
    ) {
        const versionId = generateVersionId(this.instanceId, this.replicationGroupId);
        objVal.versionId = versionId;
        const masterKey = formatMasterKey(objName, params.vFormat);
        if (!this.isLocalized(objVal)) {
            log.error('putObjectVerCase2: refusing to write a non-localized version as master', {
                bucket: bucketName,
                key: objName,
                dataStoreName: objVal.dataStoreName,
            });
            return cb(errors.InternalError);
        }
        return c
            .updateOne(
                { _id: masterKey },
                { $set: { value: objVal }, $setOnInsert: { _id: masterKey } },
                { upsert: true },
            )
            .then(() => cb(null, `{"versionId": "${objVal.versionId}"}`))
            .catch(err => {
                log.error('putObjectVerCase2: error putting object version', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    /**
     * In this case the caller provides a versionId. This function will
     * check if the object exists then sequentially update the object
     * (or create if doesn't exist) with given versionId THEN the master
     * if the provided versionId matches the one of the master. There
     * is a potential race condition where if two putObjectVerCase3 are
     * occurring at the same time and the master version doesn't exist,
     * then one will upsert and update the master and one will fail with
     * the KeyAlreadyExists error.
     * @param {Object} c bucket collection
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} objVal object metadata
     * @param {Object} params params
     * @param {String} params.vFormat object key format
     * @param {String} params.versionId object version
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    putObjectVerCase3(
        c: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        objVal: ObjectMDData,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<string>,
    ) {
        objVal.versionId = params.versionId;
        const versionKey = formatVersionKey(objName, params.versionId, params.vFormat);
        const masterKey = formatMasterKey(objName, params.vFormat);

        const putObjectEntry = (ops, callback) => {
            c.bulkWrite(ops, {
                ordered: true,
            })
                .then(() => callback(null, `{"versionId": "${objVal.versionId}"}`))
                .catch(err => {
                    if (err.code === MONGODB_DUPLICATE_KEY_ERROR) {
                        // Failed condition turns the version upsert into an insert of an existing
                        // _id (dup-key). index 0 = version op in the ordered bulkWrite, so it's
                        // the version write that failed the condition.
                        if (params.conditions && err.writeErrors?.[0]?.index === 0) {
                            log.info('putObjectVerCase3: version condition not met, rejecting write', {
                                versionKey,
                            });
                            return callback(errors.PreconditionFailed);
                        }
                        // We want duplicate key error logged however in
                        // case of the race condition mentioned above, the
                        // InternalError will allow for automatic retries
                        log.error('putObjectVerCase3:', errors.KeyAlreadyExists);
                        return callback(errors.InternalError);
                    }
                    log.error('putObjectVerCase3: error putting object version', { error: err.message });
                    return callback(errors.NoSuchVersion);
                });
        };

        // a version failing the condition degenerates the upsert into an insert, raising a duplicate key error
        const versionFilter: Record<string, any> = { _id: versionKey };
        if (params.conditions && Object.keys(params.conditions).length > 0) {
            try {
                MongoUtils.translateConditions(0, 'value', versionFilter, params.conditions);
            } catch (err) {
                log.error('putObjectVerCase3: error creating mongodb filter', {
                    error: reshapeExceptionError(err as ErrorLike),
                });
                return cb(errors.InternalError);
            }
        }

        const versionOp: AnyBulkWriteOperation<ObjectMetastoreDocument> = {
            updateOne: {
                filter: versionFilter,
                update: {
                    $set: {
                        _id: versionKey,
                        value: objVal,
                    },
                },
                upsert: true,
            },
        };

        // a master never holds a non-localized version, see Mongoclient.md
        if (!this.isLocalized(objVal)) {
            return putObjectEntry([versionOp], cb);
        }

        return c
            .findOne({ _id: masterKey })
            .then(checkObj => {
                const objUpsert = !checkObj;
                // initiating array of operations with version creation/update
                const ops: AnyBulkWriteOperation<ObjectMetastoreDocument>[] = [versionOp];
                // filter to get master
                const filter = {
                    '_id': masterKey,
                    'value.versionId': objVal.versionId,
                };
                // values to update master
                const update = {
                    $set: { _id: masterKey, value: objVal },
                };

                c.findOne({ _id: versionKey })
                    .then(verObj => {
                        // existing versioned entry update.
                        // if master entry doesn't exist, skip upsert of master
                        if (verObj && !checkObj) {
                            putObjectEntry(ops, cb);
                            return null;
                        }

                        // updating or deleting master depending on the last version put
                        // in v0 the master gets updated, in v1 the master gets deleted if version is
                        // a delete marker or updated otherwise.
                        const masterOp = this.updateDeleteMaster(
                            objVal.isDeleteMarker || false,
                            params.vFormat,
                            filter,
                            update,
                            objUpsert,
                        );
                        ops.push(masterOp);
                        putObjectEntry(ops, cb);
                        return null;
                    })
                    .catch(err => {
                        log.error('putObjectVerCase3: mongoDB error finding object', { err });
                        return cb(errors.InternalError);
                    });
                return null;
            })
            .catch(err => {
                log.error('putObjectVerCase3: mongoDB error finding object', { err });
                return cb(errors.InternalError);
            });
    }

    /**
     * In this case the caller provides a versionId. We assume that
     * objVal already contains the destination versionId. We first
     * update the version if it exists or create it. We then call
     * getLatestVersion() to get the latest localized version, a master
     * never pointing at a non-localized version. We update the
     * master only if the returned version is greater or equal than
     * the stored one. Caveat: this function is not optimized for
     * multiple updates to the same objName, a batch would be more
     * suited to avoid the parallel attempts to update the master.
     * @param {Object} c bucket collection
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} objVal object metadata
     * @param {Object} params params
     * @param {String} params.vFormat object key format
     * @param {String} params.versionId object version
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    putObjectVerCase4(
        c: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        objVal: ObjectMDData,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<string>,
    ) {
        const versionKey = formatVersionKey(objName, params.versionId, params.vFormat);
        const masterKey = formatMasterKey(objName, params.vFormat);
        c.updateOne(
            {
                _id: versionKey,
            },
            {
                $set: {
                    _id: versionKey,
                    value: objVal,
                },
            },
            {
                upsert: true,
            },
        )
            .then(() => {
                // a master never holds a non-localized version, see Mongoclient.md
                if (!this.isLocalized(objVal)) {
                    return cb(null, `{"versionId": "${objVal.versionId}"}`);
                }
                return this.getLatestVersion(c, objName, params.vFormat, log, (err, mstObjVal?) => {
                    if (err?.is.NoSuchKey) {
                        return cb(err);
                    }

                    if (err) {
                        log.error('getLatestVersion: getting latest version', { error: err.message });
                        return cb(err);
                    }

                    MongoUtils.serialize(mstObjVal);
                    const ops: AnyBulkWriteOperation<ObjectMetastoreDocument>[] = [];
                    // filter to get master
                    const filter = {
                        _id: masterKey,
                        $or: [
                            { 'value.versionId': { $exists: false } },
                            // We break the semantic correctness here with
                            // $gte instead of $gt because we do not have
                            // a microVersionId to capture the micro
                            // changes (tags, ACLs, etc). If we do not use
                            // $gte currently the micro changes are not
                            // propagated. We are now totally dependent of
                            // the order of changes (which Backbeat
                            // replication and ingestion can hopefully
                            // ensure), but this would not work e.g. in
                            // the case of an active-active replication.

                            { 'value.versionId': { $gte: mstObjVal!.versionId } },
                        ],
                    };
                    // values to update master
                    const update = {
                        $set: { _id: masterKey, value: mstObjVal },
                    };
                    // updating or deleting master depending on the last version put
                    // in v0 the master gets updated, in v1 the master gets deleted if version is
                    // a delete marker or updated otherwise.
                    const masterOp = this.updateDeleteMaster(
                        mstObjVal!.isDeleteMarker || false,
                        params.vFormat,
                        filter,
                        update,
                        true,
                    );
                    ops.push(masterOp);
                    return c
                        .bulkWrite(ops, {
                            ordered: true,
                        })
                        .then(() => cb(null, `{"versionId": "${objVal.versionId}"}`))
                        .catch(err => {
                            // we accept that the update fails if
                            // condition is not met, meaning that a more
                            // recent master was already in place
                            if (err.code === MONGODB_DUPLICATE_KEY_ERROR) {
                                return cb(null, `{"versionId": "${objVal.versionId}"}`);
                            }
                            log.error('putObjectVerCase4: error upserting master', { error: err.message });
                            return cb(errors.InternalError);
                        });
                });
            })
            .catch(err => {
                log.error('putObjectVerCase4: error upserting object version', { error: err.message });
                return cb(errors.InternalError);
            });
    }
    /**
     * Puts an object into a MongoDB collection.
     * Depending on the parameters, the object is either directly put into the collection
     * or the existing object is marked as deleted and a new object is inserted.
     *
     * @param {Object} collection - The MongoDB collection to put the object into.
     * @param {string} bucketName - The name of the bucket the object belongs to.
     * @param {string} objName - The name of the object.
     * @param {Object} value - The value of the object.
     * @param {Object} params - Additional parameters.
     * @param {string} params.vFormat - object key format.
     * @param {boolean} params.needOplogUpdate - If true, the object is directly put into the collection
     * with updating the operation log.
     * @param {Object} log - The logger to use.
     * @param {Function} cb - The callback function to call when the operation is complete. It is called with an error
     * if there is an issue with the operation.
     * @returns {Promise} A promise that resolves when the operation is complete. The promise is rejected with an error
     * if there is an issue with the operation.
     */
    putObjectNoVer(
        collection: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        value: ObjectMDData,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        if (!this.isLocalized(value)) {
            log.error('putObjectNoVer: refusing to write a non-localized version as master', {
                bucket: bucketName,
                key: objName,
                dataStoreName: value.dataStoreName,
            });
            return cb(errors.InternalError);
        }
        if (params?.needOplogUpdate) {
            return this.putObjectNoVerWithOplogUpdate(collection, bucketName, objName, value, params, log, cb);
        }
        const key = formatMasterKey(objName, params.vFormat);
        const putFilter = { _id: key };
        return collection
            .updateOne(
                putFilter,
                {
                    $set: {
                        _id: key,
                        value,
                    },
                },
                {
                    upsert: true,
                },
            )
            .then(() => cb(null))
            .catch(err => {
                log.error('putObjectNoVer: error putting obect with no versioning', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    /**
     * Updates an object in a MongoDB collection without changing its version.
     * The operation is logged in the oplog.
     *
     * The current object is marked as deleted and the new value written over it,
     * in a single bulkWrite. The object must exist: callers reach this path after
     * reading it, and creating it here would revive one deleted in the meantime,
     * pointing at data that deletion already freed.
     *
     * @param {Object} collection - The MongoDB collection to update the object in.
     * @param {string} bucketName - The name of the bucket the object belongs to.
     * @param {string} objName - The name of the object.
     * @param {Object} value - The new value of the object.
     * @param {Object} params - Additional parameters.
     * @param {string} params.vFormat - object key format
     * @param {string} params.originOp - origin operation
     * @param {Object} log - The logger to use.
     * @param {Function} cb - The callback function to call when the operation is complete.
     * It is called with an error if there is an issue with the operation.
     * @returns {void}
     */
    putObjectNoVerWithOplogUpdate(
        collection: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        value: ObjectMDData,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        const key = formatMasterKey(objName, params.vFormat);
        const token = uuidv4();
        return this.client
            .bulkWrite<ObjectNamespaces>(
                [
                    markObjectDeletedOperation(
                        collection.namespace,
                        key,
                        {},
                        token,
                        params.originOp,
                        getActiveTraceContext(),
                    ),
                    {
                        name: 'updateOne',
                        namespace: collection.namespace,
                        // only the object this call marked
                        filter: { '_id': key, 'value.deleted': token },
                        update: {
                            $set: { _id: key, value },
                        },
                        upsert: false,
                    },
                ],
                { ordered: true },
            )
            .then(result => {
                // both operations are updates, so they match two documents in total
                if (result.matchedCount < 2) {
                    log.error('putObjectNoVerWithOplogUpdate: unable to find target object to update', {
                        bucket: bucketName,
                        object: key,
                    });
                    return cb(errors.InternalError);
                }
                return cb(null);
            })
            .catch(err => {
                log.error('putObjectNoVerWithOplogUpdate: error updating object', {
                    bucket: bucketName,
                    object: key,
                    error: err.message,
                });
                return cb(errors.InternalError);
            });
    }
    /**
     * Returns the putObjectVerCase function to use
     * depending on params
     * @param {Object} params params
     * @return {Function} suitable putObjectVerCase function
     */
    getPutObjectVerStrategy(params: ObjectMDOperationParams): Function {
        if (params.versionId === '') {
            return this.putObjectVerCase2;
        } else if (params.versionId) {
            if (!params.repairMaster) {
                return this.putObjectVerCase3;
            }
            return this.putObjectVerCase4;
        } else if (params.versioning) {
            return this.putObjectVerCase1;
        }
        return this.putObjectNoVer;
    }

    /**
     * puts object metadata in bucket
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} objVal object metadata
     * @param {object} params params
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    putObject(
        bucketName: string,
        objName: string,
        objVal: ObjectMDData,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<string | void>,
    ): void {
        MongoUtils.serialize(objVal);
        stampActiveTraceContext(objVal);
        const c = this.getCollection<ObjectMetastoreDocument>(bucketName);
        const _params = Object.assign({}, params);
        return this.getBucketVFormat(bucketName, log, (err, vFormat?) => {
            if (err) {
                return cb(err);
            }
            if (vFormat) {
                _params.vFormat = vFormat;
            }
            if (params) {
                const putObjectVer = this.getPutObjectVerStrategy(params).bind(this);
                return putObjectVer(c, bucketName, objName, objVal, _params, log, cb);
            }
            return this.putObjectNoVer(c, bucketName, objName, objVal, _params, log, cb);
        });
    }

    /**
     * gets versioned and non versioned object metadata
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {object} params params
     * @param {String} params.versionId version of object (optional)
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    getObject(
        bucketName: string,
        objName: string,
        params: ObjectMDOperationParams | null,
        log: werelogs.Logger,
        cb: ArsenalCallback<ObjectMDData>,
    ) {
        const c = this.getCollection<ObjectMetastoreDocument>(bucketName);
        const vFormat = this.getKnownBucketVFormat(bucketName);
        if (!vFormat) {
            return async.waterfall(
                [
                    async () => {
                        try {
                            // The key format has to be read from the metastore,
                            // the object comes along in the same round trip.
                            // Starting from the bucket name rather than from its
                            // metastore entry, a bucket missing from it is still
                            // read, as v0, like getBucketVFormat() does for writes.
                            const [res] = await this.db!.aggregate<{
                                bucket: unknown[];
                                vFormat?: BucketVersioningFormat;
                                obj: ObjectMetastoreDocument[];
                            }>([
                                { $documents: [{ _id: { $literal: bucketName } }] },
                                {
                                    $lookup: {
                                        from: METASTORE,
                                        localField: '_id',
                                        foreignField: '_id',
                                        pipeline: [{ $project: { vFormat: 1 } }],
                                        as: 'bucket',
                                    },
                                },
                                { $set: { vFormat: { $first: '$bucket.vFormat' } } },
                                ...this._objectLookupStages(bucketName, objName, params),
                            ]).toArray();
                            const vFormat = res.vFormat || BUCKET_VERSIONS.v0;
                            if (res.bucket.length > 0) {
                                this.bucketVFormatCache.add(bucketName, vFormat);
                            }
                            return { vFormat, doc: res.obj[0] };
                        } catch (err) {
                            log.error('getObject: error getting object', {
                                bucket: bucketName,
                                object: objName,
                                error: (err as Error).message,
                            });
                            throw errors.InternalError;
                        }
                    },
                    ({ doc }, next) => {
                        // the lookup already resolved the latest version
                        if (!doc) {
                            return next(errorInstances.NoSuchKey);
                        }
                        MongoUtils.unserialize(doc.value);
                        return next(null, doc.value);
                    },
                ],
                (err: ArsenalError | null | undefined, result?: ObjectMDData) => {
                    if (err) {
                        return cb(err);
                    }
                    return cb(null, result!);
                },
            );
        }

        const onError = err => {
            log.error('getObject: error getting object', {
                bucket: bucketName,
                object: objName,
                error: err.message,
            });
            return cb(errors.InternalError);
        };
        if (params?.versionId) {
            return c
                .findOne({
                    _id: formatVersionKey(objName, params.versionId, vFormat),
                    ...NOT_DELETED_FILTER,
                    ...(params.hideNonLocalizedVersions ? this.nonLocalizedQuery : null),
                })
                .then(doc => {
                    if (!doc) {
                        return cb(errorInstances.NoSuchKey);
                    }
                    MongoUtils.unserialize(doc.value);
                    return cb(null, doc.value);
                }, onError);
        }

        // one read over the master and the versions of the key, which an
        // absent or placeholder master resolves to
        return c
            .find(this.latestVersionFilter(objName, vFormat, params?.hideNonLocalizedVersions))
            .sort({ _id: 1 })
            .limit(1)
            .toArray()
            .then(docs => {
                const value = docs[0]?.value;
                if (!value) {
                    return cb(errorInstances.NoSuchKey);
                }
                MongoUtils.unserialize(value);
                return cb(null, value);
            }, onError);
    }

    /**
     * gets object metadata for a list of objects
     * @param {String} bucketName bucket name
     * @param {Array} objects array of objects
     * @param {Object} log logger
     * @param {Function} callback callback
     * @return {undefined}
     */
    getObjects(
        bucketName: string,
        objects: { key: string; params: ObjectMDOperationParams }[],
        log: werelogs.Logger,
        callback: ArsenalCallback<unknown[]>,
    ) {
        let vFormat;
        const c = this.getCollection<ObjectMetastoreDocument>(bucketName);
        if (!Array.isArray(objects)) {
            return callback(errorInstances.InternalError.customizeDescription('objects must be an array'));
        }
        // We do not accept more than 1000 keys in a single request
        if (objects.length > 1000) {
            return callback(errorInstances.InternalError.customizeDescription('cannot get more than 1000 objects'));
        }
        // the flag is set per call, hence identical on every entry of the batch
        const nonLocalizedFilter = objects[0]?.params?.hideNonLocalizedVersions ? this.nonLocalizedQuery : null;
        // Function to process each document
        const processDoc = (doc, objName, params, key, cb) => {
            const versionIdValue = params && params.versionId ? params.versionId : undefined;
            if (!doc && versionIdValue) {
                // If no document and a version ID is provided, return an error.
                return cb(null, {
                    err: errorInstances.NoSuchKey,
                    doc: null,
                    versionId: versionIdValue,
                    key,
                });
            }
            // If no master found then object is either non existent or last
            // version is delete marker
            if (!doc || doc.value.isPHD) {
                // ignore hideNonLocalizedVersions: the master is the latest localized version
                return this.getLatestVersion(c!, objName, vFormat, log, (err, _doc?) =>
                    cb(null, {
                        err,
                        doc: _doc || null,
                        versionId: versionIdValue,
                        key,
                    }),
                );
            }
            MongoUtils.unserialize(doc.value);
            return cb(null, {
                err: null,
                doc: doc.value,
                versionId: versionIdValue,
                key,
            });
        };
        return this.getBucketVFormat(bucketName, log, (err, _vFormat?) => {
            if (err) {
                return callback(err);
            }
            if (!_vFormat) {
                log.debug('error when getting bucket vFormat', {
                    bucketName,
                });
                return callback(errors.InternalError);
            }
            vFormat = _vFormat;
            const keys = objects.map(({ key: objName, params }) =>
                params && params.versionId
                    ? formatVersionKey(objName, params.versionId, vFormat)
                    : formatMasterKey(objName, vFormat),
            );
            return c!
                .find({
                    _id: { $in: keys },
                    $or: [{ 'value.deleted': { $exists: false } }, { 'value.deleted': { $eq: false } }],
                    ...nonLocalizedFilter,
                })
                .toArray()
                .then(docs => {
                    // Create a Map to quickly find docs by their keys
                    const docByKey = new Map(docs.map(doc => [doc._id, doc]));
                    // Process each document using associated context (objName, params)
                    async.mapLimit(
                        objects,
                        constants.maxBatchingConcurrentOperations,
                        ({ key: objName, params }, cb) => {
                            const key =
                                params && params.versionId
                                    ? formatVersionKey(objName, params.versionId, vFormat)
                                    : formatMasterKey(objName, vFormat);
                            const doc = docByKey.get(key);
                            processDoc(doc, objName, params, key, cb);
                        },
                        (err: ArsenalError | null | undefined, result?: unknown[]) => {
                            if (err) {
                                return callback(err);
                            }
                            return callback(null, result!);
                        },
                    );
                })
                .catch(err => {
                    callback(err);
                });
        });
    }

    /**
     * Filter reading the latest version of an object over its master and its
     * versions, for a known key format, to sort on _id and limit to one: the
     * master sorts before its own versions, and a placeholder master is left
     * out like a deleted one, so the lowest key left is the answer.
     * @param {String} objName object name
     * @param {String} vFormat bucket key format
     * @param {Boolean} [hideNonLocalizedVersions] hide a non-localized master
     * @return {Object} filter
     */
    private latestVersionFilter(objName: string, vFormat: string, hideNonLocalizedVersions?: boolean): MongoDocument {
        const { master, lo, hi } = latestVersionKeys(objName, vFormat);
        const filter: MongoDocument = {
            ...NOT_DELETED_FILTER,
            ...(hideNonLocalizedVersions ? this.nonLocalizedQuery : null),
            // only a master is ever a placeholder
            'value.isPHD': { $ne: true },
        };
        const and: MongoDocument[] = [];
        if (vFormat === BUCKET_VERSIONS.v0) {
            // the master leads its own versions: a single range, a single
            // index scan
            filter._id = { $gte: master, $lt: hi };
        } else {
            and.push({ $or: [{ _id: master }, { _id: { $gt: lo, $lt: hi } }] });
        }
        if (this.nonLocalizedQuery && !hideNonLocalizedVersions) {
            // the master is the latest localized version, so it is kept
            // wherever it lives; the versions behind it are not
            and.push({ $or: [{ _id: master }, this.nonLocalizedQuery] });
        }
        if (and.length) {
            filter.$and = and;
        }
        return filter;
    }

    /**
     * This function return the latest version of an object
     * by getting all keys related to an object's versions, ordering them
     * and returning the latest one
     * @param {Object} c collection
     * @param {String} objName object name
     * @param {String} vFormat bucket version format
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    getLatestVersion(
        c: Collection<ObjectMetastoreDocument>,
        objName: string,
        vFormat: string,
        log: werelogs.Logger,
        cb: ArsenalCallback<ObjectMDData>,
    ) {
        const { lo, hi } = latestVersionKeys(objName, vFormat);
        c.find(
            {
                _id: { $gt: lo, $lt: hi },
                ...NOT_DELETED_FILTER,
                ...this.nonLocalizedQuery,
            },
            {},
        )
            .sort({
                _id: 1,
            })
            .limit(1)
            .toArray()
            .then(keys => {
                if (keys.length === 0) {
                    return cb(errors.NoSuchKey);
                }
                MongoUtils.unserialize(keys[0].value);
                return cb(null, keys[0].value);
            })
            .catch(err => {
                log.error('getLatestVersion: error getting latest version', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    /**
     * Check if a version is the latest localized version, the one an absent or
     * placeholder master resolves to. Bounding the range at the version itself
     * stops the query at the first newer localized version, and makes it a miss
     * right away for the versions a master can never point at, like the
     * non-localized ones.
     * @param {Object} c collection
     * @param {String} objName object name
     * @param {String} versionId version to check
     * @param {String} vFormat bucket version format
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    isLatestLocalizedVersion(
        c: Collection<ObjectMetastoreDocument>,
        objName: string,
        versionId: string,
        vFormat: string,
        log: werelogs.Logger,
        cb: ArsenalCallback<boolean>,
    ) {
        const versionKey = formatVersionKey(objName, versionId, vFormat);
        const firstKey =
            vFormat === BUCKET_VERSIONS.v0
                ? formatMasterKey(objName, vFormat)
                : formatVersionKey(objName, VID_NONE, vFormat);
        c.find(
            {
                _id: {
                    $gt: firstKey,
                    $lte: versionKey,
                },
                // filtering out objects flagged for deletion
                $or: [{ 'value.deleted': { $exists: false } }, { 'value.deleted': { $eq: false } }],
                ...this.nonLocalizedQuery,
            },
            { projection: { _id: 1 } },
        )
            .sort({
                _id: 1,
            })
            .limit(1)
            .toArray()
            .then(keys => cb(null, keys[0]?._id === versionKey))
            .catch(err => {
                log.error('isLatestLocalizedVersion: error getting latest version', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    /**
     * repair the master with a new value. There can be
     * race-conditions or legit updates so place an atomic condition
     * on PHD flag and mst version.
     * @param {Object} c collection
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} objVal new object version metadata
     * @param {Object} mst master version metadata
     * @param {String} vFormat key format version
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    repair(
        c: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        objVal: ObjectMDData,
        mst: { versionId: string },
        vFormat: string,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        const masterKey = formatMasterKey(objName, vFormat);
        MongoUtils.serialize(objVal);
        c.findOneAndReplace(
            {
                '_id': masterKey,
                'value.isPHD': true,
                'value.versionId': mst.versionId,
            },
            <WithId<ObjectMetastoreDocument>>{
                _id: masterKey,
                value: objVal,
            },
            {
                includeResultMetadata: true,
                upsert: true,
            },
        )
            .then(result => {
                if (result.ok !== 1) {
                    log.error('repair: failed trying to repair value');
                    return cb(errors.InternalError);
                }
                return cb(null);
            })
            .catch(err => {
                log.error('repair: error trying to repair value', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    /**
     * Get the latest version and repair. The process is safe because
     * we never replace a non-PHD master
     * @param {Object} c collection
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} mst master version metadata
     * @param {String} vFormat key format version
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    asyncRepair(
        c: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        mst: { versionId: string },
        vFormat: string,
        log: werelogs.Logger,
    ) {
        this.getLatestVersion(c, objName, vFormat, log, (err, value?) => {
            if (err) {
                log.error('async-repair: getting latest version', { error: err.message });
                return undefined;
            }
            this.repair(c, bucketName, objName, value!, mst, vFormat, log, err => {
                if (err) {
                    log.error('async-repair failed', { error: err.message });
                    return undefined;
                }
                log.debug('async-repair success');
                return undefined;
            });
            return undefined;
        });
    }

    /**
     * the master is a PHD so we try to see if it is the latest of its
     * kind to get rid of it, otherwise we asynchronously repair it
     * @param {Object} c collection
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} mst master version metadata
     * @param {String} vFormat key format version
     * @param {String} token value marking the master as deleted
     * @param {String} originOp origin operation
     * @param {Object} [traceContext] trace context of the request
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    deleteOrRepairPHD(
        c: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        mst: { versionId: string },
        vFormat: string,
        token: string,
        originOp: string,
        traceContext: ObjectMDData['traceContext'],
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        const masterKey = formatMasterKey(objName, vFormat);
        // Check if there are other versions available
        this.getLatestVersion(c, objName, vFormat, log, (err, version?) => {
            if (err && !err.is.NoSuchKey) {
                log.error('getLatestVersion: error getting latest version', {
                    error: err.message,
                    bucket: bucketName,
                    key: objName,
                });
                return cb(err);
            }
            if (err?.is.NoSuchKey || (version!.isDeleteMarker && vFormat === BUCKET_VERSIONS.v1)) {
                // We try to delete the master. A race condition
                // is possible here: another process may recreate
                // a master or re-delete it in between so place an
                // atomic condition on the PHD flag and the mst
                // version:
                const filter = {
                    'value.isPHD': true,
                    'value.versionId': mst.versionId,
                };
                this.internalDeleteObject(c, bucketName, masterKey, filter, token, originOp, traceContext, log, err => {
                    if (err) {
                        // the PHD master might get updated when a PUT is performed
                        // before the repair is done, we don't want to return an error
                        // in this case
                        if (err.is.NoSuchKey) {
                            return cb(null);
                        }
                        log.error('deleteOrRepairPHD: error deleting object', {
                            error: err.message,
                            bucket: bucketName,
                            key: objName,
                        });
                        return cb(errors.InternalError);
                    }
                    // do not test result.ok === 1 because
                    // both cases are expected
                    return cb(null);
                });
                return undefined;
            }
            // We have other versions available so repair:
            setTimeout(() => {
                this.asyncRepair(c, bucketName, objName, mst, vFormat, log);
            }, ASYNC_REPAIR_TIMEOUT);
            return cb(null);
        });
    }

    /**
     * Delete object when versioning is enabled and the version is
     * master. In this case we sequentially update the master with a
     * PHD flag (placeholder) and a unique non-existing version THEN
     * we delete the specified versioned object. THEN we try to delete
     * or repair the PHD we just created
     * @param {Object} c collection
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} params params
     * @param {String} params.versionId object version
     * @param {String} params.vFormat object key format
     * @param {Object} log logger
     * @param {Function} cb callback
     * @param {String} [originOp=s3:ObjectRemoved:Delete] origin operation
     * @param {Object} [traceContext] trace context of the request
     * @return {undefined}
     */
    deleteObjectVerMaster(
        c: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
        originOp = 's3:ObjectRemoved:Delete',
        traceContext?: ObjectMDData['traceContext'],
    ) {
        const masterKey = formatMasterKey(objName, params.vFormat);
        const versionKey = formatVersionKey(objName, params.versionId, params.vFormat);
        const _vid = generateVersionId(this.instanceId, this.replicationGroupId);
        // shared by the version and placeholder deletes, whose events are
        // matched against each other downstream
        const token = uuidv4();
        async.series(
            [
                next =>
                    c
                        .updateOne(
                            {
                                // Can't filter out objects with deletiong flag
                                // as it will try and recreate an object with the same _id
                                // instead we reset the flag to false, the data might be
                                // inconsistent with the current state of the object but
                                // this is not an issue as the object is in a temporary
                                // placeholder (PHD) state
                                _id: masterKey,
                            },
                            {
                                $set: {
                                    '_id': masterKey,
                                    'value.isPHD': true,
                                    'value.versionId': _vid,
                                    'value.deleted': false,
                                },
                            },
                            { upsert: true },
                        )
                        .then(() => next())
                        .catch(err => next(err)),
                // delete version
                next =>
                    this.internalDeleteObject(
                        c,
                        bucketName,
                        versionKey,
                        {},
                        token,
                        originOp,
                        traceContext,
                        log,
                        err => {
                            // we don't return an error in case we don't find
                            // a version as we expect this case when dealing with
                            // a versioning suspended object.
                            if (err?.is.NoSuchKey) {
                                return next(null);
                            }
                            return next(err);
                        },
                    ),
            ],
            err => {
                if (err) {
                    log.error('deleteObjectVerMaster: error deleting the object', {
                        error: err.message,
                        bucket: bucketName,
                        key: objName,
                    });
                    return cb(errors.InternalError);
                }
                return this.deleteOrRepairPHD(
                    c,
                    bucketName,
                    objName,
                    { versionId: _vid },
                    params.vFormat,
                    token,
                    originOp,
                    traceContext,
                    log,
                    cb,
                );
            },
        );
    }

    /**
     * Delete object when versioning is enabled and the version is
     * not master. It is a straight-forward atomic delete
     * @param {Object} c collection
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} params params
     * @param {String} params.versionId object version
     * @param {String} params.vFormat object key format
     * @param {Object} log logger
     * @param {Function} cb callback
     * @param {String} [originOp=s3:ObjectRemoved:Delete] origin operation
     * @param {Object} [traceContext] trace context of the request
     * @return {undefined}
     */
    deleteObjectVerNotMaster(
        c: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
        originOp = 's3:ObjectRemoved:Delete',
        traceContext?: ObjectMDData['traceContext'],
    ) {
        const versionKey = formatVersionKey(objName, params.versionId, params.vFormat);
        this.internalDeleteObject(c, bucketName, versionKey, {}, undefined, originOp, traceContext, log, err => {
            if (err) {
                if (err.is.NoSuchKey) {
                    log.error('deleteObjectVerNotMaster: unable to find target object to delete', {
                        error: err.message,
                        bucket: bucketName,
                        key: objName,
                    });
                    return cb(errors.NoSuchKey);
                }
                log.error('deleteObjectVerNotMaster: error deleting object with no version', {
                    error: err.message,
                    bucket: bucketName,
                    key: objName,
                });
                return cb(errors.InternalError);
            }
            return cb(null);
        });
    }

    /**
     * Delete object when versioning is enabled. We first find the
     * master, if it is already a PHD we have a special processing,
     * then we check if it matches the master versionId in such case
     * we will create a PHD, otherwise we delete it
     * @param {Object} c collection
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} params params
     * @param {String} params.versionId object version
     * @param {String} params.vFormat object key format
     * @param {Object} log logger
     * @param {Function} cb callback
     * @param {String} [originOp=s3:ObjectRemoved:Delete] origin operation
     * @param {Object} [traceContext] trace context of the request
     * @return {undefined}
     */
    deleteObjectVer(
        c: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
        originOp = 's3:ObjectRemoved:Delete',
        traceContext?: ObjectMDData['traceContext'],
    ) {
        const masterKey = formatMasterKey(objName, params.vFormat);
        async.waterfall(
            [
                next => {
                    // find the master version
                    c.findOne(
                        {
                            _id: masterKey,
                            $or: [{ 'value.deleted': { $exists: false } }, { 'value.deleted': { $eq: false } }],
                        },
                        {},
                    )
                        .then(mst => next(null, mst))
                        .catch(err => {
                            log.error('deleteObjectVer: error deleting versioned object', {
                                error: err.message,
                                bucket: bucketName,
                                key: objName,
                            });
                            return cb(errors.InternalError);
                        });
                },
                (mst, next) => {
                    // without a master (either object non existent or last version is a
                    // delete marker) the master is the latest localized version
                    if (!mst) {
                        return this.isLatestLocalizedVersion(c, objName, params.versionId, params.vFormat, log, next);
                    }
                    return next(null, mst.value.isPHD || mst.value.versionId === params.versionId);
                },
                (isMaster, next) => {
                    if (isMaster) {
                        return this.deleteObjectVerMaster(
                            c,
                            bucketName,
                            objName,
                            params,
                            log,
                            next,
                            originOp,
                            traceContext,
                        );
                    }
                    return this.deleteObjectVerNotMaster(
                        c,
                        bucketName,
                        objName,
                        params,
                        log,
                        next,
                        originOp,
                        traceContext,
                    );
                },
            ],
            (err: ArsenalError | null | undefined) => {
                if (err) {
                    return cb(err);
                }
                return cb(null);
            },
        );
    }

    /**
     * Atomically delete an object when versioning is not enabled
     * @param {Object} c collection
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} params params
     * @param {String} params.vFormat object key format
     * @param {Object} log logger
     * @param {Function} cb callback
     * @param {String} [originOp=s3:ObjectRemoved:Delete] origin operation
     * @param {Object} [traceContext] trace context of the request
     * @return {undefined}
     */
    deleteObjectNoVer(
        c: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        objName: string,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
        originOp = 's3:ObjectRemoved:Delete',
        traceContext?: ObjectMDData['traceContext'],
    ) {
        const masterKey = formatMasterKey(objName, params.vFormat);
        this.internalDeleteObject(c, bucketName, masterKey, {}, undefined, originOp, traceContext, log, err => {
            if (err) {
                if (err.is.NoSuchKey) {
                    return cb(null);
                }

                log.error('deleteObjectNoVer: error deleting object with no version', {
                    error: err.message,
                    bucket: bucketName,
                    key: objName,
                });
                return cb(err);
            }
            return cb(null);
        });
    }

    /**
     * Flags the object before deleting it, this is done
     * to keep object metadata in the oplog, as oplog delete
     * events don't contain any object metadata
     *
     * The object is marked as deleted and then deleted, in a single bulkWrite.
     * Success means this call removed it, so the caller may delete the data it
     * references; of several concurrent deletes only one succeeds.
     * @param {Object} collection MongoDB collection
     * @param {string} bucketName bucket name
     * @param {string} key Key of the object to delete
     * @param {object} filter additional query filters
     * @param {string} [token] value marking the object as deleted, unique to the
     * request: a request deleting several keys of one object passes the same
     * token, as consumers pair those events by comparing their values
     * @param {String} [originOp=s3:ObjectRemoved:Delete] origin operation
     * @param {Object} [traceContext] trace context of the request
     * @param {Logger} log logger instance
     * @param {Function} cb callback containing error
     * @return {undefined}
     */
    internalDeleteObject(
        collection: Collection<ObjectMetastoreDocument>,
        bucketName: string,
        key: string,
        filter: UpdateFilter<ObjectMetastoreDocument>,
        token: string = uuidv4(),
        originOp = 's3:ObjectRemoved:Delete',
        traceContext: ObjectMDData['traceContext'],
        log: werelogs.Logger,
        cb: ArsenalCallback<unknown>,
    ) {
        return this.client
            .bulkWrite<ObjectNamespaces>(
                [
                    markObjectDeletedOperation(collection.namespace, key, filter, token, originOp, traceContext),
                    {
                        name: 'deleteOne',
                        namespace: collection.namespace,
                        // only the object this call marked
                        filter: { '_id': key, 'value.deleted': token, ...filter },
                    },
                ],
                { ordered: true },
            )
            .then(result => {
                if (result.matchedCount === 0) {
                    // Object is gone, or a concurrent delete marked it first:
                    // either way this call did not remove it.
                    log.debug('internalDeleteObject: object not found or already deleted', {
                        bucket: bucketName,
                        object: key,
                    });
                    return cb(errors.NoSuchKey);
                }
                if (result.deletedCount === 0) {
                    // The marked object was removed or revived by a third party:
                    // the data it references may still be needed.
                    log.debug('internalDeleteObject: marked object was not deleted', {
                        bucket: bucketName,
                        object: key,
                    });
                    return cb(errors.DeleteConflict);
                }
                return cb(null, undefined);
            })
            .catch(err => {
                log.error('internalDeleteObject: error deleting object', {
                    bucket: bucketName,
                    object: key,
                    error: err.message,
                });
                return cb(errors.InternalError);
            });
    }

    /**
     * Deletes object metadata
     * @param {String} bucketName bucket name
     * @param {String} objName object name
     * @param {Object} params params
     * @param {String} params.versionId object version (optional)
     * @param {Object} log logger
     * @param {Function} cb callback
     * @param {String} [originOp=s3:ObjectRemoved:Delete] origin operation
     * @return {undefined}
     */
    deleteObject(
        bucketName: string,
        objName: string,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
        originOp = 's3:ObjectRemoved:Delete',
    ) {
        const c = this.getCollection<ObjectMetastoreDocument>(bucketName);
        const _params = Object.assign({}, params);
        const traceContext = getActiveTraceContext();
        return this.getBucketVFormat(bucketName, log, (err, vFormat?) => {
            if (err) {
                return cb(err);
            }
            _params.vFormat = vFormat;
            if (_params && _params.versionId) {
                return this.deleteObjectVer(c, bucketName, objName, _params, log, cb, originOp, traceContext);
            }
            return this.deleteObjectNoVer(c, bucketName, objName, _params, log, cb, originOp, traceContext);
        });
    }

    /**
     * internal listing function for buckets
     * @param {String} bucketName bucket name
     * @param {Object} params internal listing params
     * @param {Object} params.mainStreamParams internal listing param applied
     * to the main listing stream (master stream when we have the two streams)
     * @param {Object} params.secondaryStreamParams internal listing param applied
     * to the secondary stream (versionStream when having two streams) (is optional)
     * @param {Object} params.mongifiedSearch search options
     * @param {Object} extension listing extention
     * @param {String} vFormat bucket format version
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    internalListObject(
        bucketName: string,
        params: InternalListObjectParams,
        extension: { compareObjects: Function; result: Function },
        vFormat: string,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        const c = this.getCollection<ObjectMetastoreDocument>(bucketName);
        const getLatestVersion = this.getLatestVersion.bind(this);
        const nonLocalizedFilter = params.hideNonLocalizedVersions ? this.nonLocalizedQuery : null;
        let stream;
        let baseStream;
        let resolvePhdKey;
        const cleanupStreams = () => {
            if (resolvePhdKey) {
                resolvePhdKey.removeAllListeners();
                resolvePhdKey.destroy();
                resolvePhdKey = null;
            }
            if (baseStream && baseStream !== stream) {
                baseStream.removeAllListeners();
                baseStream.destroy();
                baseStream = null;
            }
            if (stream) {
                stream.removeAllListeners();
                stream.destroy();
                stream = null;
            }
        };
        const cbOnce = jsutil.once((err, data) => {
            cleanupStreams();
            return cb(err, data);
        });
        if (!params.secondaryStreamParams) {
            // listing masters only (DelimiterMaster)
            stream = new MongoReadStream(c, params.mainStreamParams, params.mongifiedSearch, nonLocalizedFilter);
            baseStream = stream;
            if (vFormat === BUCKET_VERSIONS.v1) {
                /**
                 * When listing masters only in v1 we can't just skip PHD
                 * we have to replace them with the latest version of
                 * the object.
                 * Here we use a trasform stream that we pipe with the
                 * mongo read steam and that checks and replaces the key
                 * read if it's a PHD
                 *  */
                resolvePhdKey = new Transform({
                    objectMode: true,
                    transform(obj, encoding, callback) {
                        if (Version.isPHD(obj.value)) {
                            const key = obj.key.slice(DB_PREFIXES.Master.length);
                            // ignore hideNonLocalizedVersions: the master is the latest localized version
                            getLatestVersion(c, key, BUCKET_VERSIONS.v1, log, (err, version?) => {
                                if (err) {
                                    // ignoring PHD keys with no versions as all versions
                                    // might get deleted before the PHD key gets resolved by the listing
                                    // function
                                    if (err.is.NoSuchKey) {
                                        return callback(null);
                                    }
                                    log.error('internalListObjectV1: error while getting latest version of PHD key', {
                                        error: err.message,
                                    });
                                    return callback(errors.InternalError);
                                }
                                MongoUtils.unserialize(version);
                                // we keep the master key and only replace the value
                                const latestVersion = {
                                    key: obj.key,
                                    value: JSON.stringify(version),
                                };
                                return callback(null, latestVersion);
                            });
                        } else {
                            callback(null, obj);
                        }
                    },
                });
                stream = stream.pipe(resolvePhdKey);
                // Propagate the 'end' event from resolvePhdKey to stream
                // to properly cleanup resources.
                resolvePhdKey.on('end', () => {
                    baseStream.emit('end');
                });
                baseStream.on('error', err => {
                    const logObj = {
                        rawError: err,
                        error: err.message,
                        errorStack: err.stack,
                    };
                    log.error('internalListObjectV1: error listing objects', logObj);
                    return cbOnce(err);
                });
            }
        } else {
            // listing both master and version keys (delimiterVersion Algo)
            const masterStream = new MongoReadStream(
                c,
                params.mainStreamParams,
                params.mongifiedSearch,
                nonLocalizedFilter,
            );
            const versionStream = new MongoReadStream(
                c,
                params.secondaryStreamParams,
                params.mongifiedSearch,
                nonLocalizedFilter,
            );
            stream = new MergeStream(versionStream, masterStream, extension.compareObjects.bind(extension));
        }
        const gteParams = params.secondaryStreamParams
            ? [params.mainStreamParams.gte, params.secondaryStreamParams.gte]
            : params.mainStreamParams.gte;
        const skip = new Skip({
            extension,
            gte: gteParams,
        });
        skip.setListingEndCb(() => {
            stream.emit('end');
        });
        skip.setSkipRangeCb(range => {
            // stop listing this key range
            cleanupStreams();

            // update the new listing parameters here
            const newParams = params;
            newParams.start = undefined; // 'start' is deprecated
            newParams.gt = undefined;

            if (newParams.secondaryStreamParams) {
                newParams.mainStreamParams.gte = range[0];
                newParams.secondaryStreamParams.gte = range[1];
            } else {
                newParams.mainStreamParams.gte = range;
            }
            // then continue listing the next key range
            this.internalListObject(bucketName, newParams, extension, vFormat, log, cbOnce);
        });
        stream
            .on('data', entry => {
                skip.filter(entry);
            })
            .on('error', err => {
                const logObj = {
                    rawError: err,
                    error: err.message,
                    errorStack: err.stack,
                };
                log.error('internalListObjectV1: error listing objects', logObj);
                cbOnce(err);
            })
            .on('end', () => {
                const data = extension.result();
                cbOnce(null, data);
            });
        return undefined;
    }

    /**
     * lists versioned and non versioned objects in a bucket
     * @param {String} bucketName bucket name
     * @param {Object} params params
     * @param {String} params.listingType type of algorithm to use (optional)
     * @param {Number} params.maxKeys maximum number of keys to list (optional)
     * @param {String} params.prefix prefix of objects to use (optional)
     * @param {String} params.delimiter delimiter to use (optional)
     * @param {Object} params.mongifiedSearch search options (optional)
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    listObject(bucketName: string, params: InternalListObjectParams, log: werelogs.Logger, cb: ArsenalCallback<void>) {
        return this.getBucketVFormat(bucketName, log, (err, vFormat?) => {
            if (err) {
                return cb(err);
            }
            const extName = params.listingType;
            // extention here can either be DelimiterMaster ot DelimiterVersions
            const extension = new listAlgos[extName](params, log, vFormat);
            // the params returned depend on the vFormat as well as the algorithm used
            // DelimiterMaster returns an object of filters to apply when filtering
            // DelimiterVersions in v0 also returns the same thing
            // in v1 however it returns two objects containing filters to use for two separate
            // listing streams (master and version)
            const extensionParams = extension.genMDParams();
            const internalParams = {
                mainStreamParams: Array.isArray(extensionParams) ? extensionParams[0] : extensionParams,
                secondaryStreamParams: Array.isArray(extensionParams) ? extensionParams[1] : null,
                mongifiedSearch: params.mongifiedSearch,
                // masters always point at a localized version, so only the version listings have anything to hide
                hideNonLocalizedVersions: params.hideNonLocalizedVersions && extName === 'DelimiterVersions',
            };
            return this.internalListObject(bucketName, internalParams, extension, vFormat, log, cb);
        });
    }

    /**
     * lists current version, non-current version and orphan delete markers in a bucket
     * @param {String} bucketName bucket name
     * @param {Object} params params
     * @param {String} params.listingType type of algorithm to use
     * @param {Number} [params.maxKeys] maximum number of keys to list
     * @param {String} [params.prefix] prefix of objects to use
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    listLifecycleObject(
        bucketName: string,
        params: InternalListObjectParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        return this.getBucketVFormat(bucketName, log, (err, vFormat?) => {
            if (err) {
                return cb(err);
            }

            const extName = params.listingType;

            const extension = new listAlgos[extName](params, log, vFormat);
            const extensionParams = extension.genMDParams();

            const internalParams = {
                mainStreamParams: Array.isArray(extensionParams) ? extensionParams[0] : extensionParams,
                secondaryStreamParams: Array.isArray(extensionParams) ? extensionParams[1] : null,
                // Hide non-localized versions for DelimiterNonCurrent only, so lifecycle can't delete
                // them before their data is copied.
                // DelimiterCurrent doesn't need it: it lists masters, which are never non-localized.
                // DelimiterOrphanDeleteMarker must not hide them: a delete marker in front of a
                // non-localized version is not orphan.
                hideNonLocalizedVersions: params.hideNonLocalizedVersions && extName === 'DelimiterNonCurrent',
            };

            return this.internalListObject(bucketName, internalParams, extension, vFormat, log, cb);
        });
    }

    /**
     * lists versionned and non versionned objects in a bucket
     * @param {String} bucketName bucket name
     * @param {Object} params params
     * @param {String} params.listingType type of algorithm to use (optional)
     * @param {Number} params.maxKeys maximum number of keys to list (optional)
     * @param {String} params.prefix prefix of objects to use (optional)
     * @param {String} params.delimiter delimiter to use (optional)
     * @param {Object} params.mongifiedSearch search options (optional)
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    listMultipartUploads(
        bucketName: string,
        params: InternalListObjectParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        const extName = params.listingType;
        const extension = new listAlgos[extName](params, log);
        const extensionParams = extension.genMDParams();
        const internalParams = {
            mainStreamParams: extensionParams,
            mongifiedSearch: params.mongifiedSearch,
            hideNonLocalizedVersions: params.hideNonLocalizedVersions,
        };
        return this.internalListObject(bucketName, internalParams, extension, BUCKET_VERSIONS.v0, log, cb);
    }

    checkHealth(implName, log, cb) {
        const resp = {};
        if (this.isConnected) {
            resp[implName] = errors.ok;
            return cb(null, resp);
        }
        log.error('disconnected from mongodb');
        resp[implName] = {
            error: errors.ServiceUnavailable,
            code: errorInstances.ServiceUnavailable.code,
        };
        return cb(null, resp);
    }

    readUUID(log: werelogs.Logger, cb: ArsenalCallback<string | ObjectMDStats>) {
        const i = this.getCollection<InfostoreDocument>(INFOSTORE);
        if (!i) {
            log.error('readUUID: error getting infostore collection');
            return;
        }
        i.findOne(
            {
                _id: __UUID,
            },
            {},
        )
            .then(doc => {
                if (!doc) {
                    return cb(errors.NoSuchKey);
                }
                return cb(null, doc.value!);
            })
            .catch(err => {
                log.error('readUUID: error reading UUID', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    writeUUIDIfNotExists(uuid: string, log: werelogs.Logger, cb: ArsenalCallback<void>) {
        const i = this.getCollection<InfostoreDocument>(INFOSTORE);
        if (!i) {
            log.error('writeUUIDIfNotExists: error getting infostore collection');
            return cb(errors.InternalError);
        }
        return i
            .insertOne(
                <InfostoreDocument>{
                    _id: __UUID,
                    value: uuid,
                },
                {},
            )
            .then(result => {
                if (!result || !result.acknowledged) {
                    log.debug('writeUUIDIfNotExists: insertion failed');
                    return cb(errors.InternalError);
                }
                return cb(null);
            })
            .catch(err => {
                if (err.code === MONGODB_DUPLICATE_KEY_ERROR) {
                    // duplicate key error
                    return cb(errors.KeyAlreadyExists);
                }
                log.error('writeUUIDIfNotExists: error writing UUID', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    /**
     * Initialize a zero-value bucket capacity metric document in the
     * `__infostore` collection, unless one already exists. This lets quota
     * checks be served for a freshly created (or newly quota-enabled empty)
     * bucket before the periodic metrics job has produced real values.
     *
     * Idempotent: an existing document (e.g. one already holding real metrics)
     * is never overwritten, thanks to `$setOnInsert`.
     *
     * @param bucketName - name of the bucket
     * @param creationDate - bucket creation date used to build the metric id;
     *   must match the id the metrics job uses so lookups resolve to the same
     *   document
     * @param log - logger instance
     * @param cb - callback
     * @returns undefined
     */
    initializeBucketCapacity(
        bucketName: string,
        creationDate: string,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        const i = this.getCollection<InfostoreDocument>(INFOSTORE);
        if (!i) {
            log.error('initializeBucketCapacity: error getting infostore collection');
            return cb(errors.InternalError);
        }
        const timestamp = new Date(creationDate).getTime();
        if (Number.isNaN(timestamp)) {
            log.error('initializeBucketCapacity: invalid creationDate', { bucketName, creationDate });
            return cb(errors.InternalError);
        }
        const _id = `bucket_${bucketName}_${timestamp}`;
        const doc = <InfostoreDocument>{
            _id,
            measuredOn: new Date().toJSON(),
            ...emptyBucketCapacityMetrics,
        };
        return i
            .updateOne({ _id }, { $setOnInsert: doc }, { upsert: true })
            .then(() => cb(null))
            .catch(err => {
                log.error('initializeBucketCapacity: error initializing bucket capacity', {
                    error: err.message,
                    bucketName,
                });
                return cb(errors.InternalError);
            });
    }

    /*
     * we always try to generate a new UUID in order to be atomic in
     * case of concurrency. The write will fail if it already exists.
     */
    getUUID(log: werelogs.Logger, cb: ArsenalCallback<string | ObjectMDStats>) {
        const _uuid = initialInstanceID || uuidv4();
        this.writeUUIDIfNotExists(_uuid, log, err => {
            if (err) {
                if (err.is.InternalError) {
                    log.error('getUUID: error getting UUID', { error: err.message });
                    return cb(err);
                }
                return this.readUUID(log, cb);
            }
            return cb(null, _uuid);
        });
    }

    /**
     * Get disk usage information from MongoDB
     * @param {Function} cb - Callback
     * @return {undefined}
     */
    getDiskUsage(cb: ArsenalCallback<{ available: number; free: number; total: number }>) {
        if (!this.db || !this.client) {
            return cb(errors.InternalError.customizeDescription('Cannot get disk usage: database not connected'));
        }

        return this.db
            .command({ dbStats: 1, scale: 1 })
            .then(stats => {
                if (stats.fsTotalSize === undefined || stats.fsUsedSize === undefined) {
                    this.logger.error('unexpected dbStats response: missing fsTotalSize or fsUsedSize', { stats });
                    return cb(errors.InternalError);
                }
                const free = stats.fsTotalSize - stats.fsUsedSize;
                return cb(null, { available: free, free, total: stats.fsTotalSize });
            })
            .catch(err => {
                this.logger.error('Error getting MongoDB disk stats', { error: err.message });
                return cb(errors.InternalError);
            });
    }

    getCollectionStats(bucketName: string, log: werelogs.Logger, cb: ArsenalCallback<any>) {
        if (!this.db || !this.client) {
            return cb(errors.InternalError.customizeDescription('Cannot get collection stats: database not connected'));
        }
        const c = this.getCollection(bucketName);
        return this.db
            .command({ collStats: c.collectionName })
            .then(stats => cb(null, stats))
            .catch(err => {
                log.error('error getting collection stats', { error: err.message, bucketName });
                return cb(errors.InternalError);
            });
    }

    readCountItems(log: werelogs.Logger, cb: ArsenalCallback<ObjectMDStats | string>) {
        const i = this.getCollection<InfostoreDocument>(INFOSTORE);
        if (!i) {
            log.error('readCountItems: error getting infostore collection');
            return cb(errors.InternalError);
        }
        return i
            .findOne(
                {
                    _id: __COUNT_ITEMS,
                },
                {},
            )
            .then(doc => {
                if (!doc) {
                    // defaults
                    const res = {
                        objects: 0,
                        versions: 0,
                        buckets: 0,
                        bucketList: [],
                        dataManaged: {
                            total: { curr: 0, prev: 0 },
                            byLocation: {},
                        },
                        stalled: 0,
                    };
                    return cb(null, res);
                }
                return cb(null, doc.value!);
            })
            .catch(err => {
                log.error('readCountItems: error reading count items', {
                    error: err.message,
                });
                return cb(errors.InternalError);
            });
    }

    /*
     * return true if it a special collection and therefore
     * does not need to be collected for infos
     */
    _isSpecialCollection(name: string) {
        return (
            name === METASTORE ||
            name === INFOSTORE ||
            name === USERSBUCKET ||
            name === PENSIEVE ||
            name.startsWith(constants.mpuBucketPrefix) ||
            name.startsWith('__')
        );
    }

    /*
     * return true if it a system collection, reserved by Mongo for internal use: and which should
     * not be used.
     */
    _isSystemCollection(name: string) {
        return name.startsWith('system.');
    }

    /**
     * @typedef BucketInfos
     * @property { int } bucketCount - number of buckets
     * @property { BucketInfo[] } bucketInfos - array of bucket metadata
     */

    /**
     * Get bucket related information for count items, used by cloudserver
     * and s3utils.
     * @param { Logger } log - Werelogs logger
     * @param { function(error, BucketInfos): void } cb - callback
     * @return { undefined }
     */
    getBucketInfos(log: werelogs.Logger, cb: ArsenalCallback<{ bucketCount: number; bucketInfos: BucketInfo[] }>) {
        let bucketCount = 0;
        const bucketInfos: BucketInfo[] = [];

        this.db!.listCollections({ type: 'collection' })
            .toArray()
            .then(collInfos =>
                async.eachLimit(
                    collInfos,
                    10,
                    (value, next) => {
                        if (this._isSystemCollection(value.name) || this._isSpecialCollection(value.name)) {
                            // skip
                            return next();
                        }
                        const bucketName = value.name;
                        // FIXME: there is currently no way of distinguishing
                        // master from versions and searching for VID_SEP
                        // does not work because there cannot be null bytes
                        // in $regex
                        // not through getBucketAttributes(), which caches the
                        // key format: walking every bucket would evict those in use
                        return this._getBucketAttributes(bucketName, undefined, log, (err, doc?) => {
                            if (err?.is?.NoSuchBucket) {
                                // Skip bucket if not found: can happen if bucket has just been removed
                                return next();
                            }
                            if (err) {
                                log.error('failed to get bucket attributes', {
                                    bucketName,
                                    error: err,
                                });
                                return next(errors.InternalError);
                            }
                            bucketCount++;
                            bucketInfos!.push(bucketInfoFromMetastoreDoc(doc!));
                            return next();
                        });
                    },
                    err => {
                        if (err && err instanceof ArsenalError) {
                            return cb(err);
                        } else if (err) {
                            log.error('could not get list of collections', {
                                method: 'getBucketInfos',
                                error: err,
                            });
                            return cb(errors.InternalError);
                        }
                        return cb(null, {
                            bucketCount,
                            bucketInfos,
                        });
                    },
                ),
            )
            .catch(err => {
                log.error('could not get list of collections', {
                    method: 'getBucketInfos',
                    error: err,
                });
                if (err && err instanceof ArsenalError) {
                    return cb(err);
                }
                return cb(errors.InternalError);
            });
    }

    countItems(log: werelogs.Logger, cb: ArsenalCallback<ObjectMDStats>) {
        this.getBucketInfos(log, (err, res?) => {
            if (err) {
                log.error('error getting bucket info', {
                    method: 'countItems',
                    error: err,
                });
                return cb(err);
            }
            if (!res) {
                log.error('missing buckets info');
                return cb(errors.InternalError);
            }
            const { bucketCount, bucketInfos } = res;
            let bucketWithQuotaCount = 0;

            const retBucketInfos = bucketInfos.map(bucket => {
                if (bucket.getQuota()) {
                    bucketWithQuotaCount++;
                }
                return {
                    name: bucket.getName(),
                    location: bucket.getLocationConstraint(),
                    isVersioned: !!bucket.getVersioningConfiguration(),
                    ownerCanonicalId: bucket.getOwner(),
                    ingestion: bucket.isIngestionBucket(),
                };
            });

            return this.readCountItems(log, (err, results?) => {
                if (err) {
                    return cb(err);
                }
                if (!results || typeof results === 'string') {
                    log.error('unable to get any count items document');
                    return cb(errors.InternalError);
                }
                // overwrite bucket info since we have latest info
                results.bucketList = retBucketInfos;
                results.buckets = bucketCount;
                results.bucketWithQuotaCount = bucketWithQuotaCount;
                return cb(null, results);
            });
        });
    }

    _getLocName(loc) {
        return loc === 'mem' || loc === 'file' ? 'us-east-1' : loc;
    }

    /**
     * @param{object} entry -
     * @param{string} entry._id -
     * @param{object} entry.value -
     * @param{Date} cmpDate -
     * @returns{boolean} stalled -
     */
    _isReplicationEntryStalled(entry, cmpDate) {
        if (entry.value.replicationInfo.status !== 'PENDING') {
            return false;
        }
        const lastModified = Date.parse(entry.value['last-modified'] || null);
        if (isNaN(lastModified) || new Date(lastModified) > cmpDate) {
            return false;
        }
        return true;
    }

    getIngestionBuckets(log: werelogs.Logger, cb: ArsenalCallback<BucketInfo[]>) {
        const m = this.getCollection<BucketMetastoreDocument>(METASTORE);
        m.find({
            '_id': {
                $nin: [PENSIEVE, USERSBUCKET],
            },
            'value.ingestion': {
                $type: 'object',
            },
        })
            .project({
                'value.name': 1,
                'value.ingestion': 1,
                'value.locationConstraint': 1,
            })
            .toArray()
            .then(doc =>
                cb(
                    null,
                    doc.map(i => i.value),
                ),
            )
            .catch(err => {
                log.error('error getting ingestion buckets', {
                    error: err.message,
                    method: 'MongoClientInterface.getIngestionBuckets',
                });
                return cb(errors.InternalError);
            });
    }

    /*
     * delete an object that matches a given conditions object
     * @warning this method only work on master keys, and will thus break
     * when the object is versionned
     */
    deleteObjectWithCond(
        bucketName: string,
        objName: string,
        params: ObjectMDOperationParams,
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        const c = this.getCollection<ObjectMetastoreDocument>(bucketName);
        const method = 'deleteObjectWithCond';
        const traceContext = getActiveTraceContext();
        this.getBucketVFormat(bucketName, log, (err, vFormat?) => {
            if (err) {
                return cb(err);
            }
            const masterKey = formatMasterKey(objName, vFormat);
            const filter = {};
            try {
                MongoUtils.translateConditions(0, 'value', filter, params.conditions);
            } catch (err) {
                log.error('error creating mongodb filter', {
                    error: reshapeExceptionError(err as ErrorLike),
                });
                return cb(errors.InternalError);
            }
            return this.internalDeleteObject(
                c,
                bucketName,
                masterKey,
                filter,
                undefined,
                undefined,
                traceContext,
                log,
                err => {
                    if (err) {
                        // unable to find an object that matches the conditions
                        if (err.is.NoSuchKey) {
                            log.error('unable to find target object to delete', {
                                method,
                                filter,
                            });
                            return cb(errors.NoSuchKey);
                        }
                        log.error('error occurred when attempting to delete object', {
                            method,
                            error: err.message,
                        });
                        return cb(errors.InternalError);
                    }
                    return cb(null);
                },
            );
        });
    }

    /*
     * update an object that matches the given conditions. If one cannot be
     * found, a new object will be upserted
     */
    putObjectWithCond(bucketName, objName, objVal, params, log, cb) {
        const c = this.getCollection<ObjectMetastoreDocument>(bucketName);
        const method = 'putObjectWithCond';
        this.getBucketVFormat(bucketName, log, (err, vFormat?) => {
            if (err) {
                return cb(err);
            }
            const masterKey = formatMasterKey(objName, vFormat);
            const filter = { _id: masterKey };
            if (!this.isLocalized(objVal)) {
                log.error('putObjectWithCond: refusing to write a non-localized version as master', {
                    bucket: bucketName,
                    key: objName,
                    dataStoreName: objVal.dataStoreName,
                });
                return cb(errors.InternalError);
            }
            try {
                MongoUtils.translateConditions(0, 'value', filter, params.conditions);
            } catch (err) {
                log.error('error creating mongodb filter', {
                    error: reshapeExceptionError(err as ErrorLike),
                });
                return cb(errors.InternalError);
            }
            return c
                .findOneAndUpdate(
                    filter,
                    {
                        $set: {
                            _id: masterKey,
                            value: objVal,
                        },
                    },
                    {
                        includeResultMetadata: true,
                        upsert: true,
                    },
                )
                .then(res => {
                    if (res.ok !== 1) {
                        log.error('failed to update object', {
                            method,
                        });
                        return cb(errors.InternalError);
                    }
                    if (!res.value) {
                        log.debug('object not found...upserted object', {
                            method,
                            filter,
                        });
                        return cb();
                    }
                    log.debug('Object found...updated object', {
                        method,
                        filter,
                    });
                    return cb();
                })
                .catch(err => {
                    log.error('error occurred when attempting to update object', {
                        method,
                        error: err,
                    });
                    return cb(errors.InternalError);
                });
        });
    }

    /**
     * Puts bucket indexes
     * @param {String} bucketName bucket name
     * @param {Array<Object>} indexSpecs index specification
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    putBucketIndexes(bucketName: string, indexSpecs, log: werelogs.Logger, cb: ArsenalCallback<void>) {
        const c = this.getCollection<ObjectMetastoreDocument>(bucketName);
        const indexes = MongoUtils.indexFormatObjectToMongoArray(indexSpecs);
        c.createIndexes(indexes)
            .then(() => cb(null))
            .catch(err => {
                if (err.codeName === 'NamespaceNotFound') {
                    return cb(errors.NoSuchBucket);
                }

                log.error('putBucketIndexes: error creating bucket indexes', { error: err });
                return cb(errors.InternalError);
            });
    }

    /**
     * Delete bucket indexes
     * @param {String} bucketName bucket name
     * @param {Array<Object>} indexSpecs index specification
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    deleteBucketIndexes(
        bucketName: string,
        indexSpecs: { name: string }[],
        log: werelogs.Logger,
        cb: ArsenalCallback<void>,
    ) {
        const c = this.getCollection<ObjectMetastoreDocument>(bucketName);
        async.each(
            indexSpecs,
            (spec, next) =>
                c
                    .dropIndex(spec.name)
                    .then(result => {
                        if (!result || !result.ok) {
                            log.debug('deleteBucketIndexes: failed to drop index', { indexName: spec.name });
                            return next(errors.DeleteConflict);
                        }
                        return next();
                    })
                    .catch(err => next(err)),
            err => {
                if (err) {
                    if (err instanceof MongoServerError && err.codeName === 'NamespaceNotFound') {
                        return cb(errors.NoSuchBucket);
                    }

                    log.error('deleteBucketIndexes: error deleting bucket indexes', { error: err });
                    return cb(errors.InternalError);
                }
                return cb(null);
            },
        );
    }

    /**
     * Gets bucket indexes
     * @param {String} bucketName bucket name
     * @param {Object} log logger
     * @param {Function} cb callback
     * @return {undefined}
     */
    getBucketIndexes(
        bucketName: string,
        log: werelogs.Logger,
        cb: ArsenalCallback<
            {
                name: string;
                keys: {
                    key: string;
                    order: number;
                }[];
            }[]
        >,
    ) {
        const c = this.getCollection<ObjectMetastoreDocument>(bucketName);
        c.listIndexes()
            .toArray()
            .then(res => cb(null, MongoUtils.indexFormatMongoArrayToObject(res)))
            .catch(err => {
                if (err.codeName === 'NamespaceNotFound') {
                    return cb(errors.NoSuchBucket);
                }

                log.error('getBucketIndexes: error retrieving bucket indexes', {
                    error: err,
                });
                return cb(errors.InternalError);
            });
    }

    getIndexingJobs(log, cb) {
        // list active createIndexes jobs
        this.adminDb!.command({
            currentOp: true,
            $or: [
                { 'op': 'command', 'command.createIndexes': { $exists: true } },
                { op: 'none', msg: /^Index Build/ },
            ],
        })
            .then(res => {
                const jobs: {
                    bucket: string;
                    indexes: {
                        name: any;
                        keys: {
                            key: any;
                            order: any;
                        }[];
                    }[];
                }[] = [];

                for (const j of res.inprog) {
                    jobs.push({
                        bucket: j.command.createIndexes,
                        indexes: MongoUtils.indexFormatMongoArrayToObject(j.command.indexes),
                    });
                }

                return cb(null, jobs);
            })
            .catch(err => {
                log.error('getIndexingJobs: error retrieving current index jobs', {
                    error: err,
                });
                return cb(err);
            });
    }
}

module.exports = MongoClientInterface;
