import { errors, errorInstances } from '../../../../index';
import { responseXMLBody, responseJSONBody } from '../../../../lib/s3routes/routesUtils';

import * as werelogs from 'werelogs';
const logger = new werelogs.Logger('test:routesUtils.responseStreamData');

describe('responseXMLBody: ', () => {
    it('Should include invalid arguments in response body', done => {
        const invalidArgument1 = { ArgumentName: 'argumentName1', ArgumentValue: 'argumentValue1' };
        const invalidArgument2 = { ArgumentName: 'argumentName2', ArgumentValue: 'argumentValue2' };
        const error = errorInstances.InvalidArgument.addMetadataEntry('invalidArguments', [
            invalidArgument1,
            invalidArgument2,
        ]);
        responseXMLBody(
            error,
            '',
            {
                // @ts-ignore
                setHeader: () => {},
                // @ts-ignore
                writeHead: () => {},
                // @ts-ignore
                on: () => {},
                // @ts-ignore
                once: () => {},
                // @ts-ignore
                emit: () => {},
                // @ts-ignore
                write: () => {},
                // @ts-ignore
                end: (xmlStr: string) => {
                    expect(xmlStr.includes('<ArgumentName1>argumentName1</ArgumentName1>'));
                    expect(xmlStr.includes('<ArgumentValue1>argumentValue1</ArgumentValue1>'));
                    expect(xmlStr.includes('<ArgumentName2>argumentName2</ArgumentName2>'));
                    expect(xmlStr.includes('<ArgumentValue2>argumentValue1</ArgumentValue2>'));
                    return done();
                },
            },
            logger.newRequestLogger(),
        );
    });

    it('Should not include invalid arguments in response body', done => {
        const error = errors.InvalidArgument;
        responseXMLBody(
            error,
            '',
            {
                // @ts-ignore
                setHeader: () => {},
                // @ts-ignore
                writeHead: () => {},
                // @ts-ignore
                on: () => {},
                // @ts-ignore
                once: () => {},
                // @ts-ignore
                emit: () => {},
                // @ts-ignore
                write: () => {},
                // @ts-ignore
                end: (xmlStr: string) => {
                    expect(xmlStr.includes('<ArgumentName1></ArgumentName1>'));
                    expect(xmlStr.includes('<ArgumentValue1></ArgumentValue1>'));
                    return done();
                },
            },
            logger.newRequestLogger(),
        );
    });
});

describe('JSONResponseBackend: ', () => {
    it('Should include invalid arguments in response body', done => {
        const invalidArgument1 = { ArgumentName: 'argumentName1', ArgumentValue: 'argumentValue1' };
        const invalidArgument2 = { ArgumentName: 'argumentName2', ArgumentValue: 'argumentValue2' };
        const error = errorInstances.InvalidArgument.addMetadataEntry('invalidArguments', [
            invalidArgument1,
            invalidArgument2,
        ]);
        responseJSONBody(
            error,
            '',
            {
                // @ts-ignore
                setHeader: () => {},
                // @ts-ignore
                writeHead: () => {},
                // @ts-ignore
                on: () => {},
                // @ts-ignore
                once: () => {},
                // @ts-ignore
                emit: () => {},
                // @ts-ignore
                write: () => {},
                // @ts-ignore
                end: (jsonStr: string) => {
                    const response = JSON.parse(jsonStr);
                    expect(response).toHaveProperty('ArgumentName1', 'argumentName1');
                    expect(response).toHaveProperty('ArgumentValue1', 'argumentValue1');
                    expect(response).toHaveProperty('ArgumentName2', 'argumentName2');
                    expect(response).toHaveProperty('ArgumentValue2', 'argumentValue2');
                    return done();
                },
            },
            logger.newRequestLogger(),
        );
    });

    it('Should not include invalid arguments in response body', done => {
        const error = errors.InvalidArgument;
        responseJSONBody(
            error,
            '',
            {
                // @ts-ignore
                setHeader: () => {},
                // @ts-ignore
                writeHead: () => {},
                // @ts-ignore
                on: () => {},
                // @ts-ignore
                once: () => {},
                // @ts-ignore
                emit: () => {},
                // @ts-ignore
                write: () => {},
                // @ts-ignore
                end: (jsonStr: string) => {
                    const response = JSON.parse(jsonStr);
                    expect(response.ArgumentName1).toBeFalsy();
                    expect(response.ArgumentValue1).toBeFalsy();
                    return done();
                },
            },
            logger.newRequestLogger(),
        );
    });
});

describe('responseJSONBody censor: ', () => {
    const buildResponse = () => ({
        setHeader: jest.fn(),
        writeHead: jest.fn(),
        end: jest.fn(),
    });

    it('Should pass the censor to the 200 answer', () => {
        const json = '{"secret":"hunter2"}';
        const response = buildResponse();
        const log = logger.newRequestLogger();
        const trace = jest.spyOn(log, 'trace');
        const censored = JSON.stringify({ secret: '***' });
        const censor = jest.fn(() => censored);

        // @ts-ignore
        responseJSONBody(null, json, response, log, null, censor);

        expect(censor).toHaveBeenCalledTimes(1);
        expect(censor).toHaveBeenCalledWith(json);
        expect(trace).toHaveBeenCalledWith('sending success json response', { json: censored });
        expect(JSON.stringify(trace.mock.calls)).not.toContain('hunter2');
        expect(response.end).toHaveBeenCalledWith(json, 'utf8', expect.any(Function));
    });

    it('Should never call the censor for an error answer', () => {
        const response = buildResponse();
        const log = logger.newRequestLogger();
        const trace = jest.spyOn(log, 'trace');
        const censor = jest.fn(() => 'censored');

        // @ts-ignore
        responseJSONBody(errors.InvalidArgument, '{"secret":"hunter2"}', response, log, null, censor);

        expect(censor).not.toHaveBeenCalled();
        expect(trace).not.toHaveBeenCalledWith('sending success json response', expect.anything());
        expect(response.writeHead).toHaveBeenCalledWith(
            400,
            expect.objectContaining({ 'Content-Type': 'application/json' }),
        );
        expect(JSON.parse(response.end.mock.calls[0][0])).toHaveProperty('code', 'InvalidArgument');
    });
});
