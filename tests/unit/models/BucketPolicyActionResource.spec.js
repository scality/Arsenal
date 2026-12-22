const assert = require('assert');

const BucketPolicy = require('../../../lib/models/BucketPolicy').default;
const { actionMapBucketLevel, actionMapObjectLevel } = require('../../../lib/policyEvaluator/utils/actionMaps');
const { isActionApplicable } = require('../../../lib/policyEvaluator/evaluator');
const cases = require('./bucketPolicyCases.json');

const B = 'arn:aws:s3:::examplebucket';
const O = `${B}/*`;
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
const bucketActions = [...new Set(Object.values(actionMapBucketLevel))].filter(a => !notInPolicy(a));
const objectActions = [...new Set(Object.values(actionMapObjectLevel))];

// A policy that the fixture holds is not asserted a second time here
const keyOf = policy => {
    const [first, ...more] = [].concat(policy.Statement);
    if (more.length || !Array.isArray(policy.Statement)) {
        return undefined;
    }
    // every key of the statement counts, but the Sid, which the check ignores
    const relative = resource => resource.replace(/^arn:aws:s3:::b(?=\/|$)/, B);
    const normal = { ...first };
    delete normal.Sid;
    if ('Action' in normal) {
        normal.Action = [].concat(normal.Action).sort();
    }
    if ('Resource' in normal) {
        normal.Resource = [].concat(normal.Resource).map(relative).sort();
    }
    return JSON.stringify(Object.entries(normal).sort(([a], [b]) => (a < b ? -1 : 1)));
};
const held = new Set(cases.map(c => keyOf(c.policy)).filter(Boolean));
const checkNew = (statements, expectedError) => {
    const key = keyOf(policyOf(statements));
    if (!key || !held.has(key)) {
        checkStatements(statements, expectedError);
    }
};

describe('BucketPolicy: each action must apply to a resource of its statement', () => {
    describe('every action of the action maps', () => {
        // these actions are already asserted on the bucket, and on the objects, by BucketPolicy.spec.js
        const alreadyOnBucket = new Set([
            's3:GetBucketLocation',
            's3:GetBucketObjectLockConfiguration',
            's3:PutBucketObjectLockConfiguration',
            'scality:ListBucketOptionalObjectAttributes',
            's3:BypassGovernanceRetention',
            's3:AbortMultipartUpload',
            's3:GetObject',
        ]);
        const alreadyOnObjects = new Set([
            's3:GetBucketLocation',
            's3:GetBucketObjectLockConfiguration',
            's3:PutBucketObjectLockConfiguration',
            'scality:ListBucketOptionalObjectAttributes',
            's3:BypassGovernanceRetention',
        ]);
        const variants = action => [action, action.toLowerCase(), action.toUpperCase()];
        bucketActions.forEach(action =>
            variants(action).forEach(a => {
                it(`${a} applies to the bucket only`, () => {
                    if (!alreadyOnBucket.has(a)) {
                        checkNew([statement(a, B)]);
                    }
                    if (!alreadyOnObjects.has(a)) {
                        checkNew([statement([a], [O])], notApplicable);
                    }
                    checkNew([statement(a, `${B}/prefix/key`)], notApplicable);
                    checkNew([statement(a, [B, O])]);
                    checkNew([statement(a, [O, B])]);
                });
            }),
        );
        objectActions.forEach(action =>
            variants(action).forEach(a => {
                it(`${a} applies to objects only`, () => {
                    if (!alreadyOnBucket.has(a)) {
                        checkNew([statement(a, B)], notApplicable);
                    }
                    if (!alreadyOnObjects.has(a)) {
                        checkNew([statement([a], [O])]);
                    }
                    checkNew([statement(a, `${B}/prefix/key`)]);
                    checkNew([statement(a, [B, O])]);
                    checkNew([statement(a, [O, B])]);
                });
            }),
        );
        it('has no action at both levels', () => {
            const bucketNames = new Set(bucketActions.map(a => a.toLowerCase()));
            assert.deepStrictEqual(
                objectActions.filter(a => bucketNames.has(a.toLowerCase())),
                [],
            );
        });
    });

    describe('policies run on AWS', () => {
        cases.forEach(c => {
            const expected = c.arsenal || c.aws;
            it(`${c.id}: AWS ${c.aws}s${c.arsenal ? `, S3C ${c.arsenal}s` : ''} ${c.name || ''} ${JSON.stringify(
                c.policy.Statement,
            ).slice(0, 90)}`, () => {
                assert(['AWS, 2026-12-21', 'AWS, 2026-12-22'].includes(c.source), c.source);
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

    describe('wildcard actions cover what the policy evaluator matches', () => {
        const names = [...bucketActions, ...objectActions];
        const inExistingSpec = new Set(['s3:Get* on bucket', 's3:GetObject* on bucket', 's3:GetBucket* on objects']);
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
                const onBucket = bucketActions.some(a => isActionApplicable(a, pattern, log));
                const onObject = objectActions.some(a => isActionApplicable(a, pattern, log));
                assert(
                    names.some(a => isActionApplicable(a, pattern, log)),
                    'it must match an action of the maps',
                );
                // three of these are already asserted by BucketPolicy.spec.js
                if (!inExistingSpec.has(`${pattern} on bucket`)) {
                    checkNew([statement(pattern, B)], onBucket ? undefined : notApplicable);
                }
                if (!inExistingSpec.has(`${pattern} on objects`)) {
                    checkNew([statement(pattern, O)], onObject ? undefined : notApplicable);
                }
                checkNew([statement(pattern, [B, O])]);
            });
        });
        [
            ['s3:PutBucket*', O, false],
            ['s3:*Accelerate*', O, false],
            ['s3:Put*Lock*', O, false],
        ].forEach(([pattern, resource, valid]) => {
            const where = resource === B ? 'the bucket' : 'the objects';
            it(`${pattern} on ${where}: ${valid ? 'accepted' : 'refused'}`, () => {
                checkNew([statement(pattern, resource)], valid ? undefined : notApplicable);
            });
        });
        it('should expand a wildcard over the AWS actions that the action maps do not hold', () => {
            checkNew([statement('s3:*Torrent', O)]);
            checkNew([statement('s3:*Torrent', B)], notApplicable);
            checkNew([statement('s3:*Accelerate*', B)]);
            checkNew([statement('s3:*Bucket*', O)]);
        });
        describe('a policy of 19 KB with about 700 distinct wildcard actions', () => {
            // each pattern starts or ends a known action name and so is valid
            const names = [...new Set([...bucketActions, ...objectActions])].filter(a => a.startsWith('s3:'));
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
            const distinct = [...new Set(wildcards)].filter(a => a.includes(':') && !a.slice(4).includes(':'));
            const bigPolicy = last => {
                const actions = [];
                for (let i = 0; JSON.stringify(actions).length < 19000 && i < distinct.length; i++) {
                    actions.push(distinct[i]);
                }
                if (last) {
                    actions.push(last);
                }
                return policyOf([statement(actions, [B, O])]);
            };
            // The bounds only catch a return to regular expressions that backtrack:
            // for the third case below they take about 35 s, and the loops here
            // take a few milliseconds, even when the code is instrumented for coverage.
            const timeOf = policy => {
                put(policyOf([statement('s3:Delete*Tagging', [B, O])]));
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
                const { res, ms } = timeOf(policyOf([statement(actions, [B, O])]));
                assert.strictEqual(res.error.description, invalidAction);
                assert(ms < 1000, `took ${ms} ms`);
            });
        });
    });

    describe('AWS actions that the action maps do not hold', () => {
        ['s3:ReplicateDelete', 's3:ReplicateTags', 's3:GetObjectVersionForReplication', 's3:GetObjectTorrent'].forEach(
            action => {
                it(`${action} applies to objects`, () => {
                    checkStatements([statement(action, O)]);
                    checkStatements([statement(action, B)], notApplicable);
                    checkStatements([statement(['s3:ReplicateObject', action], O)]);
                });
            },
        );
        ['s3:GetAccelerateConfiguration', 's3:PutBucketPublicAccessBlock', 's3:PutInventoryConfiguration'].forEach(
            action => {
                it(`${action} applies to the bucket`, () => {
                    checkStatements([statement(action, B)]);
                    checkStatements([statement(action, O)], notApplicable);
                });
            },
        );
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
                checkStatements([statement(action, B)], invalidAction);
                checkStatements([statement(action, O)], invalidAction);
                checkStatements([statement([action], [B, O], 'Deny')], invalidAction);
                checkStatements([statement(['s3:GetObject', action], O)], invalidAction);
            });
        });
    });

    describe('case is compared as the policy evaluator compares it', () => {
        const kelvin = '\u212a';
        it('should not take the Kelvin sign for a k in a named action', () => {
            const action = `s3:GetBuc${kelvin}etObjectLockConfiguration`;
            assert.strictEqual(isActionApplicable('s3:GetBucketObjectLockConfiguration', action, log), false);
            checkStatements([statement(action, B)], invalidAction);
            checkStatements([statement(action.toUpperCase(), B)], invalidAction);
        });
        it('should not take the Kelvin sign for a k in a wildcard action', () => {
            const action = `s3:GetBuc${kelvin}et*`;
            assert.strictEqual(isActionApplicable('s3:GetBucketObjectLockConfiguration', action, log), false);
            checkStatements([statement(action, B)], invalidAction);
            checkStatements([statement('s3:GetBucke?', B)], invalidAction);
            checkStatements([statement(`s3:GetBuc${kelvin}e?*`, B)], invalidAction);
        });
        it('should still accept every other case of a name', () => {
            checkStatements([statement('s3:getbucket*', B)]);
            checkStatements([statement('S3:GetBucketObjectLockConfigurati?n', B)]);
        });
        it('should not fold a letter that has two cases into the letter it replaces', () => {
            // each string is a real action name with one letter replaced, so it
            // would match if the dotless i or the long s were folded
            [
                ['s3:Li\u017ftBucket', 's3:ListBucket', B],
                ['s3:L\u0131stBucket', 's3:ListBucket', B],
                ['s3:GetObjectTagg\u0131ng', 's3:GetObjectTagging', O],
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
                // rows Q2, Q3a and Q3b of the fixture hold the statement alone
                if (!['NotAction', 'NotResource', 'NotPrincipal'].includes(key)) {
                    checkStatements([s], error);
                }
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
