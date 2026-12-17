const assert = require('assert');
const werelogs = require('werelogs');

const BucketInfo = require('../../../../../lib/models/BucketInfo').default;
const BucketdRoutes = require('../../../../../lib/storage/metadata/proxy/BucketdRoutes');

const logger = new werelogs.Logger('BucketdRoutes', 'fatal', 'fatal');

function getBucketAndObjectBody(backendResult, cb) {
    const client = {
        getBucketAndObject: (bucketName, objName, params, log, done) => done(null, backendResult),
    };
    const routes = new BucketdRoutes({ client }, logger);
    const chunks = [];
    const res = {
        writeHead: () => {},
        write: chunk => chunks.push(chunk),
        end: () => cb(JSON.parse(Buffer.concat(chunks).toString())),
    };
    routes._getBucketAndObjectMD({}, res, 'bucket', 'key', {}, logger);
}

describe('BucketdRoutes, getBucketAndObject', () => {
    it('should serve the object as a JSON string when the backend returns an object', done => {
        const obj = { 'key': 'key', 'content-length': 42 };
        getBucketAndObjectBody({ bucket: '{"name":"bucket"}', obj }, body => {
            assert.strictEqual(body.bucket, '{"name":"bucket"}');
            assert.strictEqual(typeof body.obj, 'string');
            assert.deepStrictEqual(JSON.parse(body.obj), obj);
            done();
        });
    });

    it('should serve the bucket serialized when the backend returns a BucketInfo', done => {
        const bucket = new BucketInfo('bucket', 'owner', 'ownerDisplayName', new Date().toJSON());
        getBucketAndObjectBody({ bucket }, body => {
            assert.deepStrictEqual(body, { bucket: bucket.serialize() });
            done();
        });
    });

    it('should serve the object string as is', done => {
        const obj = '{"key":"key"}';
        getBucketAndObjectBody({ bucket: '{"name":"bucket"}', obj }, body => {
            assert.strictEqual(body.obj, obj);
            done();
        });
    });

    it('should serve the bucket alone when there is no object', done => {
        getBucketAndObjectBody({ bucket: '{"name":"bucket"}' }, body => {
            assert.deepStrictEqual(body, { bucket: '{"name":"bucket"}' });
            done();
        });
    });
});
