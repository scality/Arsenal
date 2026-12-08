const assert = require('assert');

const BucketInfo = require('../../../models/BucketInfo').default;

class BucketClientInterface {
    constructor(params, bucketclient, logger) {
        assert(params.bucketdBootstrap.length > 0, 'bucketd bootstrap list is empty');
        const bootstrap = params.bucketdBootstrap;
        const log = params.bucketdLog;
        if (params.https) {
            const { key, cert, ca } = params.https;
            logger.info('bucketclient configuration', {
                bootstrap,
                log,
                https: true,
            });
            this.client = new bucketclient.RESTClient(bootstrap, log, true, key, cert, ca);
        } else {
            logger.info('bucketclient configuration', {
                bootstrap,
                log,
                https: false,
            });
            this.client = new bucketclient.RESTClient(bootstrap, log);
        }
    }

    createBucket(bucketName, bucketMD, log, cb) {
        this.client.createBucket(bucketName, log.getSerializedUids(), bucketMD.serialize(), cb);
        return null;
    }

    getBucketAttributes(bucketName, log, cb) {
        this.client.getBucketAttributes(bucketName, log.getSerializedUids(), (err, data, raftSessionId) => {
            if (err) {
                return cb(err);
            }
            return cb(err, BucketInfo.deSerialize(data), raftSessionId);
        });
        return null;
    }

    getBucketAndObject(bucketName, objName, params, log, cb) {
        this.client.getBucketAndObject(
            bucketName,
            objName,
            log.getSerializedUids(),
            (err, data, raftSessionId) => {
                if (err && !err.is.NoSuchKey && !err.is.ObjNotFound) {
                    return cb(err);
                }
                return cb(null, JSON.parse(data), raftSessionId);
            },
            params,
        );
        return null;
    }

    getRaftBuckets(raftId, log, cb) {
        return this.client.getRaftBuckets(raftId, log.getSerializedUids(), (err, data) => {
            if (err) {
                return cb(err);
            }
            return cb(null, JSON.parse(data));
        });
    }

    putBucketAttributes(bucketName, bucketMD, log, cb) {
        this.client.putBucketAttributes(bucketName, log.getSerializedUids(), bucketMD.serialize(), cb);
        return null;
    }

    deleteBucket(bucketName, log, cb) {
        this.client.deleteBucket(bucketName, log.getSerializedUids(), cb);
        return null;
    }

    putObject(bucketName, objName, objVal, params, log, cb) {
        this.client.putObject(bucketName, objName, JSON.stringify(objVal), log.getSerializedUids(), cb, params);
        return null;
    }

    /**
     * Notify bucketd that a multipart upload has been aborted
     *
     * This is sent as an empty object PUT on the MPU destination key,
     * flagged with "isAbort" and tagged with the MPU uploadId as
     * "replayId": bucketd does not store anything for it.
     *
     * @param {string} bucketName - MPU destination bucket name
     * @param {string} objectKey - MPU destination object key
     * @param {string} replayId - replay ID of the aborted MPU (its uploadId)
     * @param {werelogs.RequestLogger} log - request logger
     * @param {function} cb - callback(err)
     * @returns {null} -
     */
    abortMPU(bucketName, objectKey, replayId, log, cb) {
        return this.putObject(
            bucketName,
            objectKey,
            {},
            {
                isAbort: true,
                replayId,
            },
            log,
            cb,
        );
    }

    getObject(bucketName, objName, params, log, cb) {
        this.client.getObject(
            bucketName,
            objName,
            log.getSerializedUids(),
            (err, data) => {
                if (err) {
                    return cb(err);
                }
                return cb(err, JSON.parse(data));
            },
            params,
        );
        return null;
    }

    deleteObject(bucketName, objName, params, log, cb, originOp) {
        if (originOp) {
            if (!params) {
                params = {};
            }
            params.originOp = originOp;
            if (params.overheadField) {
                // new array as params.overheadField is a reused constant from cloudserver
                params.overheadField = params.overheadField.concat(['originOp']);
            } else {
                params.overheadField = ['originOp'];
            }
        }
        this.client.deleteObject(bucketName, objName, log.getSerializedUids(), cb, params);
        return null;
    }

    listObject(bucketName, params, log, cb) {
        this.client.listObject(bucketName, log.getSerializedUids(), params, (err, data) => {
            if (err) {
                return cb(err);
            }
            return cb(err, JSON.parse(data));
        });
        return null;
    }

    listLifecycleObject(bucketName, params, log, cb) {
        this.client.listObject(bucketName, log.getSerializedUids(), params, (err, data) => {
            if (err) {
                return cb(err);
            }
            return cb(null, JSON.parse(data));
        });
        return null;
    }

    listMultipartUploads(bucketName, params, log, cb) {
        this.client.listObject(bucketName, log.getSerializedUids(), params, (err, data) => {
            if (err) {
                return cb(err);
            }
            return cb(null, JSON.parse(data));
        });
        return null;
    }

    _analyzeHealthFailure(log, callback) {
        let doFail = false;
        const reason = {
            msg: 'Map is available and failure ratio is acceptable',
        };

        // The healthCheck exposed by Bucketd is a light one, we need
        // to inspect all the RaftSession's statuses to make sense of
        // it:
        return this.client.getAllRafts(
            undefined,
            (error, payload) => {
                let statuses;
                try {
                    statuses = JSON.parse(payload);
                } catch {
                    doFail = true;
                    reason.msg = 'could not interpret status: invalid payload';
                    // Can't do anything anymore if we fail here. return.
                    return callback(doFail, reason);
                }

                const reducer = (acc, payload) => acc + !payload.connectedToLeader;
                reason.ratio = statuses.reduce(reducer, 0) / statuses.length;
                /* NOTE FIXME/TODO: acceptableRatio could be configured later on */
                reason.acceptableRatio = 0.5;
                /* If the RaftSession 0 (map) does not work, fail anyways */
                if (!doFail && !statuses[0].connectedToLeader) {
                    doFail = true;
                    reason.msg = 'Bucket map unavailable';
                }
                if (!doFail && reason.ratio > reason.acceptableRatio) {
                    doFail = true;
                    reason.msg = 'Ratio of failing Raft Sessions is too high';
                }
                return callback(doFail, reason);
            },
            log,
        );
    }

    /*
     * Bucketd offers a behavior that diverges from other sub-components on the
     * healthCheck: If any of the pieces making up the bucket storage fail (ie:
     * if any Raft Session is down), bucketd returns a 500 for the healthCheck.
     *
     * As seen in S3C-1412, this may become an issue for S3, whenever the
     * system is only partly failing.
     *
     * This means that S3 needs to analyze the situation, and interpret this
     * status depending on the analysis. S3 will then assess the situation as
     * critical (and consider it a failure), or not (and consider it a success
     * anyways, thus not diverging from the healthCheck behavior of other
     * components).
     */
    checkHealth(implName, log, cb) {
        return this.client.healthcheck(log, (err, result) => {
            const respBody = {};
            if (err) {
                return this._analyzeHealthFailure(
                    log,
                    (failure, reason) => {
                        const message = reason.msg;
                        // Remove 'msg' from the reason payload.

                        reason.msg = undefined;
                        respBody[implName] = {
                            code: 200,
                            message, // Provide interpreted reason msg
                            body: reason, // Provide analysis data
                        };
                        if (failure) {
                            // Setting the `error` field is how the healthCheck
                            // logic interprets it as an error. Don't forget it !
                            respBody[implName].error = err;
                            respBody[implName].code = err.code; // original error
                        }
                        // error returned as null so async parallel doesn't return
                        // before all backends are checked
                        return cb(null, respBody);
                    },
                    log,
                );
            }
            const parseResult = JSON.parse(result);
            respBody[implName] = {
                code: 200,
                message: 'OK',
                body: parseResult,
            };
            return cb(null, respBody);
        });
    }
}

module.exports = BucketClientInterface;
