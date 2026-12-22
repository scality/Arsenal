const assert = require('assert');

const {
    handleWildcards,
    matchesWildcard,
    compileWildcard,
    matchesCompiledWildcard,
    canonicalizeCase,
} = require('../../../../lib/policyEvaluator/utils/wildcards');
const { convertConditionOperator } = require('../../../../lib/policyEvaluator/utils/conditions');
const { evaluatePolicy } = require('../../../../lib/policyEvaluator/evaluator');
const RequestContext = require('../../../../lib/policyEvaluator/RequestContext').default;
const { isActionApplicable } = require('../../../../lib/policyEvaluator/evaluator');
const checkArnMatch = require('../../../../lib/policyEvaluator/utils/checkArnMatch').default;

const log = { trace: () => {} };

// Small deterministic generator, so that a failure can be replayed
function random(seed) {
    let state = seed;
    return () => {
        state = (state * 1664525 + 1013904223) % 4294967296;
        return state / 4294967296;
    };
}

describe('matchesWildcard', () => {
    [
        ['abc', 'abc', true],
        ['abc', 'abd', false],
        ['a*c', 'abbbc', true],
        ['a*c', 'ac', true],
        ['a*c', 'acd', false],
        ['*', '', true],
        ['*', 'anything', true],
        ['**', 'x', true],
        ['?', '', false],
        ['?', 'a', true],
        ['?', 'ab', false],
        ['a?c', 'abc', true],
        ['s3:Get*', 's3:GetObject', true],
        ['s3:*Object*', 's3:PutBucketObjectLockConfiguration', true],
        ['s3:Put*Lock*', 's3:PutObjectLegalHold', false],
        ['a.c', 'abc', false],
        ['a.c', 'a.c', true],
        ['[a]', 'a', false],
        ['[a]', '[a]', true],
        ['a${*}b', 'a*b', true],
        ['a${*}b', 'aXb', false],
        ['a${?}b', 'a?b', true],
        ['a${?}b', 'aXb', false],
        ['a${$}b', 'a$b', true],
        ['${$}{*}', '${*}', true],
        ['$${*}', '$*', true],
        ['${x}', '${x}', true],
        ['${', '${', true],
        ['*${*}', 'abc*', true],
        ['*${*}', 'abc', false],
        ['', '', true],
        ['', 'a', false],
        ['a*', 'a\nb', false],
        ['a?b', 'a\nb', false],
        ['a\nb', 'a\nb', true],
        ['a*\n*b', 'a1\n2b', true],
        ['*b', 'a\nb', false],
        ['*\nb', 'a\nb', true],
    ].forEach(([pattern, value, expected]) => {
        it(`${JSON.stringify(pattern)} ${expected ? 'matches' : 'does not match'} ${JSON.stringify(value)}`, () => {
            assert.strictEqual(matchesWildcard(pattern, value), expected);
            assert.strictEqual(new RegExp(handleWildcards(pattern)).test(value), expected);
        });
    });

    it('should ignore case only when asked to', () => {
        assert.strictEqual(matchesWildcard('s3:getobject', 's3:GetObject'), false);
        assert.strictEqual(matchesWildcard('s3:getobject', 's3:GetObject', true), true);
        assert.strictEqual(matchesWildcard('s3:GET*', 's3:getobject', true), true);
    });

    describe('gives the same answer as the regular expression of handleWildcards', () => {
        const pieces = [
            'a',
            'b',
            'A',
            'B',
            '*',
            '?',
            '*',
            '?',
            '.',
            '$',
            '{',
            '}',
            '${*}',
            '${?}',
            '${$}',
            '\n',
            '\r',
            'é',
            'É',
            '\u212a',
            'k',
        ];
        const valueChars = [
            'a',
            'b',
            'A',
            'B',
            '.',
            '$',
            '*',
            '?',
            '{',
            '}',
            '\n',
            '\r',
            '\u2028',
            '\u2029',
            'é',
            'É',
            '\u212a',
            'k',
            'K',
        ];
        const pick = (rand, list) => list[Math.floor(rand() * list.length)];

        // Build a value that the pattern may match, so that matches are frequent
        function valueFor(rand, pattern) {
            let out = '';
            for (let patternIndex = 0; patternIndex < pattern.length; patternIndex++) {
                const patternChar = pattern[patternIndex];
                if (patternChar === '*') {
                    for (let extra = Math.floor(rand() * 3); extra > 0; extra--) {
                        out += pick(rand, valueChars);
                    }
                } else if (patternChar === '?') {
                    out += pick(rand, valueChars);
                } else if (pattern.startsWith('${', patternIndex) && pattern[patternIndex + 3] === '}') {
                    out += pattern[patternIndex + 2];
                    patternIndex += 3;
                } else {
                    out += rand() < 0.1 ? pick(rand, valueChars) : patternChar;
                }
            }
            return out;
        }

        [false, true].forEach(ignoreCase => {
            it(`on 60 000 generated pairs, ${ignoreCase ? 'ignoring' : 'keeping'} case`, () => {
                const rand = random(ignoreCase ? 7 : 3);
                let matches = 0;
                let differences = 0;
                const examples = [];
                for (let pairIndex = 0; pairIndex < 60000; pairIndex++) {
                    let pattern = '';
                    for (let piecesLeft = Math.floor(rand() * 9); piecesLeft > 0; piecesLeft--) {
                        pattern += pick(rand, pieces);
                    }
                    const value =
                        rand() < 0.7
                            ? valueFor(rand, pattern)
                            : Array.from({ length: Math.floor(rand() * 9) }, () => pick(rand, valueChars)).join('');
                    const expected = new RegExp(handleWildcards(pattern), ignoreCase ? 'i' : '').test(value);
                    if (expected) {
                        matches++;
                    }
                    if (matchesWildcard(pattern, value, ignoreCase) !== expected) {
                        differences++;
                        examples.push(JSON.stringify([pattern, value]));
                    }
                }
                assert(matches > 5000, `only ${matches} pairs match: the generator is too weak`);
                assert.strictEqual(differences, 0, `differences: ${examples.slice(0, 5).join(' ')}`);
            });
        });
    });

    // The bounds only catch a return to backtracking: a regular expression of
    // handleWildcards takes about 20 s for the first case and 1.1 s for a
    // single one of the third (more for the second call), and these loops take
    // a few milliseconds, even when the code is instrumented for coverage.
    describe('answers fast whatever the pattern', () => {
        const timeOf = fn => {
            const start = process.hrtime.bigint();
            fn();
            return Number(process.hrtime.bigint() - start) / 1e6;
        };
        it('with many alternating wildcards against a long value', () => {
            const pattern = `s3:${'*?'.repeat(30)}X`;
            const value = `s3:${'a'.repeat(1021)}`;
            assert.strictEqual(value.length, 1024);
            let result;
            const ms = timeOf(() => {
                result = matchesWildcard(pattern, value, true);
            });
            assert.strictEqual(result, false);
            assert(ms < 1000, `took ${ms} ms`);
        });
        it('with a value that holds a line terminator', () => {
            const pattern = `s3:${'*?'.repeat(30)}X`;
            const value = `s3:\n${'a'.repeat(1019)}`;
            let result;
            const ms = timeOf(() => {
                result = matchesWildcard(pattern, value, true);
            });
            assert.strictEqual(result, false);
            assert(ms < 1000, `took ${ms} ms`);
        });
        it('through isActionApplicable', () => {
            const ms = timeOf(() => {
                [10, 20].forEach(repeatCount => {
                    assert.strictEqual(
                        isActionApplicable(
                            's3:PutBucketObjectLockConfiguration',
                            `s3:${'*?'.repeat(repeatCount)}X`,
                            log,
                        ),
                        false,
                    );
                });
            });
            assert(ms < 250, `took ${ms} ms`);
        });
    });
});

describe('policy evaluation with the wildcard matcher', () => {
    it('should match actions case-insensitively', () => {
        assert.strictEqual(isActionApplicable('s3:GetObject', 'S3:getobject', log), true);
        assert.strictEqual(isActionApplicable('s3:GetObject', ['s3:Put*', 's3:get*'], log), true);
        assert.strictEqual(isActionApplicable('s3:GetObject', 's3:Put*', log), false);
        assert.strictEqual(isActionApplicable('s3:GetObject', 's3:GetObjec?', log), true);
    });

    it('should match arns with wildcards, per portion, and case-sensitively', () => {
        const parts = arn => arn.split(':');
        const request = 'arn:aws:s3:::bucket/Key:one';
        const relative = 'bucket/Key:one';
        assert.strictEqual(checkArnMatch('arn:aws:s3:::bucket/*', relative, parts(request)), true);
        assert.strictEqual(checkArnMatch('arn:aws:s3:::bucket/key*', relative, parts(request)), false);
        assert.strictEqual(checkArnMatch('arn:aws:s3:::bucket/Key:?ne', relative, parts(request)), true);
        assert.strictEqual(checkArnMatch('arn:aws:s3:::*', relative, parts(request)), true);
        assert.strictEqual(checkArnMatch('arn:aws:s3:::bucket/${*}', relative, parts(request)), false);
        assert.strictEqual(checkArnMatch('arn:aws:*:::bucket/*', relative, parts(request)), true);
        assert.strictEqual(checkArnMatch('arn:aws:s?:::bucket/*', relative, parts(request)), true);
        assert.strictEqual(checkArnMatch('arn:aws:sqs:::bucket/*', relative, parts(request)), false);
        assert.strictEqual(checkArnMatch('arn:aws:s3', relative, parts(request)), true);
    });

    it('should match a missing portion of the request arn as its text', () => {
        const request = ['arn', 'aws', 's3', undefined, ''];
        assert.strictEqual(checkArnMatch('arn:aws:s3:*::bkt', 'bkt', request), true);
        assert.strictEqual(checkArnMatch('arn:aws:s3:u*::bkt', 'bkt', request), true);
        assert.strictEqual(checkArnMatch('arn:aws:s3:x*::bkt', 'bkt', request), false);
        assert.strictEqual(checkArnMatch('arn:aws:s3:x::bkt', 'bkt', request), false);
    });
});

describe('matchesWildcard with other values', () => {
    it('should match a value that is not a string as its text, as a regular expression test does', () => {
        [undefined, null, 5, {}, ['a']].forEach(value => {
            const text = String(value);
            [`${text}`, '*', `${text.slice(0, 1)}*`, 'x*', 's3:GetObject'].forEach(pattern => {
                const expected = new RegExp(handleWildcards(pattern)).test(value);
                assert.strictEqual(matchesWildcard(pattern, value), expected, `${pattern} on ${text}`);
                assert.strictEqual(matchesCompiledWildcard(compileWildcard(pattern), value), expected);
            });
        });
        assert.strictEqual(isActionApplicable(undefined, 's3:GetObject', log), false);
        assert.strictEqual(isActionApplicable(undefined, '*', log), true);
        assert.strictEqual(isActionApplicable(undefined, 'u*', log), true);
        assert.strictEqual(isActionApplicable(undefined, ['s3:*', 'S3:GetObject'], log), false);
    });

    it('should never match a pattern that is not a string', () => {
        [undefined, null, 5, {}].forEach(pattern => {
            assert.strictEqual(matchesWildcard(pattern, 'anything'), false);
        });
    });

    it('should give the same answer from a compiled pattern', () => {
        const compiled = compileWildcard('s3:Get*t${*}?');
        assert.strictEqual(matchesCompiledWildcard(compiled, 's3:GetObject*x'), true);
        assert.strictEqual(matchesCompiledWildcard(compiled, 's3:GetObjectX'), false);
        assert.strictEqual(matchesCompiledWildcard(compiled, 's3:getobject*x', true), true);
    });

    describe('compares case the way a regular expression with the i flag does', () => {
        const kelvin = '\u212a';
        [
            [`s3:GetBuc${kelvin}et`, 's3:GetBucket'],
            [`s3:Get*${kelvin}`, 's3:GetBucket'],
            ['s3:GetBucke?', `s3:GetBucke${kelvin}`],
            ['s3:GetBucket', `s3:GetBuc${kelvin}et`],
            ['\u00df', 'SS'],
            ['\u0131', 'I'],
            ['\u017f', 's'],
            ['\u00e9', '\u00c9'],
        ].forEach(([pattern, value]) => {
            it(`${JSON.stringify(pattern)} on ${JSON.stringify(value)}`, () => {
                const expected = new RegExp(handleWildcards(pattern), 'i').test(value);
                assert.strictEqual(matchesWildcard(pattern, value, true), expected);
                assert.strictEqual(matchesWildcard(canonicalizeCase(pattern), canonicalizeCase(value)), expected);
            });
        });
        it('should not fold the Kelvin sign into k', () => {
            assert.notStrictEqual(canonicalizeCase(kelvin), canonicalizeCase('k'));
            assert.strictEqual(canonicalizeCase('s3:GetObject'), canonicalizeCase('S3:GETOBJECT'));
        });
    });
});

describe('policy evaluation with values that cannot be matched', () => {
    const policy = {
        Version: '2012-10-17',
        Statement: { Effect: 'Allow', Action: 's3:GetObject', Resource: 'arn:aws:s3:::superbucket/*' },
    };
    const requestContext = (method, query = {}) => {
        const rc = new RequestContext({}, query, 'superbucket', 'obj', undefined, undefined, method, 's3');
        return rc;
    };

    // The request action is the text "undefined": the results are those of the
    // regular expressions used before
    it('should not throw for a request method that has no action, and match it as text', () => {
        const rc = requestContext('objectCopy');
        assert.strictEqual(rc.getAction(), undefined);
        const evaluate = Action => evaluatePolicy(rc, { ...policy, Statement: { ...policy.Statement, Action } }, log);
        assert.strictEqual(evaluate('s3:GetObject'), 'Neutral');
        assert.strictEqual(evaluate('s3:*'), 'Neutral');
        assert.strictEqual(evaluate('*'), 'Allow');
        assert.strictEqual(evaluate('u*'), 'Allow');
    });

    describe('StringLike and StringNotLike', () => {
        // The policy values reach the operator unchanged when they hold no variable
        const stringLike = convertConditionOperator('StringLike');
        const stringNotLike = convertConditionOperator('StringNotLike');

        it('should compare numbers and booleans as text', () => {
            assert.strictEqual(stringLike('5', [5]), true);
            assert.strictEqual(stringLike('6', [5]), false);
            assert.strictEqual(stringLike('true', [true]), true);
            assert.strictEqual(stringLike('true', [false]), false);
            assert.strictEqual(stringNotLike('5', [5]), false);
            assert.strictEqual(stringNotLike('6', [5]), true);
        });
        it('should not match an empty string by accident, and never throw', () => {
            [[5], [true], [null], [{}], [['a']], [undefined]].forEach(value => {
                assert.strictEqual(stringLike('', value), false);
            });
            assert.strictEqual(stringLike('null', [null]), false);
            assert.strictEqual(stringLike('[object Object]', [{}]), false);
            assert.strictEqual(stringNotLike('anything', [null]), true);
        });
        it('should still match the strings of the same list', () => {
            assert.strictEqual(stringLike('home', [null, 'ho*']), true);
            assert.strictEqual(stringLike('home', [{}, 5, 'ho*']), true);
        });
        it('should keep the case rules: case-sensitive', () => {
            assert.strictEqual(stringLike('HOME', ['ho*']), false);
            assert.strictEqual(stringLike('home/Pete/a/x', ['home/${$}{*}']), false);
            assert.strictEqual(stringLike('line\nbreak', ['line*']), false);
        });
    });
});

describe('checkArnMatch with a trailing wildcard', () => {
    const parts = arn => arn.split(':');
    const match = (policyArn, requestArn) =>
        checkArnMatch(policyArn, requestArn.split(':').slice(5).join(':'), parts(requestArn));

    [
        ['arn:aws:s3:::examplebucket/*', 'arn:aws:s3:::examplebucket/a/b', true],
        ['arn:aws:s3:::examplebucket/*', 'arn:aws:s3:::examplebucket/', true],
        ['arn:aws:s3:::examplebucket/*', 'arn:aws:s3:::examplebucket', false],
        ['arn:aws:s3:::examplebucket/*', 'arn:aws:s3:::Examplebucket/a', false],
        ['arn:aws:s3:::examplebucket/*', 'arn:aws:s3:::examplebucket/a\nb', false],
        ['arn:aws:s3:::examplebucket/*.txt', 'arn:aws:s3:::examplebucket/a/b.txt', true],
        ['arn:aws:s3:::examplebucket/*.txt', 'arn:aws:s3:::examplebucket/.txt', true],
        ['arn:aws:s3:::examplebucket/*.txt', 'arn:aws:s3:::examplebucket/a.txt.bak', false],
        ['arn:aws:s3:::examplebucket/*.txt', 'arn:aws:s3:::examplebucket/a\u2028b.txt', false],
        ['arn:aws:s3:::examplebucket/a*a', 'arn:aws:s3:::examplebucket/a', false],
        ['arn:aws:s3:::examplebucket/a*a', 'arn:aws:s3:::examplebucket/aa', true],
        ['arn:aws:s3:::examplebucket/*:x', 'arn:aws:s3:::examplebucket/k:y:x', true],
        ['arn:aws:s3:::example*', 'arn:aws:s3:::examplebucket', true],
        ['arn:aws:s3:::*', 'arn:aws:s3:::examplebucket/k', true],
    ].forEach(([policyArn, requestArn, expected]) => {
        it(`${policyArn} ${expected ? 'matches' : 'does not match'} ${JSON.stringify(requestArn)}`, () => {
            assert.strictEqual(match(policyArn, requestArn), expected);
        });
    });
});
