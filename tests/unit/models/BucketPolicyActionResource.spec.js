const assert = require('assert');

const BucketPolicy = require('../../../lib/models/BucketPolicy').default;
const { actionMapBucketLevel, actionMapObjectLevel } = require('../../../lib/policyEvaluator/utils/actionMaps');
const { isActionApplicable } = require('../../../lib/policyEvaluator/evaluator');
const cases = require('./bucketPolicyCases.json');

const bucketArn = 'arn:aws:s3:::examplebucket';
const objectArn = `${bucketArn}/*`;
const notApplicable = 'Action does not apply to any resource(s) in statement';
const invalidAction = 'Policy has invalid action';
const log = { trace: () => {} };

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

// CreateBucket cannot be granted by a bucket policy
const notInPolicy = action => action.toLowerCase() === 's3:createbucket';
const bucketActions = [...new Set(Object.values(actionMapBucketLevel))].filter(action => !notInPolicy(action));
const objectActions = [...new Set(Object.values(actionMapObjectLevel))];

describe('BucketPolicy: each action must apply to a resource of its statement', () => {
    describe('every action of the action maps', () => {
        bucketActions.forEach(action => {
            it(`${action} applies to the bucket only`, () => {
                checkStatements([statement(action, bucketArn)]);
                checkStatements([statement(action, objectArn)], notApplicable);
                checkStatements([statement(action, `${bucketArn}/prefix/key`)], notApplicable);
                checkStatements([statement(action, [bucketArn, objectArn])]);
            });
        });
        objectActions.forEach(action => {
            it(`${action} applies to objects only`, () => {
                checkStatements([statement(action, bucketArn)], notApplicable);
                checkStatements([statement(action, objectArn)]);
                checkStatements([statement(action, `${bucketArn}/prefix/key`)]);
                checkStatements([statement(action, [bucketArn, objectArn])]);
            });
        });
        it('should compare the names whatever their case', () => {
            [action => action.toLowerCase(), action => action.toUpperCase()].forEach(changeCase => {
                bucketActions.forEach(action => {
                    checkStatements([statement(changeCase(action), bucketArn)]);
                    checkStatements([statement(changeCase(action), objectArn)], notApplicable);
                });
                objectActions.forEach(action => {
                    checkStatements([statement(changeCase(action), bucketArn)], notApplicable);
                    checkStatements([statement(changeCase(action), objectArn)]);
                });
            });
        });
        it('has no action at both levels', () => {
            const bucketNames = new Set(bucketActions.map(action => action.toLowerCase()));
            assert.deepStrictEqual(
                objectActions.filter(action => bucketNames.has(action.toLowerCase())),
                [],
            );
        });
    });

    describe('policies run on AWS', () => {
        const list = value => [].concat(value).join(', ');
        // what a statement says, for the name of a test
        const describeStatement = statement => {
            const { Effect, Action, Resource, ...others } = statement;
            const extra = Object.keys(others).filter(key => !['Sid', 'Principal'].includes(key));
            const written = `${Effect} ${list(Action)} on ${list(Resource)}`;
            return extra.length ? `${written}, with ${extra.join(' and ')}` : written;
        };
        cases.forEach(policyCase => {
            const expected = policyCase.arsenal || policyCase.aws;
            const statements = [].concat(policyCase.policy.Statement).map(describeStatement).join('; ');
            const answer = expected === 'accept' ? 'accept' : `refuse with "${policyCase.awsMessage}"`;
            const note = policyCase.arsenal ? ` (AWS would ${policyCase.aws})` : '';
            it(`${policyCase.id}: should ${answer} ${statements}${note}`, () => {
                assert(['AWS, 2026-12-21', 'AWS, 2026-12-22'].includes(policyCase.source), policyCase.source);
                if (expected === 'accept') {
                    // also compares the stored policy with the one written
                    check(policyCase.policy);
                } else if (policyCase.arsenal) {
                    // S3C refuses with its own text, which the row does not record
                    const result = put(policyCase.policy);
                    assert(result.error, `accepted, but the row expects a refusal: ${JSON.stringify(result)}`);
                } else {
                    check(policyCase.policy, policyCase.awsMessage);
                }
            });
        });
    });

    describe('statements', () => {
        it('should refuse a bucket action and an object action on the bucket only', () => {
            checkStatements([statement(['s3:ListBucket', 's3:GetObject'], bucketArn)], notApplicable);
        });
        it('should refuse the policy when one of several statements is invalid, Deny included', () => {
            checkStatements(
                [statement('s3:GetObject', objectArn), statement('s3:GetObject', bucketArn, 'Deny')],
                notApplicable,
            );
            checkStatements(
                [statement('s3:GetObject', bucketArn), statement('s3:GetObject', objectArn)],
                notApplicable,
            );
            checkStatements(
                [
                    statement('s3:GetObject', objectArn),
                    statement('s3:ListBucket', objectArn),
                    statement('s3:ListBucket', bucketArn),
                ],
                notApplicable,
            );
            checkStatements([statement('s3:GetObject', objectArn), statement('s3:ListBucket', bucketArn, 'Deny')]);
        });
        it('should apply the same rules to a statement that is not in an array', () => {
            check(policyOf(statement('s3:ListBucket', [bucketArn, objectArn])));
            check(policyOf(statement('s3:GetObject', bucketArn)), notApplicable);
        });
        it('should keep the stored policy as written', () => {
            const written = policyOf([statement(['S3:LISTBUCKET', 's3:getobject'], [bucketArn, objectArn])]);
            const before = JSON.stringify(written);
            const res = put(written);
            assert.strictEqual(JSON.stringify(res), before);
            assert.doesNotThrow(() => BucketPolicy.validatePolicy(res));
        });
        it('should not check a stored policy when it is validated again', () => {
            // validatePolicy runs each time a bucket is loaded: it must not refuse older policies
            const stored = policyOf([statement(['s3:GetObject', 's3:PutObject'], bucketArn)]);
            assert.strictEqual(put(stored).error.description, notApplicable);
            assert.doesNotThrow(() => BucketPolicy.validatePolicy(stored));
        });
    });

    describe('wildcard actions expand over the action names', () => {
        it('should expand ? as one character of a name', () => {
            checkStatements([statement('s3:GetObjec?', objectArn)]);
            checkStatements([statement('s3:GetObjec?', bucketArn)], notApplicable);
            checkStatements([statement('s3:ListBucke?', bucketArn)]);
            checkStatements([statement('s3:ListBucke?', objectArn)], notApplicable);
        });
        ['*', 's3:*'].forEach(action => {
            it(`${action} applies to the bucket, to the objects and to both`, () => {
                checkStatements([statement(action, bucketArn)]);
                checkStatements([statement(action, objectArn)]);
                checkStatements([statement(action, [bucketArn, objectArn])]);
            });
        });
    });

    describe('wildcard actions cover what the policy evaluator matches', () => {
        const names = [...bucketActions, ...objectActions];
        [
            's3:Get*',
            's3:get*',
            's3:Put*',
            's3:*Object',
            's3:*Object*',
            's3:GetObject*',
            's3:GetBucket*',
            's3:List*',
            's3:Abort*',
            's3:Bypass*',
            's3:*Configuration',
            's3:*Tagging',
            's3:*Acl',
            's3:Delete*',
            's3:???Object',
            's3:*Version*',
            's3:Replicate*',
            'scality:*',
            'scality:*Bucket*',
            'scality:Get*',
            's?:GetObject',
            's3:*Lock*',
            's3:*?',
            's3:Get*Object',
        ].forEach(pattern => {
            it(`${pattern}`, () => {
                const onBucket = bucketActions.some(action => isActionApplicable(action, pattern, log));
                const onObject = objectActions.some(action => isActionApplicable(action, pattern, log));
                assert(
                    names.some(action => isActionApplicable(action, pattern, log)),
                    'it must match an action of the maps',
                );
                checkStatements([statement(pattern, bucketArn)], onBucket ? undefined : notApplicable);
                checkStatements([statement(pattern, objectArn)], onObject ? undefined : notApplicable);
                checkStatements([statement(pattern, [bucketArn, objectArn])]);
            });
        });
        [
            ['s3:PutBucket*', objectArn, false],
            ['s3:*Accelerate*', objectArn, false],
            ['s3:Put*Lock*', objectArn, false],
        ].forEach(([pattern, resource, valid]) => {
            const where = resource === bucketArn ? 'the bucket' : 'the objects';
            it(`${pattern} on ${where}: ${valid ? 'accepted' : 'refused'}`, () => {
                checkStatements([statement(pattern, resource)], valid ? undefined : notApplicable);
            });
        });
        it('should expand a wildcard over the AWS actions that the action maps do not hold', () => {
            checkStatements([statement('s3:*Torrent', objectArn)]);
            checkStatements([statement('s3:*Torrent', bucketArn)], notApplicable);
            checkStatements([statement('s3:*Accelerate*', bucketArn)]);
            checkStatements([statement('s3:*Bucket*', objectArn)]);
        });
        describe('a policy of 19 KB with about 700 distinct wildcard actions', () => {
            // each pattern starts or ends a known action name and so is valid
            const names = [...new Set([...bucketActions, ...objectActions])].filter(action => action.startsWith('s3:'));
            const wildcards = [];
            for (let length = 4; length < 40; length++) {
                names.forEach(name => {
                    if (name.length > length) {
                        wildcards.push(`s3:*${name.slice(-length)}`);
                        wildcards.push(`${name.slice(0, length)}*`);
                    }
                });
            }
            // the schema wants a name before the colon
            // and a colon inside the suffix would match no name
            const distinct = [...new Set(wildcards)].filter(
                action => action.includes(':') && !action.slice(4).includes(':'),
            );
            const bigPolicy = last => {
                const actions = [];
                for (let i = 0; JSON.stringify(actions).length < 19000 && i < distinct.length; i++) {
                    actions.push(distinct[i]);
                }
                if (last) {
                    actions.push(last);
                }
                return policyOf([statement(actions, [bucketArn, objectArn])]);
            };
            // The bounds only catch a return to regular expressions that backtrack:
            // for the third case below they take about 35 s, and the loops here
            // take a few milliseconds, even when the code is instrumented for coverage.
            const timeOf = policy => {
                put(policyOf([statement('s3:Delete*Tagging', [bucketArn, objectArn])]));
                const start = process.hrtime.bigint();
                const res = put(policy);
                return { res, ms: Number(process.hrtime.bigint() - start) / 1e6 };
            };
            it('should accept it quickly', () => {
                const policy = bigPolicy();
                assert(JSON.stringify(policy).length > 19000);
                assert(new Set(policy.Statement[0].Action).size >= 600);
                const { res, ms } = timeOf(policy);
                assert.strictEqual(res.error, undefined);
                assert(ms < 1000, `took ${ms} ms`);
            });
            it('should refuse it quickly for an invalid last action', () => {
                const { res, ms } = timeOf(bigPolicy('s3:Foo*'));
                assert.strictEqual(res.error.description, invalidAction);
                assert(ms < 1000, `took ${ms} ms`);
            });
            it('should answer fast to wildcards that match nothing', () => {
                const actions = [`s3:${'*?'.repeat(40)}X`];
                const { res, ms } = timeOf(policyOf([statement(actions, [bucketArn, objectArn])]));
                assert.strictEqual(res.error.description, invalidAction);
                assert(ms < 1000, `took ${ms} ms`);
            });
        });
    });

    describe('AWS actions that the action maps do not hold', () => {
        ['s3:ReplicateDelete', 's3:ReplicateTags', 's3:GetObjectVersionForReplication', 's3:GetObjectTorrent'].forEach(
            action => {
                it(`${action} applies to objects`, () => {
                    checkStatements([statement(action, objectArn)]);
                    checkStatements([statement(action, bucketArn)], notApplicable);
                    checkStatements([statement(['s3:ReplicateObject', action], objectArn)]);
                });
            },
        );
        ['s3:GetAccelerateConfiguration', 's3:PutBucketPublicAccessBlock', 's3:PutInventoryConfiguration'].forEach(
            action => {
                it(`${action} applies to the bucket`, () => {
                    checkStatements([statement(action, bucketArn)]);
                    checkStatements([statement(action, objectArn)], notApplicable);
                });
            },
        );
    });

    describe('actions of other AWS resource types', () => {
        ['s3:CreateAccessPoint', 's3:ListAllMyBuckets', 's3:CreateJob'].forEach(action => {
            it(`${action} applies to neither the bucket nor objects`, () => {
                // AWS lists these actions but a bucket policy cannot grant them
                checkStatements([statement(action, bucketArn)], invalidAction);
                checkStatements([statement(action, objectArn)], invalidAction);
                checkStatements([statement(action, [bucketArn, objectArn])], invalidAction);
            });
        });
    });

    describe('actions that do not exist', () => {
        [
            's3:Foo',
            's3:FooObject',
            's3:Foo*',
            's3:?oo',
            's3:CreateBucket',
            's3:createbucket',
            'foo:GetObject',
            'foo:*',
        ].forEach(action => {
            it(`${action} is refused on any resource`, () => {
                checkStatements([statement(action, bucketArn)], invalidAction);
                checkStatements([statement(action, objectArn)], invalidAction);
                checkStatements([statement([action], [bucketArn, objectArn], 'Deny')], invalidAction);
                checkStatements([statement(['s3:GetObject', action], objectArn)], invalidAction);
            });
        });
    });

    describe('case is compared as the policy evaluator compares it', () => {
        const kelvin = '\u212a';
        it('should not take the Kelvin sign for a k in a named action', () => {
            const action = `s3:GetBuc${kelvin}etObjectLockConfiguration`;
            assert.strictEqual(isActionApplicable('s3:GetBucketObjectLockConfiguration', action, log), false);
            checkStatements([statement(action, bucketArn)], invalidAction);
            checkStatements([statement(action.toUpperCase(), bucketArn)], invalidAction);
        });
        it('should not take the Kelvin sign for a k in a wildcard action', () => {
            const action = `s3:GetBuc${kelvin}et*`;
            assert.strictEqual(isActionApplicable('s3:GetBucketObjectLockConfiguration', action, log), false);
            checkStatements([statement(action, bucketArn)], invalidAction);
            checkStatements([statement('s3:GetBucke?', bucketArn)], invalidAction);
            checkStatements([statement(`s3:GetBuc${kelvin}e?*`, bucketArn)], invalidAction);
        });
        it('should still accept every other case of a name', () => {
            checkStatements([statement('s3:getbucket*', bucketArn)]);
            checkStatements([statement('S3:GetBucketObjectLockConfigurati?n', bucketArn)]);
        });
        it('should not fold a letter that has two cases into the letter it replaces', () => {
            // each string is a real action name with one letter replaced, so it
            // would match if the dotless i or the long s were folded
            [
                ['s3:Li\u017ftBucket', 's3:ListBucket', bucketArn],
                ['s3:L\u0131stBucket', 's3:ListBucket', bucketArn],
                ['s3:GetObjectTagg\u0131ng', 's3:GetObjectTagging', objectArn],
            ].forEach(([action, name, resource]) => {
                assert.strictEqual(isActionApplicable(name, action, log), false);
                checkStatements([statement(action, resource)], invalidAction);
            });
        });
    });

    describe('wildcard resources', () => {
        ['*', 'arn:aws:s3:::*', 'arn:aws:s3:::exampl?bucket', 'arn:aws:s3:::example*'].forEach(resource => {
            it(`${resource} counts as bucket and objects`, () => {
                // rows Q6a and Q6b of the fixture hold these two for a name that ends with a *
                if (!resource.endsWith(':::example*')) {
                    checkStatements([statement('s3:GetObject', resource)]);
                    checkStatements([statement('s3:ListBucket', resource)]);
                }
                checkStatements([statement(['s3:ListBucket', 's3:GetObject'], resource)]);
            });
        });
        it('should still refuse an object action when the resources name only buckets', () => {
            checkStatements([statement('s3:GetObject', [bucketArn, 'arn:aws:s3:::otherbucket'])], notApplicable);
        });
    });

    describe('empty and unsupported statements', () => {
        const emptyAction = 'Missing required field Action cannot be empty!';
        it('should refuse an empty Action list', () => {
            checkStatements([statement([], objectArn)], emptyAction);
            checkStatements([statement([], bucketArn)], emptyAction);
        });
        [
            ['NotAction', 'Statement/policy already has instance of Action'],
            ['NotResource', 'Statement/policy already has instance of Resource'],
            ['NotPrincipal', 'Statement/policy already has instance of Principal'],
            ['Foo', 'Policy statement contains unsupported elements'],
            ['NotFoo', 'Policy statement contains unsupported elements'],
        ].forEach(([key, error]) => {
            it(`should refuse ${key} beside the element it negates`, () => {
                const statementWithKey = statement('s3:GetObject', objectArn);
                statementWithKey[key] = key === 'NotAction' ? 's3:ListBucket' : 'x';
                // rows Q2, Q3a and Q3b of the fixture hold the statement alone
                if (!['NotAction', 'NotResource', 'NotPrincipal'].includes(key)) {
                    checkStatements([statementWithKey], error);
                }
                checkStatements([statement('s3:GetObject', objectArn), statementWithKey], error);
            });
        });
        it('should accept the elements the schema describes', () => {
            const fullStatement = statement('s3:GetObject', objectArn);
            fullStatement.Sid = 'Statement1';
            fullStatement.Condition = { StringLike: { 'aws:Referer': ['http://example.com/*'] } };
            checkStatements([fullStatement]);
            check({ Id: 'policy', ...policyOf([fullStatement]) });
        });
    });
});
