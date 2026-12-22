const assert = require('assert');

const BucketPolicy = require('../../../lib/models/BucketPolicy').default;

const B = 'arn:aws:s3:::examplebucket';
const O = `${B}/*`;
const notApplicable = 'Action does not apply to any resource(s) in statement';

const statement = (Action, Resource, Effect = 'Allow') => ({ Effect, Principal: '*', Action, Resource });
const policyOf = Statement => ({ Version: '2012-10-17', Statement });
const put = policy => new BucketPolicy(JSON.stringify(policy)).getBucketPolicy();

// Assert that the policy is accepted and returned as it was written, or that
// it is refused with the given description.
function check(policy, expectedError) {
    const res = put(policy);
    if (!expectedError) {
        assert.strictEqual(res.error, undefined, `refused: ${res.error && res.error.description}`);
        const expected = Array.isArray(policy.Statement) ? policy : policyOf([policy.Statement]);
        assert.deepStrictEqual(res, expected);
    } else {
        assert(res.error, `accepted ${JSON.stringify(policy.Statement)}`);
        assert.strictEqual(res.error.is.MalformedPolicy, true);
        assert.strictEqual(res.error.description, expectedError);
    }
}
const checkStatements = (statements, expectedError) => check(policyOf(statements), expectedError);

describe('BucketPolicy: each action must apply to a resource of its statement', () => {
    describe('statements', () => {
        it('should refuse a bucket action and an object action on the bucket only', () => {
            checkStatements([statement(['s3:ListBucket', 's3:GetObject'], B)], notApplicable);
        });
        it('should refuse the policy when one of several statements is invalid, Deny included', () => {
            checkStatements([statement('s3:GetObject', O), statement('s3:GetObject', B, 'Deny')], notApplicable);
            checkStatements([statement('s3:GetObject', B), statement('s3:GetObject', O)], notApplicable);
            checkStatements(
                [statement('s3:GetObject', O), statement('s3:ListBucket', O), statement('s3:ListBucket', B)],
                notApplicable,
            );
            checkStatements([statement('s3:GetObject', O), statement('s3:ListBucket', B, 'Deny')]);
        });
        it('should accept a bucket action of a Deny statement on both resources', () => {
            checkStatements([statement('s3:PutBucketObjectLockConfiguration', [B, O], 'Deny')]);
        });
        it('should apply the same rules to a statement that is not in an array', () => {
            check(policyOf(statement('s3:ListBucket', [B, O])));
            check(policyOf(statement('s3:GetObject', B)), notApplicable);
        });
        it('should keep the stored policy as written', () => {
            const written = policyOf([statement(['S3:LISTBUCKET', 's3:getobject'], [B, O])]);
            const before = JSON.stringify(written);
            const res = put(written);
            assert.strictEqual(JSON.stringify(res), before);
            assert.doesNotThrow(() => BucketPolicy.validatePolicy(res));
        });
        it('should not check a stored policy when it is validated again', () => {
            // validatePolicy runs each time a bucket is loaded: it must not refuse older policies
            const stored = policyOf([statement(['s3:GetObject', 's3:PutObject'], B)]);
            assert.strictEqual(put(stored).error.description, notApplicable);
            assert.doesNotThrow(() => BucketPolicy.validatePolicy(stored));
        });
    });

    describe('wildcard actions expand over the action names', () => {
        it('should expand ? as one character of a name', () => {
            checkStatements([statement('s3:GetObjec?', O)]);
            checkStatements([statement('s3:GetObjec?', B)], notApplicable);
            checkStatements([statement('s3:ListBucke?', B)]);
            checkStatements([statement('s3:ListBucke?', O)], notApplicable);
        });
        ['*', 's3:*'].forEach(action => {
            it(`${action} applies to the bucket, to the objects and to both`, () => {
                checkStatements([statement(action, B)]);
                checkStatements([statement(action, O)]);
                checkStatements([statement(action, [B, O])]);
            });
        });
    });

    describe('actions that the action maps do not know', () => {
        const unknown = 's3:GetAccelerateConfiguration';
        it('should not refuse them for being unknown', () => {
            checkStatements([statement('s3:GetBucket', B)]);
            checkStatements([statement('s3:Foo*', B)]);
        });
        it('should accept one on both resources of its statement', () => {
            checkStatements([statement(unknown, [B, O])]);
        });
        it('should accept one beside a valid statement', () => {
            checkStatements([statement('s3:ListBucket', B), statement(unknown, [B, O])]);
        });
        it('should accept one on the objects or on the bucket alone', () => {
            checkStatements([statement(unknown, O)]);
            checkStatements([statement(unknown, B)]);
        });
        it('should accept one mixed with a known action that applies', () => {
            checkStatements([statement([unknown, 's3:ListBucket'], [B, O])]);
            checkStatements([statement(['s3:ReplicateObject', 's3:ReplicateDelete'], O)]);
        });
        it('should refuse the policy when a known action beside it does not apply', () => {
            checkStatements([statement([unknown, 's3:ListBucket'], O)], notApplicable);
            checkStatements([statement(['s3:ReplicateDelete', 's3:ListBucket'], O)], notApplicable);
        });
    });

    describe('a statement without an action', () => {
        it('should not be judged', () => {
            checkStatements([statement([], B)]);
            checkStatements([statement([], O)]);
        });
    });
});
