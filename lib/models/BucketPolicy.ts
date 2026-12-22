import assert from 'assert';
import { errorInstances } from '../errors';
import type { ArsenalError } from '../errors';
import { validateResourcePolicy } from '../policy/policyValidator';
import { actionMapBucketLevel, actionMapObjectLevel } from '../policyEvaluator/utils/actionMaps';
import { canonicalizeCase, compileWildcard, matchesCompiledWildcard } from '../policyEvaluator/utils/wildcards';
import { awsBucketLevelActions, awsObjectLevelActions, unsupportedPolicyActions } from './bucketPolicyActions';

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
const lowerCased = (actions: string[]) => [...new Set(actions.map(canonicalizeCase))];
const unsupportedActions = new Set(lowerCased(unsupportedPolicyActions));
const withoutUnsupported = (actions: string[]) => actions.filter(action => !unsupportedActions.has(action));
const bucketLevelActions = withoutUnsupported(
    lowerCased([...Object.values(actionMapBucketLevel), ...awsBucketLevelActions]),
);
const objectLevelActions = withoutUnsupported(
    lowerCased([...Object.values(actionMapObjectLevel), ...awsObjectLevelActions]),
);
const bucketLevelActionSet = new Set<string>(bucketLevelActions);
const objectLevelActionSet = new Set<string>(objectLevelActions);

// Elements of a statement that the schema describes. Others are refused, as
// they would be stored and ignored.
const supportedStatementKeys = new Set(['Sid', 'Effect', 'Principal', 'Action', 'Resource', 'Condition']);

// The kinds of resource an action applies to: the bucket, its objects or
// both. 'invalid' is an action that is not one of a bucket policy.
type ActionLevels = { bucket: boolean; object: boolean } | 'invalid';
const BOTH_LEVELS: ActionLevels = { bucket: true, object: true };

const INVALID_ACTION = 'Policy has invalid action';
const NOT_APPLICABLE = 'Action does not apply to any resource(s) in statement';

function getActionLevels(action: string): ActionLevels {
    const canonicalAction = canonicalizeCase(action);
    if (canonicalAction === '*' || canonicalAction === canonicalizeCase('s3:*')) {
        return BOTH_LEVELS;
    }
    if (!canonicalAction.includes('*') && !canonicalAction.includes('?')) {
        if (objectLevelActionSet.has(canonicalAction)) {
            return { bucket: false, object: true };
        }
        if (bucketLevelActionSet.has(canonicalAction)) {
            return { bucket: true, object: false };
        }
        // an action of another AWS resource type (access point, job, ...) is
        // not valid in a bucket policy
        return 'invalid';
    }
    // A wildcard action covers every action it matches
    const pattern = compileWildcard(canonicalAction);
    const bucket = bucketLevelActions.some(known => matchesCompiledWildcard(pattern, known));
    const object = objectLevelActions.some(known => matchesCompiledWildcard(pattern, known));
    if (bucket || object) {
        return { bucket, object };
    }
    // matching only actions of other resource types, or nothing, is no action of a bucket policy
    return 'invalid';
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
     * Validate that each action of each statement exists and applies to at
     * least one resource of its statement: a bucket action to the bucket, an
     * object action to objects, a wildcard action to what it matches. One
     * invalid statement, Deny included, refuses the whole policy.
     * This check is made when a policy is put, never when a stored policy is
     * loaded, so a policy stored earlier keeps working.
     * @return - contains error or empty obj
     */
    private validateActionResource(): { error?: ArsenalError } {
        const refuse = (description: string) => ({
            error: errorInstances.MalformedPolicy.customizeDescription(description),
        });
        // Each distinct action is classified once per policy
        const levels = new Map<string, ActionLevels>();
        const levelsOf = (action: string) => {
            let actionLevels = levels.get(action);
            if (!actionLevels) {
                actionLevels = getActionLevels(action);
                levels.set(action, actionLevels);
            }
            return actionLevels;
        };
        for (const statement of this.policy!.Statement) {
            for (const key of Object.keys(statement)) {
                if (!supportedStatementKeys.has(key)) {
                    // The negated element beside the element it negates is an
                    // error of its own on AWS
                    const negated = key.startsWith('Not') ? key.slice(3) : '';
                    return refuse(
                        ['Action', 'Resource', 'Principal'].includes(negated)
                            ? `Statement/policy already has instance of ${negated}`
                            : 'Policy statement contains unsupported elements',
                    );
                }
            }
            const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
            const resources = Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource];
            if (actions.length === 0) {
                return refuse('Missing required field Action cannot be empty!');
            }
            // A resource without '/' names a bucket, unless it has a wildcard:
            // then it may name anything, and the resource check of the API
            // refuses it with its own message.
            let bucketResource = false;
            let objectResource = false;
            resources.forEach(resource => {
                if (resource.includes('/')) {
                    objectResource = true;
                } else if (resource.includes('*') || resource.includes('?')) {
                    bucketResource = true;
                    objectResource = true;
                } else {
                    bucketResource = true;
                }
            });
            let notApplicable = false;
            for (const action of actions) {
                const level = levelsOf(action);
                if (level === 'invalid') {
                    return refuse(INVALID_ACTION);
                }
                if (!((level.bucket && bucketResource) || (level.object && objectResource))) {
                    notApplicable = true;
                }
            }
            if (notApplicable) {
                return refuse(NOT_APPLICABLE);
            }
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
