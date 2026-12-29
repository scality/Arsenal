const assert = require('assert');
const routesUtils = require('../../../../lib/s3routes/routesUtils');

const bucketName = 'bucketname';
const objName = 'testObject';

const validHosts = [
    'localhost',
    '127.0.0.1',
    's3.amazonaws.com',
    's3-website-us-east-1.amazonaws.com',
    's3-website-us-west-1.amazonaws.com',
];

describe('routesUtils.normalizeRequest', () => {
    it('should parse bucket name from path', () => {
        const request = {
            url: `/${bucketName}`,
            headers: { host: 's3.amazonaws.com' },
        };
        const result = routesUtils.normalizeRequest(request, validHosts);
        assert.strictEqual(result.bucketName, bucketName);
        assert.strictEqual(result.parsedHost, 's3.amazonaws.com');
    });

    it('should parse bucket name from path when no slash', () => {
        const request = {
            url: `${bucketName}`,
            headers: { host: 's3.amazonaws.com' },
        };
        const result = routesUtils.normalizeRequest(request, validHosts);
        assert.strictEqual(result.bucketName, bucketName);
        assert.strictEqual(result.parsedHost, 's3.amazonaws.com');
    });

    it('should parse bucket name from host', () => {
        const request = {
            url: '/',
            headers: { host: `${bucketName}.s3.amazonaws.com` },
        };
        const result = routesUtils.normalizeRequest(request, validHosts);
        assert.strictEqual(result.bucketName, bucketName);
        assert.strictEqual(result.parsedHost, 's3.amazonaws.com');
    });

    it('should parse bucket and object name from path', () => {
        const request = {
            url: `/${bucketName}/${objName}`,
            headers: { host: 's3.amazonaws.com' },
        };
        const result = routesUtils.normalizeRequest(request, validHosts);
        assert.strictEqual(result.bucketName, bucketName);
        assert.strictEqual(result.objectKey, objName);
        assert.strictEqual(result.parsedHost, 's3.amazonaws.com');
    });

    it('should parse bucket and object name from path with IP address', () => {
        const request = {
            url: `/${bucketName}/${objName}`,
            headers: { host: '[::1]' },
        };
        const result = routesUtils.normalizeRequest(request, validHosts);
        assert.strictEqual(result.bucketName, bucketName);
        assert.strictEqual(result.objectKey, objName);
        assert.strictEqual(result.parsedHost, '[::1]');
    });

    it('should parse bucket name from host and object name from path', () => {
        const request = {
            url: `/${objName}`,
            headers: { host: `${bucketName}.s3.amazonaws.com` },
        };
        const result = routesUtils.normalizeRequest(request, validHosts);
        assert.strictEqual(result.bucketName, bucketName);
        assert.strictEqual(result.objectKey, objName);
        assert.strictEqual(result.parsedHost, 's3.amazonaws.com');
    });

    it('should lowercase the parsed host when the endpoint has uppercase', () => {
        [
            { url: `/${bucketName}/${objName}`, host: 'S3.Amazonaws.com' },
            { url: `/${bucketName}/${objName}`, host: 'S3.AMAZONAWS.COM:8000' },
            { url: `/${objName}`, host: `${bucketName}.S3.Amazonaws.com` },
            { url: `/${objName}`, host: `${bucketName}.S3.Amazonaws.com:8000` },
        ].forEach(({ url, host }) => {
            const result = routesUtils.normalizeRequest({ url, headers: { host } }, validHosts);
            assert.strictEqual(result.bucketName, bucketName);
            assert.strictEqual(result.objectKey, objName);
            assert.strictEqual(result.parsedHost, 's3.amazonaws.com');
        });
    });

    it('should keep the case of the bucket name parsed from host', () => {
        const request = {
            url: `/${objName}`,
            headers: { host: 'MyBucket.S3.Amazonaws.com' },
        };
        const result = routesUtils.normalizeRequest(request, validHosts);
        assert.strictEqual(result.bucketName, 'MyBucket');
        assert.strictEqual(result.gotBucketNameFromHost, true);
        assert.strictEqual(result.parsedHost, 's3.amazonaws.com');
    });

    it('should lowercase the parsed host for IPv6 addresses', () => {
        const request = {
            url: `/${bucketName}/${objName}`,
            headers: { host: '[2001:DB8::1]:8000' },
        };
        const result = routesUtils.normalizeRequest(request, validHosts);
        assert.strictEqual(result.bucketName, bucketName);
        assert.strictEqual(result.parsedHost, '[2001:db8::1]');
    });
});
