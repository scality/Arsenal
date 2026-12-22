import assert from 'assert';
import { errorInstances } from '../errors';
import type { ArsenalError } from '../errors';
import { validateResourcePolicy } from '../policy/policyValidator';
import { actionMapBucketLevel, actionMapObjectLevel } from '../policyEvaluator/utils/actionMaps';
import { canonicalizeCase, compileWildcard, matchesCompiledWildcard } from '../policyEvaluator/utils/wildcards';

/**
 * Format of json policy:
 *  {
 *      "Id": "Policy id",
 *      "Version": "version date",
 *      "Statement": [
 *          {
 *              "Sid": "Statement id",
 *              "Effect": "Allow",
 *              "Principal": "*",
 *              "Action": "s3:*",
 *              "Resource": "arn:aws:s3:::examplebucket/bucket2/object"
 *          },
 *          {
 *              "Sid": "Statement id",
 *              "Effect": "Deny",
 *              "Principal": {
 *                  "AWS": ["arn:aws:iam::<account_id>", "different_account_id"]
 *              },
 *              "Action": [ "s3:*" ],
 *              "Resource": [
 *                  "arn:aws:s3:::examplebucket", "arn:aws:s3:::otherbucket/*"],
 *              "Condition": {
 *                 "StringNotLike": {
 *                      "aws:Referer": [
 *                          "http://www.example.com/", "http://example.com/*"]
 *                  }
 *              }
 *          }
 *      ]
 *  }
 */

// Action names are compared case-insensitively, with the same rule as the
// policy evaluator (so the Kelvin sign U+212A is not a 'k' in either).
const knownActions = (actionMap: Record<string, string>) => [
    ...new Set(Object.values(actionMap).map(canonicalizeCase)),
];
const bucketLevelActions = knownActions(actionMapBucketLevel);
const objectLevelActions = knownActions(actionMapObjectLevel);
const bucketLevelActionSet = new Set<string>(bucketLevelActions);
const objectLevelActionSet = new Set<string>(objectLevelActions);

// The kinds of resource an action applies to: the bucket, its objects or both.
type ActionLevels = { bucket: boolean; object: boolean };

// The levels of an action that the action maps know, named or matched by a
// wildcard, or undefined for any other action.
function getActionLevels(action: string): ActionLevels | undefined {
    const canonicalAction = canonicalizeCase(action);
    if (!canonicalAction.includes('*') && !canonicalAction.includes('?')) {
        if (objectLevelActionSet.has(canonicalAction)) {
            return { bucket: false, object: true };
        }
        if (bucketLevelActionSet.has(canonicalAction)) {
            return { bucket: true, object: false };
        }
        return undefined;
    }
    // A wildcard action covers every action it matches
    const pattern = compileWildcard(canonicalAction);
    const bucket = bucketLevelActions.some(known => matchesCompiledWildcard(pattern, known));
    const object = objectLevelActions.some(known => matchesCompiledWildcard(pattern, known));
    return bucket || object ? { bucket, object } : undefined;
}

export type BucketPolicyMetadata = {
    Id?: string;
    Version: string;
    Statement: {
        Sid?: string;
        Effect: 'Allow' | 'Deny';
        Principal: string | { AWS: string | string[] };
        Action: string | string[];
        Resource: string | string[];
        Condition?: Record<string, Record<string, string | string[] | number>>;
    }[];
};

export default class BucketPolicy {
    private json: string;
    private policy?: BucketPolicyMetadata;

    /**
     * Create a Bucket Policy instance
     * @param json - the json policy
     * @return - BucketPolicy instance
     */
    constructor(json: string) {
        this.json = json;
    }

    /**
     * Get the bucket policy
     * @return - the bucket policy or error
     */
    getBucketPolicy() {
        const policy = this.getPolicy();
        return policy;
    }

    /**
     * Get the bucket policy array
     * @return - contains error if policy validation fails
     */
    private getPolicy(): { error: ArsenalError } | any {
        if (!this.json || this.json === '') {
            return { error: errorInstances.MalformedPolicy.customizeDescription('request json is empty or undefined') };
        }
        const validSchema = validateResourcePolicy(this.json);
        if (validSchema.error) {
            return validSchema;
        }
        this.setStatementArray();
        const valAcRes = this.validateActionResource();
        if (valAcRes.error) {
            return valAcRes;
        }

        return this.policy;
    }

    private setStatementArray() {
        this.policy = <BucketPolicyMetadata>JSON.parse(this.json);
        if (!Array.isArray(this.policy.Statement)) {
            const statement = this.policy.Statement;
            this.policy.Statement = [statement];
        }
    }

    /**
     * Validate that each action of each statement applies to at least one
     * resource of its statement: a bucket action to the bucket, an object
     * action to objects, a wildcard action to what it matches. One invalid
     * statement, Deny included, refuses the whole policy. An action that the
     * action maps do not know, and a statement without action, is not judged.
     * This check is made when a policy is put, never when a stored policy is
     * loaded, so a policy stored earlier keeps working.
     * @return - contains error or empty obj
     */
    private validateActionResource(): { error?: ArsenalError } {
        // Each distinct action is classified once per policy
        const levels = new Map<string, ActionLevels | undefined>();
        const levelsOf = (action: string) => {
            if (!levels.has(action)) {
                levels.set(action, getActionLevels(action));
            }
            return levels.get(action);
        };
        const invalid = this.policy?.Statement.some((s: any) => {
            const actions: string[] = typeof s.Action === 'string' ? [s.Action] : s.Action;
            const resources: string[] = typeof s.Resource === 'string' ? [s.Resource] : s.Resource;
            const objectResource = resources.some(r => r.includes('/'));
            const bucketResource = resources.some(r => !r.includes('/'));
            return actions.some(action => {
                const l = levelsOf(action);
                return l && !((l.bucket && bucketResource) || (l.object && objectResource));
            });
        });
        if (invalid) {
            return {
                error: errorInstances.MalformedPolicy.customizeDescription(
                    'Action does not apply to any resource(s) in statement',
                ),
            };
        }
        return {};
    }

    /**
     * Call resource policy schema validation function
     * @param policy - the bucket policy object to validate
     */
    static validatePolicy(policy: BucketPolicyMetadata) {
        // only the BucketInfo constructor calls this function
        // and BucketInfo will always be passed an object
        const validated = validateResourcePolicy(JSON.stringify(policy));
        assert.deepStrictEqual(validated, { error: null, valid: true });
    }
}
