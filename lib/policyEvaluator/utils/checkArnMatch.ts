import LRUCache from '../../algos/cache/LRUCache';
import { compileWildcard, hasLineTerminator, matchesCompiledWildcard, type CompiledWildcard } from './wildcards';
import { policyArnAllowedEmptyAccountId } from '../../constants';

// Compiled matchers are pure functions of the policy arn, so the cache
// needs no invalidation; the LRU cap bounds the cardinality introduced
// by policy-variable substitution (per-request values in the policy arn).
const ARN_MATCHER_CACHE_ENTRIES = 10000;
const arnMatcherCache = new LRUCache(ARN_MATCHER_CACHE_ENTRIES);

// A wildcard-free portion matches only an equal string: keep the literal
// value and skip the wildcard matching entirely. A missing portion of a short
// arn matches anything.
// A portion with one '*' and no other wildcard is a prefix and a suffix.
type PortionMatcher =
    { literal: string } | { prefix: string; suffix: string } | { pattern: CompiledWildcard } | { any: true };

type ArnMatcher = {
    relativeId: PortionMatcher;
    segments: PortionMatcher[];
    skipAccountIdCheck: boolean;
};

// '*' and '?' are AWS wildcards; '${' starts the ${*}/${?}/${$} literal
// escapes of the wildcard syntax - all of these need the wildcard path.
// Compiled once at module load; no 'g' flag, so test() is stateless.
const WILDCARD_RE = /[*?]|\$\{/;

function hasWildcards(portion: string): boolean {
    return WILDCARD_RE.test(portion);
}

// Read a portion that holds wildcards: the common shapes 'prefix*' and
// 'prefix*suffix' are matched by comparing both ends.
function wildcardPortion(portion: string): PortionMatcher {
    const star = portion.indexOf('*');
    if (star !== -1 && star === portion.lastIndexOf('*') && !/[?]|\$\{/.test(portion)) {
        return { prefix: portion.slice(0, star), suffix: portion.slice(star + 1) };
    }
    return { pattern: compileWildcard(portion) };
}

// A missing portion of a short arn matches anything, a portion without
// wildcards matches only itself.
function segmentMatcher(portion: string | undefined): PortionMatcher {
    if (portion === undefined) {
        return { any: true };
    }
    if (!hasWildcards(portion)) {
        return { literal: portion };
    }
    return wildcardPortion(portion);
}

function compileArnMatcher(policyArn: string): ArnMatcher {
    const policyArnArr = policyArn.split(':');
    // The relativeId is the last part of the ARN (for instance, a bucket and
    // object name in S3)
    // Join on ":" in case there were ":" in the relativeID at the end
    // of the arn
    let relativeId: PortionMatcher;
    if (policyArnArr.length === 6 && !hasWildcards(policyArnArr[5])) {
        relativeId = { literal: policyArnArr[5] };
    } else {
        // Match the joined relative-id as one unit so an embedded ':' (legal in
        // S3 keys) matches; <6-portion ARNs have none, match any.
        relativeId = policyArnArr.length >= 6 ? wildcardPortion(policyArnArr.slice(5).join(':')) : { any: true };
    }
    const segments: PortionMatcher[] = [];
    for (let j = 0; j < 5; j++) {
        segments.push(segmentMatcher(policyArnArr[j]));
    }
    // We want to allow an empty account ID for utapi and SUR service ARNs to not
    // break compatibility.
    const skipAccountIdCheck = policyArnAllowedEmptyAccountId.includes(policyArnArr[2]) && policyArnArr[4] === '';
    return { relativeId, segments, skipAccountIdCheck };
}

function portionMatches(matcher: PortionMatcher, value: string): boolean {
    if ('literal' in matcher) {
        return matcher.literal === value;
    }
    if ('any' in matcher) {
        return true;
    }
    // a missing portion of the request arn is matched as its text, as a
    // regular expression test did
    if (typeof value !== 'string') {
        value = String(value);
    }
    if ('prefix' in matcher) {
        const { prefix, suffix } = matcher;
        // the '*' does not take line terminators, as in the full matcher
        return (
            value.length >= prefix.length + suffix.length &&
            value.startsWith(prefix) &&
            value.endsWith(suffix) &&
            !hasLineTerminator(value.slice(prefix.length, value.length - suffix.length))
        );
    }
    return matchesCompiledWildcard(matcher.pattern, value);
}

/**
 * Checks whether an ARN from a request matches an ARN in a policy
 * to compare against each portion of the ARN from the request.
 * The comparison is case-sensitive, as on AWS.
 * @param policyArn - arn from policy
 * @param requestRelativeId - last part of the arn from the request
 * @param requestArnArr - all parts of request arn split on ":"
 * @return true if match, false if not
 */
export default function checkArnMatch(policyArn: string, requestRelativeId: string, requestArnArr: string[]): boolean {
    let matcher: ArnMatcher = arnMatcherCache.get(policyArn);
    if (matcher === undefined) {
        matcher = compileArnMatcher(policyArn);
        arnMatcherCache.add(policyArn, matcher);
    }
    // Check to see if the relative-id matches first since most likely
    // to diverge.  If not a match, the resource is not applicable so return
    // false
    if (!portionMatches(matcher.relativeId, requestRelativeId)) {
        return false;
    }
    // Check the other parts of the ARN to make sure they match.  If not,
    // return false.
    for (let j = 0; j < 5; j++) {
        if (j === 4 && matcher.skipAccountIdCheck) {
            continue;
        }
        if (!portionMatches(matcher.segments[j], requestArnArr[j])) {
            return false;
        }
    }
    // If there were matches on all parts of the ARN, return true
    return true;
}
