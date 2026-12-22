const assert = require('assert');

const BucketPolicy = require('../../../lib/models/BucketPolicy').default;
const cases = require('./bucketPolicyCases.json');

const B = 'arn:aws:s3:::examplebucket';
const O = `${B}/*`;
const notApplicable = 'Action does not apply to any resource(s) in statement';
const invalidAction = 'Policy has invalid action';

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
    describe('policies run on AWS on 2026-12-21', () => {
        cases.forEach(c => {
            const expected = c.arsenal || c.aws;
            it(`${c.id}: AWS ${c.aws}s${c.arsenal ? `, S3C ${c.arsenal}s` : ''} ${c.name || ''} ${JSON.stringify(
                c.policy.Statement,
            ).slice(0, 90)}`, () => {
                assert.strictEqual(c.source, 'AWS, 2026-12-21');
                const res = put(c.policy);
                assert.strictEqual(!res.error, expected === 'accept', res.error && res.error.description);
                // the text of the refusal is AWS's own, unless S3C answers differently
                if (res.error && !c.arsenal) {
                    assert.strictEqual(res.error.is.MalformedPolicy, true);
                    assert.strictEqual(res.error.description, c.awsMessage);
                }
            });
        });
    });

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

    describe('actions of other AWS resource types', () => {
        ['s3:CreateAccessPoint', 's3:ListAllMyBuckets', 's3:CreateJob'].forEach(action => {
            it(`${action} applies to neither the bucket nor objects`, () => {
                // AWS lists these actions but a bucket policy cannot grant them
                checkStatements([statement(action, B)], invalidAction);
                checkStatements([statement(action, O)], invalidAction);
                checkStatements([statement(action, [B, O])], invalidAction);
            });
        });
    });

    describe('actions that do not exist', () => {
        ['s3:Foo', 's3:Foo*', 's3:?oo', 's3:CreateBucket', 'foo:GetObject'].forEach(action => {
            it(`${action} is refused on any resource`, () => {
                checkStatements([statement(action, B)], invalidAction);
                checkStatements([statement(action, O)], invalidAction);
                checkStatements([statement([action], [B, O], 'Deny')], invalidAction);
                checkStatements([statement(['s3:GetObject', action], O)], invalidAction);
            });
        });
    });

    describe('wildcard resources', () => {
        ['*', 'arn:aws:s3:::*', 'arn:aws:s3:::exampl?bucket', 'arn:aws:s3:::example*'].forEach(resource => {
            it(`${resource} counts as bucket and objects`, () => {
                checkStatements([statement('s3:GetObject', resource)]);
                checkStatements([statement('s3:ListBucket', resource)]);
                checkStatements([statement(['s3:ListBucket', 's3:GetObject'], resource)]);
            });
        });
        it('should still refuse an object action when the resources name only buckets', () => {
            checkStatements([statement('s3:GetObject', [B, 'arn:aws:s3:::otherbucket'])], notApplicable);
        });
    });

    describe('empty and unsupported statements', () => {
        const emptyAction = 'Missing required field Action cannot be empty!';
        it('should refuse an empty Action list', () => {
            checkStatements([statement([], O)], emptyAction);
            checkStatements([statement([], B)], emptyAction);
        });
        [
            ['NotAction', 'Statement/policy already has instance of Action'],
            ['NotResource', 'Statement/policy already has instance of Resource'],
            ['NotPrincipal', 'Statement/policy already has instance of Principal'],
            ['Foo', 'Policy statement contains unsupported elements'],
            ['NotFoo', 'Policy statement contains unsupported elements'],
        ].forEach(([key, error]) => {
            it(`should refuse ${key} beside the element it negates`, () => {
                const s = statement('s3:GetObject', O);
                s[key] = key === 'NotAction' ? 's3:ListBucket' : 'x';
                checkStatements([s], error);
                checkStatements([statement('s3:GetObject', O), s], error);
            });
        });
        it('should accept the elements the schema describes', () => {
            const s = statement('s3:GetObject', O);
            s.Sid = 'Statement1';
            s.Condition = { StringLike: { 'aws:Referer': ['http://example.com/*'] } };
            checkStatements([s]);
            check({ Id: 'policy', ...policyOf([s]) });
        });
    });
});
