import * as querystring from 'querystring';
import { parseRequestTarget } from '../utils/requestUrl';
import * as http from 'http';
import { eachSeries } from 'async';

import type { Logger, RequestLogger } from 'werelogs';

import * as ipCheck from '../ipCheck';
import errors, { ArsenalError, errorInstances } from '../errors';
import * as constants from '../constants';
import DataWrapper from '../storage/data/DataWrapper';
import StatsClient from '../metrics/StatsClient';
import { objectKeyByteLimit } from '../constants';
import { type ArsenalRequest } from '../types/ArsenalRequest';
const jsutil = require('../jsutil');

const ALLOW_INVALID_META_HEADERS = !!process.env.ALLOW_INVALID_META_HEADERS;

let serverHeaderValue = 'S3 Server';

export function setServerHeader(value: string) {
    serverHeaderValue = value;
}

/**
 * Build a request logger for an incoming request, seeding the werelogs UID
 * chain from the `x-scal-request-uids` header when it carries a usable value.
 */
export function newRequestLoggerFromRequest(logger: Logger, req: http.IncomingMessage): RequestLogger {
    const reqUids = req.headers['x-scal-request-uids'];
    if (typeof reqUids !== 'string' || reqUids.length === 0 || reqUids.length >= constants.maxRequestUidsLength) {
        return logger.newRequestLogger();
    }
    return logger.newRequestLoggerFromSerializedUids(reqUids);
}

function storeServerAccessLogFields(
    res: http.ServerResponse,
    endTurnAroundTime: bigint,
    errorCode?: string,
    bytesSent?: number,
) {
    // @ts-expect-error
    if (res.serverAccessLog) {
        // @ts-expect-error
        res.serverAccessLog.errorCode = errorCode;
        // @ts-expect-error
        res.serverAccessLog.endTurnAroundTime = endTurnAroundTime;
        // @ts-expect-error
        res.serverAccessLog.bytesSent = bytesSent;
    }
}

export type CallApiMethod = (
    methodName: string,
    request: ArsenalRequest,
    response: http.ServerResponse,
    log: RequestLogger,
    callback: (err: ArsenalError | Error | null, ...data: any[]) => void,
) => void;

/**
 * Signature that every response backend gives to its success answer.
 * The optional censor gets the body and returns the string to put in
 * the trace line. A backend that does not trace the body ignores it.
 */
type OkResponse = (
    payload: string,
    response: http.ServerResponse,
    log: RequestLogger,
    additionalHeaders?: Record<string, string> | null,
    censor?: (payload: string) => string,
) => http.ServerResponse;

interface VaultClientError {
    code: string | number;
    description: string;
}

/**
 * Convert an error to an ArsenalError instance
 * @param err - Error to convert
 * @returns ArsenalError instance
 */
export function toArsenalError(err: ArsenalError | VaultClientError | Error): ArsenalError {
    if (err instanceof ArsenalError) {
        return err;
    }
    // For known error types, return the error instance as-is; otherwise, wrap it in an InternalError.
    // - VaultClient errors identify their type via the `code` property.
    // - ArsenalErrors received from external services (e.g., Metadata) use the `message` property for the error type.
    return (
        errorInstances[(err as Error).message || (err as VaultClientError).code] ||
        errorInstances.InternalError.customizeDescription(
            (err as Error).message || (err as VaultClientError).description || errorInstances.InternalError.description,
        )
    );
}

/**
 * setCommonResponseHeaders - Set HTTP response headers
 * @param headers - key and value of new headers to add
 * @param response - http response object
 * @param log - Werelogs logger
 * @return response - response object with additional headers
 */
export function setCommonResponseHeaders(
    headers: Record<string, string> | undefined | null,
    response: http.ServerResponse,
    log: RequestLogger,
) {
    if (headers && typeof headers === 'object') {
        log.trace('setting response headers', { headers });
        Object.keys(headers).forEach(key => {
            if (headers[key] !== undefined) {
                try {
                    response.setHeader(key, headers[key]);
                } catch (e: any) {
                    log.debug('header can not be added to the response', {
                        header: headers[key],
                        error: e.stack,
                        method: 'setCommonResponseHeaders',
                    });
                }
            }
        });
    }
    response.setHeader('server', serverHeaderValue);
    // to be expanded in further implementation of logging of requests
    response.setHeader('x-amz-id-2', log.getSerializedUids());
    response.setHeader('x-amz-request-id', log.getSerializedUids());
    return response;
}
/**
 * okHeaderResponse - Response with only headers, no body
 * @param headers - key and value of new headers to add
 * @param response - http response object
 * @param httpCode -- http response code
 * @param log - Werelogs logger
 * @return response - response object with additional headers
 */
export function okHeaderResponse(
    headers: Record<string, string> | undefined | null,
    response: http.ServerResponse,
    httpCode: number,
    log: RequestLogger,
) {
    setCommonResponseHeaders(headers, response, log);
    log.debug('response http code', { httpCode });
    response.writeHead(httpCode);
    storeServerAccessLogFields(response, process.hrtime.bigint());
    return response.end(() => {
        log.end().info('responded to request', {
            httpCode: response.statusCode,
        });
    });
}

export const XMLResponseBackend = {
    /**
     * okXMLResponse - Response with XML body
     * @param xml - XML body as string
     * @param response - http response object
     * @param log - Werelogs logger
     * @param additionalHeaders -- additional headers to add
     *   to response
     * @param censor -- ignored. The XML trace line holds the body as it is.
     * @return response - response object with additional headers
     */
    okResponse: function okXMLResponse(
        xml: string,
        response: http.ServerResponse,
        log: RequestLogger,
        additionalHeaders?: Record<string, string> | null,
    ) {
        const bytesSent = Buffer.byteLength(xml);
        log.trace('sending success xml response');
        log.addDefaultFields({
            bytesSent,
        });
        setCommonResponseHeaders(additionalHeaders, response, log);
        response.writeHead(200, { 'Content-type': 'application/xml' });
        log.trace('xml response', { xml });
        storeServerAccessLogFields(response, process.hrtime.bigint(), undefined, bytesSent);
        return response.end(xml, 'utf8', () => {
            log.end().info('responded with XML', {
                httpCode: response.statusCode,
            });
        });
    } satisfies OkResponse,

    errorResponse: function errorXMLResponse(
        errCode: ArsenalError | Error,
        response: http.ServerResponse,
        log: RequestLogger,
        corsHeaders?: Record<string, string> | null,
    ) {
        const error = toArsenalError(errCode);
        setCommonResponseHeaders(corsHeaders, response, log);

        // early return to avoid extra headers and XML data
        if (error.code === 304) {
            response.writeHead(error.code);
            storeServerAccessLogFields(response, process.hrtime.bigint(), error.message);
            return response.end('', 'utf8', () => {
                log.end().info('responded with empty body', {
                    httpCode: response.statusCode,
                });
            });
        }

        log.trace('sending error xml response', { error });
        /*
         <?xml version="1.0" encoding="UTF-8"?>
         <Error>
            <Code>NoSuchKey</Code>
            <Message>The resource you requested does not exist</Message>
            <Resource>/mybucket/myfoto.jpg</Resource>
            <RequestId>4442587FB7D0A2F9</RequestId>
         </Error>
        */
        const xml: string[] = [];
        xml.push(
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<Error>',
            `<Code>${error.message}</Code>`,
            `<Message>${error.description}</Message>`,
        );
        const invalidArguments = error.metadata.get('invalidArguments') || [];
        invalidArguments.forEach((invalidArgument, index) => {
            const counter = index + 1;
            const { ArgumentName, ArgumentValue } = invalidArgument as any;
            xml.push(`<ArgumentName${counter}>${ArgumentName}</ArgumentName${counter}>`);
            xml.push(`<ArgumentValue${counter}>${ArgumentValue}</ArgumentValue${counter}>`);
        });
        xml.push('<Resource></Resource>', `<RequestId>${log.getSerializedUids()}</RequestId>`, '</Error>');
        const xmlStr = xml.join('');
        const bytesSent = Buffer.byteLength(xmlStr);
        log.addDefaultFields({ bytesSent });
        response.writeHead(error.code, {
            'Content-Type': 'application/xml',
            'Content-Length': bytesSent,
        });
        storeServerAccessLogFields(response, process.hrtime.bigint(), error.message, bytesSent);
        return response.end(xmlStr, 'utf8', () => {
            log.end().info('responded with error XML', {
                httpCode: response.statusCode,
            });
        });
    },
};

export const JSONResponseBackend = {
    /**
     * okJSONResponse - Response with JSON body
     * @param json - JSON body as string
     * @param response - http response object
     * @param log - Werelogs logger
     * @param additionalHeaders -- additional headers to add
     *   to response
     * @param censor -- optional function that gets the JSON body and
     *   returns the string to put in the trace line in place of the body.
     *   If it throws, the trace line holds no body. The response body is
     *   never changed.
     * @return response - response object with additional headers
     */
    okResponse: function okJSONResponse(
        json: string,
        response: http.ServerResponse,
        log: RequestLogger,
        additionalHeaders?: Record<string, string> | null,
        censor?: (json: string) => string,
    ) {
        let traced: { json: string } | { censorFailed: true } = { json };
        if (censor) {
            try {
                traced = { json: censor(json) };
            } catch {
                traced = { censorFailed: true };
            }
        }
        const bytesSent = Buffer.byteLength(json);
        log.addDefaultFields({ bytesSent });
        setCommonResponseHeaders(additionalHeaders, response, log);
        response.writeHead(200, { 'Content-type': 'application/json' });
        log.trace('sending success json response', traced);
        storeServerAccessLogFields(response, process.hrtime.bigint(), undefined, bytesSent);
        return response.end(json, 'utf8', () => {
            log.end().info('responded with JSON', {
                httpCode: response.statusCode,
            });
        });
    } satisfies OkResponse,

    errorResponse: function errorJSONResponse(
        errCode: ArsenalError | Error,
        response: http.ServerResponse,
        log: RequestLogger,
        corsHeaders?: Record<string, string> | null,
    ) {
        const error = toArsenalError(errCode);
        log.trace('sending error json response', { errCode });

        /*
        {
            "code": "NoSuchKey",
            "message": "The resource you requested does not exist",
            "resource": "/mybucket/myfoto.jpg",
            "requestId": "4442587FB7D0A2F9"
        }
        */
        const invalidArguments = error.metadata.get('invalidArguments') || [];
        const invalids = invalidArguments.reduce((acc, invalidArgument, index) => {
            const counter = index + 1;
            const { ArgumentName, ArgumentValue } = invalidArgument as any;
            const name = `ArgumentName${counter}`;
            const value = `ArgumentValue${counter}`;
            return { ...acc, [name]: ArgumentName, [value]: ArgumentValue };
        }, {});
        const data = JSON.stringify({
            code: error.message,
            message: error.description,
            ...invalids,
            resource: null,
            requestId: log.getSerializedUids(),
        });
        const bytesSent = Buffer.byteLength(data);
        log.addDefaultFields({ bytesSent });
        setCommonResponseHeaders(corsHeaders, response, log);
        response.writeHead(error.code, {
            'Content-Type': 'application/json',
            'Content-Length': bytesSent,
        });
        storeServerAccessLogFields(response, process.hrtime.bigint(), error.message, bytesSent);
        return response.end(data, 'utf8', () => {
            log.end().info('responded with error JSON', {
                httpCode: response.statusCode,
            });
        });
    },
};

/**
 * Modify response headers for an objectGet or objectHead request
 * @param overrideParams - parameters in this object override common
 * headers. These are extracted from the request's query object
 * @param resHeaders - object with common response headers
 * @param response - router's response object
 * @param range  - range in form of [start, end]
 * or undefined if no range header
 * @param log - Werelogs logger
 * @return response - modified response object
 */
function okContentHeadersResponse(
    overrideParams: Record<string, string>,
    resHeaders: Record<string, string>,
    response: http.ServerResponse,
    range: [number, number] | undefined,
    log: RequestLogger,
) {
    const addHeaders: Record<string, string> = {};
    if (ALLOW_INVALID_META_HEADERS) {
        const headersArr = Object.keys(resHeaders);
        const length = headersArr.length;
        for (let i = 0; i < length; i++) {
            const headerName = headersArr[i];
            if (headerName.startsWith('x-amz-')) {
                const translatedHeaderName = headerName.replace(/\//g, '|+2f');
                resHeaders[translatedHeaderName] = resHeaders[headerName];
                if (translatedHeaderName !== headerName) {
                    delete resHeaders[headerName];
                }
            }
        }
    }

    Object.assign(addHeaders, resHeaders);

    if (overrideParams['response-content-type']) {
        addHeaders['Content-Type'] = overrideParams['response-content-type'];
    }
    if (overrideParams['response-content-language']) {
        addHeaders['Content-Language'] = overrideParams['response-content-language'];
    }
    if (overrideParams['response-expires']) {
        addHeaders.Expires = overrideParams['response-expires'];
    }
    if (overrideParams['response-cache-control']) {
        addHeaders['Cache-Control'] = overrideParams['response-cache-control'];
    }
    if (overrideParams['response-content-disposition']) {
        addHeaders['Content-Disposition'] = overrideParams['response-content-disposition'];
    }
    if (overrideParams['response-content-encoding']) {
        addHeaders['Content-Encoding'] = overrideParams['response-content-encoding'];
    }
    setCommonResponseHeaders(addHeaders, response, log);
    return response;
}

// TODO: Server access logs fields are not recorded.
function retrieveDataAzure(
    locations: unknown[],
    // TODO ARSN-174 type check missing
    retrieveDataParams: any,
    response: http.ServerResponse,
    logger: RequestLogger,
) {
    const errorHandlerFn = () => {
        response.socket?.destroy();
    };
    const current = locations.shift();

    response.on('error', () => {
        logger.error('error piping data from source');
        errorHandlerFn();
    });
    const { client, implName, config, kms, metadata, locStorageCheckFn, vault } = retrieveDataParams;
    const data = new DataWrapper(client, implName, config, kms, metadata, locStorageCheckFn, vault);
    return data.get(current, response, logger, (err: Error | null) => {
        if (err) {
            logger.error('failed to get object from source', {
                error: err,
                method: 'retrieveData',
                backend: 'Azure',
            });
            return errorHandlerFn();
        }
        return undefined;
    });
}

export function retrieveData(
    locations: any[],
    retrieveDataParams: any,
    response: http.ServerResponse,
    // When data is streamed, we can have errors
    // when retrieving the data from the storage.
    // As such, we must send the header as soon as
    // we confirmed data backend availability for
    // the requested key.
    httpCodeOnSucess: number,
    log: RequestLogger,
) {
    if (locations.length === 0) {
        storeServerAccessLogFields(response, process.hrtime.bigint());
        return response.end();
    }
    if (locations[0].azureStreamingOptions) {
        return retrieveDataAzure(locations, retrieveDataParams, response, log);
    }
    // response is of type http.ServerResponse
    let responseDestroyed = false;
    let currentStream: http.IncomingMessage | null = null; // reference to the stream we are reading from
    const _destroyResponse = () => {
        // destroys the socket if available
        response.destroy();
        responseDestroyed = true;
    };

    const _destroyReadable = (readable: http.IncomingMessage | null) => {
        // s3-data sends Readable stream only which does not implement destroy
        if (readable && readable.destroy) {
            readable.destroy();
        }
    };

    // the S3-client might close the connection while we are processing it
    response.once('close', () => {
        responseDestroyed = true;
        _destroyReadable(currentStream);
    });

    let first_byte_sent_timestamp: bigint = process.hrtime.bigint();

    const { client, implName, config, kms, metadata, locStorageCheckFn, vault } = retrieveDataParams;
    const data = new DataWrapper(client, implName, config, kms, metadata, locStorageCheckFn, vault);
    return eachSeries(
        locations,
        (current, next) =>
            data.get(current, response, log, (err: Error, readable: http.IncomingMessage) => {
                const cbOnce = jsutil.once(next);
                // NB: readable is of IncomingMessage type
                if (err) {
                    // In this case, we do not destroy the response:
                    // nothing was sent to the client yet, so we
                    // can return a proper error.
                    log.error('failed to get object', {
                        error: err,
                        method: 'retrieveData',
                    });
                    _destroyReadable(readable);
                    return cbOnce(err);
                }
                // response.isclosed is set by the S3 server. Might happen if
                // the S3-client closes the connection before the first request
                // to the backend is started.
                // @ts-expect-error
                if (responseDestroyed || response.isclosed) {
                    log.debug('response destroyed before readable could stream');
                    _destroyReadable(readable);
                    const responseErr = new Error();
                    // @ts-ignore
                    responseErr.code = 'ResponseError';
                    responseErr.message = 'response closed by client request before all data sent';
                    return cbOnce(responseErr);
                }
                // readable stream successfully consumed
                readable.on('end', () => {
                    currentStream = null;
                    log.debug('readable stream end reached');
                    return cbOnce();
                });
                // errors on server side with readable stream
                readable.on('error', err => {
                    log.error('error piping data from source', { error: err });
                    _destroyResponse();
                    return cbOnce(err);
                });
                // At this point, we assume that the data backend is available.
                // We write the http headers before piping the data to the
                // response object.
                // Any subsequent error leads to destror deletion.
                if (!response.headersSent) {
                    response.writeHead(httpCodeOnSucess);
                    first_byte_sent_timestamp = process.hrtime.bigint();
                }
                // TODO ARSN-474: can this be moved above, so we
                // do not need to call _destroyReadable in the error case
                // in the callback of data.get()? The 'close' event is not
                // called if 'end' is.
                currentStream = readable;

                return readable.pipe(response, { end: false });
            }),
        err => {
            currentStream = null;
            storeServerAccessLogFields(
                response,
                first_byte_sent_timestamp,
                err?.message || undefined,
                _computeContentLengthFromLocation(locations),
            );
            if (err) {
                if (!response.headersSent) {
                    XMLResponseBackend.errorResponse(errors.ServiceUnavailable, response, log);
                    return;
                }
                if (!responseDestroyed) {
                    _destroyResponse();
                }
                log.end().error('aborting response due to error', { err });
                return;
            }
            response.end(() => {
                log.end().info('responded with streamed content', {
                    httpCode: response.statusCode,
                });
            });
        },
    );
}

type ResponseBackend = {
    errorResponse: typeof XMLResponseBackend.errorResponse;
    okResponse: OkResponse;
};

function _responseBody(
    responseBackend: ResponseBackend,
    errCode: ArsenalError | Error | null | undefined,
    payload: string | null,
    response: http.ServerResponse,
    log: RequestLogger,
    additionalHeaders?: Record<string, string> | null,
    censor?: (payload: string) => string,
) {
    if (errCode && !response.headersSent) {
        return responseBackend.errorResponse(errCode, response, log, additionalHeaders);
    }
    if (!response.headersSent && payload) {
        return responseBackend.okResponse(payload, response, log, additionalHeaders, censor);
    }
    return undefined;
}

function _computeContentLengthFromLocation(dataLocations: { size: string | number }[]) {
    return dataLocations.reduce<number | undefined>((sum, location) => {
        if (sum !== undefined) {
            if (typeof location.size === 'number') {
                return sum + location.size;
            } else if (typeof location.size === 'string') {
                return sum + parseInt(location.size, 10);
            }
        }
        return undefined;
    }, 0);
}

function _contentLengthMatchesLocations(contentLength: string, dataLocations: { size: string | number }[]) {
    const sumSizes = _computeContentLengthFromLocation(dataLocations);
    return sumSizes === undefined || sumSizes === Number.parseInt(contentLength, 10);
}

/**
 * @param errCode - S3 error Code
 * @param xml - xml body as string conforming to S3's spec.
 * @param response - router's response object
 * @param log - Werelogs logger
 * @param [additionalHeaders] - additionalHeaders to add
 * to response
 * @return - error or success response utility
 */
export function responseXMLBody(
    errCode: ArsenalError | Error | null | undefined,
    xml: string | null,
    response: http.ServerResponse,
    log: RequestLogger,
    additionalHeaders?: Record<string, string>,
) {
    return _responseBody(XMLResponseBackend, errCode, xml, response, log, additionalHeaders);
}

/**
 * @param errCode - S3 error Code
 * @param json - JSON body as string conforming to S3's spec.
 * @param response - router's response object
 * @param log - Werelogs logger
 * @param [additionalHeaders] - additionalHeaders to add
 * to response
 * @param [censor] - for a success answer only: gets the JSON body and
 * returns the string that the trace line holds in place of the body
 * @return - error or success response utility
 */
export function responseJSONBody(
    errCode: ArsenalError | null | undefined,
    json: string | null,
    response: http.ServerResponse,
    log: RequestLogger,
    additionalHeaders?: Record<string, string> | null,
    censor?: (json: string) => string,
) {
    return _responseBody(JSONResponseBackend, errCode, json, response, log, additionalHeaders, censor);
}

/**
 * @param errCode - S3 error Code
 * @param resHeaders - headers to be set for the response
 * @param response - router's response object
 * @param httpCode - httpCode to set in response
 *   If none provided, defaults to 200.
 * @param log - Werelogs logger
 * @return - error or success response utility
 */
export function responseNoBody(
    errCode: ArsenalError | Error | null,
    resHeaders: Record<string, string> | null,
    response: http.ServerResponse,
    httpCode = 200,
    log: RequestLogger,
) {
    if (errCode && !response.headersSent) {
        return XMLResponseBackend.errorResponse(errCode, response, log, resHeaders);
    }
    if (!response.headersSent) {
        return okHeaderResponse(resHeaders, response, httpCode, log);
    }
    storeServerAccessLogFields(response, process.hrtime.bigint());
    return undefined;
}

/**
 * @param errCode - S3 error Code
 * @param overrideParams - parameters in this object override
 * common headers. These are extracted from the request's query object
 * @param resHeaders - headers to be set for the response
 * @param response - router's response object
 * @param log - Werelogs logger
 * @return - router's response object
 */
export function responseContentHeaders(
    errCode: ArsenalError | Error | null,
    overrideParams: Record<string, string>,
    resHeaders: Record<string, string>,
    response: http.ServerResponse,
    log: RequestLogger,
) {
    if (errCode && !response.headersSent) {
        return XMLResponseBackend.errorResponse(errCode, response, log, resHeaders);
    }
    if (!response.headersSent) {
        // Undefined added as an argument since need to send range to
        // okContentHeadersResponse in responseStreamData
        okContentHeadersResponse(overrideParams, resHeaders, response, undefined, log);
        log.debug('response http code', { httpCode: 200 });
        response.writeHead(200);
    }

    storeServerAccessLogFields(response, process.hrtime.bigint());
    return response.end(() => {
        log.end().info('responded with content headers', {
            httpCode: response.statusCode,
        });
    });
}

/**
 * @param errCode - S3 error Code
 * @param overrideParams - parameters in this object override
 * common headers. These are extracted from the request's query object
 * @param resHeaders - headers to be set for the response
 * @param dataLocations --
 *   - array of locations to get streams from sproxyd
 *   - null if no data for object and only metadata
 * @param retrieveDataParams - params to create instance of data
 * retrieval function
 * @param response - response sent to the client
 * @param range - range in format of [start, end]
 * if range header contained in request or undefined if not
 * @param log - Werelogs logger
 */
export function responseStreamData(
    errCode: ArsenalError | Error | null,
    overrideParams: Record<string, string>,
    resHeaders: Record<string, string>,
    dataLocations: { size: string | number }[],
    retrieveDataParams: any,
    response: http.ServerResponse,
    range: [number, number] | undefined,
    log: RequestLogger,
) {
    if (errCode && !response.headersSent) {
        return XMLResponseBackend.errorResponse(errCode, response, log, resHeaders);
    }
    if (dataLocations !== null && !response.headersSent) {
        // sanity check of content length against individual data
        // locations to fetch
        const contentLength = resHeaders && resHeaders['Content-Length'];
        if (contentLength !== undefined && !_contentLengthMatchesLocations(contentLength, dataLocations)) {
            log.error('logic error: total length of fetched data locations does not match returned content-length', {
                contentLength,
                dataLocations,
            });
            return XMLResponseBackend.errorResponse(errors.InternalError, response, log, resHeaders);
        }
    }
    if (!response.headersSent) {
        // Prepare the headers, but do not send them
        // as errors might still happen when retrieving the data
        okContentHeadersResponse(overrideParams, resHeaders, response, range, log);
    }
    if (dataLocations === null || _computeContentLengthFromLocation(dataLocations) === 0) {
        storeServerAccessLogFields(response, process.hrtime.bigint());
        return response.end(() => {
            log.end().info('responded with only metadata', {
                httpCode: response.statusCode,
            });
        });
    }
    return retrieveData(dataLocations, retrieveDataParams, response, range ? 206 : 200, log);
}

/**
 * @param err -- arsenal error object
 * @param dataLocations --
 *   - array of locations to get streams from backend
 * @param retrieveDataParams - params to create instance of
 * data retrieval function
 * @param response - response sent to the client
 * @param corsHeaders - CORS-related response headers
 * @param log - Werelogs logger
 */
export function streamUserErrorPage(
    err: ArsenalError | Error,
    dataLocations: { size: string | number }[],
    retrieveDataParams: any,
    response: http.ServerResponse,
    corsHeaders: Record<string, string>,
    log: RequestLogger,
) {
    const error = toArsenalError(err);
    // Prepare the headers, but do not send them
    // as errors might still happen when retrieving the data
    setCommonResponseHeaders(corsHeaders, response, log);
    response.setHeader('x-amz-error-code', error.message);
    response.setHeader('x-amz-error-message', error.description);
    response.setHeader('Content-type', 'text/html');
    return retrieveData(dataLocations, retrieveDataParams, response, error.code, log);
}

/**
 * @param err - arsenal error object
 * @param userErrorPageFailure - whether there was a failure
 * retrieving the user's error page
 * @param bucketName - bucketName from request
 * @param response - response sent to the client
 * @param corsHeaders - CORS-related response headers
 * @param log - Werelogs logger
g */
export function errorHtmlResponse(
    err: ArsenalError | Error,
    userErrorPageFailure: boolean,
    bucketName: string | undefined,
    response: http.ServerResponse,
    corsHeaders: Record<string, string> | null,
    log: RequestLogger,
) {
    const error = toArsenalError(err);
    log.trace('sending generic html error page', { error });
    setCommonResponseHeaders(corsHeaders, response, log);
    response.writeHead(error.code, { 'Content-type': 'text/html' });
    const html: string[] = [];
    // response.statusMessage will provide standard message for status
    // code so much set response status code before creating html
    html.push(
        '<html>',
        '<head>',
        `<title>${error.code} ${response.statusMessage}</title>`,
        '</head>',
        '<body>',
        `<h1>${error.code} ${response.statusMessage}</h1>`,
        '<ul>',
        `<li>Code: ${error.message}</li>`,
        `<li>Message: ${error.description}</li>`,
    );

    if (!userErrorPageFailure && bucketName) {
        html.push(`<li>BucketName: ${bucketName}</li>`);
    }
    html.push(
        `<li>RequestId: ${log.getSerializedUids()}</li>`,
        // AWS response contains HostId here.
        // TODO: consider adding
        '</ul>',
    );
    if (userErrorPageFailure) {
        html.push(
            '<h3>An Error Occurred While Attempting ',
            'to Retrieve a Custom ',
            'Error Document</h3>',
            '<ul>',
            `<li>Code: ${error.message}</li>`,
            `<li>Message: ${error.description}</li>`,
            '</ul>',
        );
    }
    html.push('<hr/>', '</body>', '</html>');

    const body = html.join('');
    storeServerAccessLogFields(response, process.hrtime.bigint(), error.message, body.length);
    return response.end(body, 'utf8', () => {
        log.end().info('responded with error html', {
            httpCode: response.statusCode,
        });
    });
}

/**
 * @param err - arsenal error object
 * @param response - response sent to the client
 * @param corsHeaders - CORS-related response headers
 * @param log - Werelogs logger
 */
export function errorHeaderResponse(
    err: ArsenalError | Error,
    response: http.ServerResponse,
    corsHeaders: Record<string, string>,
    log: RequestLogger,
) {
    const error = toArsenalError(err);
    log.trace('sending error header response', { error });
    setCommonResponseHeaders(corsHeaders, response, log);
    response.setHeader('x-amz-error-code', error.message);
    response.setHeader('x-amz-error-message', error.description);
    response.writeHead(error.code);
    storeServerAccessLogFields(response, process.hrtime.bigint(), error.message);
    return response.end(() => {
        log.end().info('responded with error headers', {
            httpCode: response.statusCode,
        });
    });
}

/**
 * redirectRequest - redirectRequest based on rule
 * @param routingInfo - info for routing
 * @param [routingInfo.hostName] - redirect host
 * @param [routingInfo.protocol] - protocol for redirect
 * (http or https)
 * @param [routingInfo.httpRedirectCode] - redirect http code
 * @param [routingInfo.replaceKeyPrefixWith] - repalcement prefix
 * @param [routingInfo.replaceKeyWith] - replacement key
 * @param [routingInfo.prefixFromRule] - key prefix to be replaced
 * @param [routingInfo.justPath] - whether to just send the
 * path as the redirect location header rather than full protocol plus
 * hostname plus path (AWS only sends path when redirect is based on
 * x-amz-website-redirect-location header and redirect is to key in
 * same bucket)
 * @param [routingInfo.redirectLocationHeader] - whether redirect
 * rule came from an x-amz-website-redirect-location header
 * @param objectKey - key name (may have been modified in
 * websiteGet api to include index document)
 * @param encrypted - whether request was https
 * @param response - response object
 * @param hostHeader - host sent in original request.headers
 * @param corsHeaders - CORS-related response headers
 * @param log - Werelogs instance
 */
export function redirectRequest(
    routingInfo: {
        hostName?: string;
        protocol?: string;
        httpRedirectCode?: number;
        replaceKeyPrefixWith?: string;
        replaceKeyWith?: string;
        prefixFromRule?: string;
        justPath?: boolean;
        redirectLocationHeader?: boolean;
    },
    objectKey: string,
    encrypted: boolean,
    response: http.ServerResponse,
    hostHeader: string,
    corsHeaders: Record<string, string>,
    log: RequestLogger,
) {
    const {
        justPath,
        redirectLocationHeader,
        hostName,
        protocol,
        httpRedirectCode,
        replaceKeyPrefixWith,
        replaceKeyWith,
        prefixFromRule,
    } = routingInfo;

    const redirectProtocol = protocol || encrypted ? 'https' : 'http';
    const redirectCode = httpRedirectCode || 301;
    const redirectHostName = hostName || hostHeader;

    setCommonResponseHeaders(corsHeaders, response, log);

    let redirectKey = objectKey;
    // will only have either replaceKeyWith defined or replaceKeyPrefixWith
    // defined.  not both and might have neither
    if (replaceKeyWith !== undefined) {
        redirectKey = replaceKeyWith;
    }
    if (replaceKeyPrefixWith !== undefined) {
        if (prefixFromRule !== undefined) {
            // if here with prefixFromRule defined, means that
            // passed condition
            // and objectKey starts with this prefix.  replace just first
            // instance in objectKey with the replaceKeyPrefixWith value
            redirectKey = objectKey.replace(prefixFromRule, replaceKeyPrefixWith);
        } else {
            redirectKey = replaceKeyPrefixWith + objectKey;
        }
    }
    let redirectLocation = justPath ? `/${redirectKey}` : `${redirectProtocol}://${redirectHostName}/${redirectKey}`;
    if (!redirectKey && redirectLocationHeader && redirectLocation !== '/') {
        // remove hanging slash
        redirectLocation = redirectLocation.slice(0, -1);
    }
    log.end().info('redirecting request', {
        httpCode: redirectCode,
        redirectLocation: hostName,
    });
    response.writeHead(redirectCode, {
        Location: redirectLocation,
    });
    storeServerAccessLogFields(response, process.hrtime.bigint());
    response.end();
    return undefined;
}

/**
 * redirectRequestOnError - redirect with an error body
 * @param err - arsenal error object
 * @param method - HTTP method
 * @param routingInfo - info for routing
 * @param [routingInfo.withError] - flag to differentiate from routing rules
 * @param [routingInfo.location] - location header
 * @param dataLocations --
 *   - array of locations to get streams from backend
 * @param retrieveDataParams - params to create instance of
 * data retrieval function
 * @param response - response object
 * @param corsHeaders - CORS-related response headers
 * @param log - Werelogs instance
 */
export function redirectRequestOnError(
    err: ArsenalError | Error,
    method: 'HEAD' | 'GET',
    routingInfo: {
        withError: true;
        location: string;
    },
    dataLocations: { size: string | number }[] | null,
    retrieveDataParams: any,
    response: http.ServerResponse,
    corsHeaders: Record<string, string>,
    log: RequestLogger,
) {
    const error = toArsenalError(err);
    response.setHeader('Location', routingInfo.location);

    if (!dataLocations && error.is.Found) {
        if (method === 'HEAD') {
            return errorHeaderResponse(error, response, corsHeaders, log);
        }
        response.setHeader('x-amz-error-code', error.message);
        response.setHeader('x-amz-error-message', error.description);
        return errorHtmlResponse(error, false, '', response, corsHeaders, log);
    }

    // This is reached only for website error document (GET only)
    const overrideErrorCode = error.flatten();
    overrideErrorCode.code = 301;
    return streamUserErrorPage(
        ArsenalError.unflatten(overrideErrorCode)!,
        dataLocations || [],
        retrieveDataParams,
        response,
        corsHeaders,
        log,
    );
}

/**
 * Get bucket name and object name from the request
 * @param request - http request object
 * @param pathname - http request path parsed from request url
 * @param validHosts - all region endpoints + websiteEndpoints
 * @returns result - returns object containing bucket
 * name and objectKey as key
 */
export function getResourceNames(request: http.IncomingMessage, pathname: string, validHosts: string[]) {
    return getNamesFromReq(request, pathname, getBucketNameFromHost(request, validHosts)!);
}

/**
 * Get bucket name and/or object name from the path of a request
 * @param request - http request object
 * @param pathname - http request path parsed from request url
 * @param bucketNameFromHost - name of bucket from host name
 * @returns resources - returns object w. bucket and object as keys
 */
export function getNamesFromReq(request: http.IncomingMessage, pathname: string, bucketNameFromHost: string) {
    const resources = {
        bucket: undefined as string | undefined,
        object: undefined as string | undefined,
        host: undefined as string | undefined,
        gotBucketNameFromHost: undefined as boolean | undefined,
        path: undefined as string | undefined,
    };
    // If there are spaces in a key name, s3cmd sends them as "+"s.
    // Actual "+"s are uri encoded as "%2B" so by switching "+"s to
    // spaces here, you still retain any "+"s in the final decoded path
    const pathWithSpacesInsteadOfPluses = pathname.replace(/\+/g, ' ');
    const path = decodeURIComponent(pathWithSpacesInsteadOfPluses);
    resources.path = path;

    let fullHost: string | undefined;
    if (request.headers && request.headers.host) {
        const reqHost = request.headers.host;
        const bracketIndex = reqHost.indexOf(']');
        const colonIndex = reqHost.lastIndexOf(':');
        const hostLength = colonIndex > bracketIndex ? colonIndex : reqHost.length;
        fullHost = reqHost.slice(0, hostLength);
    } else {
        fullHost = undefined;
    }

    if (bucketNameFromHost) {
        resources.bucket = bucketNameFromHost;
        const bucketNameLength = bucketNameFromHost.length;
        resources.host = fullHost?.slice(bucketNameLength + 1);
        // Slice off leading '/'
        resources.object = path.slice(1);
        resources.gotBucketNameFromHost = true;
    } else {
        resources.host = fullHost;
        const urlArr = path.split('/');
        if (urlArr.length > 1) {
            resources.bucket = urlArr[1];
            resources.object = urlArr.slice(2).join('/');
        } else if (urlArr.length === 1) {
            resources.bucket = urlArr[0];
        }
    }
    // remove any empty strings or nulls
    if (resources.bucket === '' || resources.bucket === null) {
        resources.bucket = undefined;
    }
    if (resources.object === '' || resources.object === null) {
        resources.object = undefined;
    }
    return resources;
}

/**
 * Get bucket name from the request of a virtually hosted bucket
 * @param request - HTTP request object
 * @return - returns bucket name if dns-style query
 *                              returns undefined if path-style query
 * @param validHosts - all region endpoints + websiteEndpoints
 * @throws in case the type of query could not be infered
 */
export function getBucketNameFromHost(request: http.IncomingMessage, validHosts: string[]) {
    const headers = request.headers;
    if (headers === undefined || headers.host === undefined) {
        throw new Error('bad request: no host in headers');
    }
    const reqHost = headers.host;
    const bracketIndex = reqHost.indexOf(']');
    const colonIndex = reqHost.lastIndexOf(':');

    const hostLength = colonIndex > bracketIndex ? colonIndex : reqHost.length;
    // If request is made using IPv6 (indicated by presence of brackets),
    // surrounding brackets should not be included in host var
    const host = bracketIndex > -1 ? reqHost.slice(1, hostLength - 1) : reqHost.slice(0, hostLength);
    // parseIp returns empty object if host is not valid IP
    // If host is an IP address, it's path-style
    if (Object.keys(ipCheck.parseIp(host)).length !== 0) {
        return undefined;
    }

    let bucketName: string | undefined;
    for (let i = 0; i < validHosts.length; ++i) {
        if (host === validHosts[i]) {
            // It's path-style
            return undefined;
        } else if (host.endsWith(`.${validHosts[i]}`)) {
            const potentialBucketName = host.split(`.${validHosts[i]}`)[0];
            if (!bucketName) {
                bucketName = potentialBucketName;
            } else {
                // bucketName should be shortest so that takes into account
                // most specific potential hostname
                bucketName = potentialBucketName.length < bucketName.length ? potentialBucketName : bucketName;
            }
        }
    }
    if (bucketName) {
        return bucketName;
    }
    throw new Error(`bad request: hostname ${host} is not in valid endpoints`);
}

/**
 * Modify http request object
 * @param request - http request object
 * @param validHosts - all region endpoints + websiteEndpoints
 * @return request object with additional attributes
 */
export function normalizeRequest(request: ArsenalRequest, validHosts: string[]) {
    const parsedUrl = parseRequestTarget(request.url!);
    request.query = querystring.parse(parsedUrl.query ?? '') as Record<string, string>;
    // TODO: make the namespace come from a config variable.
    request.namespace = 'default';
    // Parse bucket and/or object names from request
    const resources = getResourceNames(request, parsedUrl.pathname, validHosts);
    request.gotBucketNameFromHost = resources.gotBucketNameFromHost ?? false;
    request.bucketName = resources.bucket;
    request.objectKey = resources.object;
    request.parsedHost = resources.host ?? '';
    request.path = resources.path ?? '';
    // For streaming v4 auth, the total body content length
    // without the chunk metadata is sent as
    // the x-amz-decoded-content-length
    const contentLength = request.headers['x-amz-decoded-content-length']
        ? request.headers['x-amz-decoded-content-length']
        : request.headers['content-length'];
    request.parsedContentLength = Number.parseInt(contentLength?.toString() ?? '', 10);

    if (ALLOW_INVALID_META_HEADERS) {
        const headersArr = Object.keys(request.headers);
        const length = headersArr.length;
        if (headersArr.indexOf('x-invalid-metadata') > 1) {
            for (let i = 0; i < length; i++) {
                const headerName = headersArr[i];
                if (headerName.startsWith('x-amz-')) {
                    const translatedHeaderName = headerName.replace(/\|\+2f/g, '/');
                    request.headers[translatedHeaderName] = request.headers[headerName];
                    if (translatedHeaderName !== headerName) {
                        delete request.headers[headerName];
                    }
                }
            }
        }
    }
    return request as ArsenalRequest;
}

/**
 * Validate object key per naming rules and restrictions
 * @param objectKey - object key
 * @param prefixBlacklist - prefixes reserved for internal use
 * @return - object containing true/false result and invalidPrefix
 *  if false
 */
export function isValidObjectKey(objectKey: string, prefixBlacklist: string[]) {
    const invalidPrefix = prefixBlacklist.find(prefix => objectKey.startsWith(prefix));
    if (invalidPrefix) {
        return { isValid: false, invalidPrefix };
    }
    return { isValid: true };
}

// To be validated only for key creation, such as PutObject, CopyObject, MPU
export function validateObjectKeyLength(objectKey: string, maxByteLength?: number) {
    if (maxByteLength !== 0 && Buffer.byteLength(objectKey, 'utf8') > (maxByteLength || objectKeyByteLimit)) {
        return errorInstances.KeyTooLong.customizeDescription(
            'Object key is too long. Maximum number of bytes allowed ' +
                `in keys is ${maxByteLength || objectKeyByteLimit}.`,
        );
    }
    return null;
}

/**
 * Validate bucket name per naming rules and restrictions
 * @param bucketname - name of the bucket to be created
 * @param prefixBlacklist - prefixes reserved for internal use
 * @return - returns true/false by testing bucket name against validation rules
 */
export function isValidBucketName(bucketname: string, prefixBlacklist: string[]) {
    if (constants.permittedCapitalizedBuckets[bucketname]) {
        return true;
    }
    const ipAddressRegex = new RegExp(/^(\d+\.){3}\d+$/);
    // eslint-disable-next-line no-useless-escape
    const dnsRegex = new RegExp(/^[a-z0-9]+((\.|\-+)[a-z0-9]+)*$/);
    // Must be at least 3 and no more than 63 characters long.
    if (bucketname.length < 3 || bucketname.length > 63) {
        return false;
    }
    // Certain prefixes may be reserved, for example for shadow buckets
    // used for multipart uploads
    if (prefixBlacklist.some(prefix => bucketname.startsWith(prefix))) {
        return false;
    }
    // Must not contain more than one consecutive period
    if (bucketname.indexOf('..') > 1) {
        return false;
    }
    // Must not be an ip address
    if (bucketname.match(ipAddressRegex)) {
        return false;
    }
    // Must be dns compatible (excludes capitalized letters)
    return !!bucketname.match(dnsRegex);
}

/**
 * Parse content-md5 from meta headers
 * @param headers - request headers
 * @return - returns content-md5 string
 */
export function parseContentMD5(headers: http.IncomingHttpHeaders) {
    const attrs = headers['x-amz-meta-s3cmd-attrs'];
    if (attrs) {
        const metaHeadersArr = attrs.toString().split('/');
        for (let i = 0; i < metaHeadersArr.length; i++) {
            const tmpArr = metaHeadersArr[i].split(':');
            if (tmpArr[0] === 'md5') {
                return tmpArr[1];
            }
        }
    }
    return '';
}

/**
 * Report 500 to stats when an Internal Error occurs
 * @param err - Arsenal error
 * @param statsClient - StatsClient instance
 */
export function statsReport500(err?: ArsenalError | Error | null, statsClient?: StatsClient | null) {
    if (statsClient && err instanceof ArsenalError && err?.code === 500) {
        statsClient.report500('s3');
    }
    return undefined;
}
