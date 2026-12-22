// * represents any combo of characters
// ? represents any single character

// TODO: Note that there are special rules for * in Principal.
// Handle when working with bucket policies.

// Replace all '*' with '.*' (allow any combo of letters)
// and all '?' with '.{1}' (allow for any one character)
// If *, ? or $ are enclosed in ${}, keep literal *, ?, or $
function characterMap(char: string) {
    const map = {
        '\\*': '.*?',
        '\\?': '.{1}',
        '\\$\\{\\*\\}': '\\*',
        '\\$\\{\\?\\}': '\\?',
        '\\$\\{\\$\\}': '\\$',
    };
    return map[char];
}

/**
 * Converts string into a string that has all regEx characters escaped except
 * for those needed to check for AWS wildcards.  Converted string can then
 * be used for a regEx comparison.
 * @param string - any input string
 * @return converted string
 */
export const handleWildcards = (string: string) => {
    // Escape all regExp special characters
    // Then replace the AWS special characters with regExp equivalents
    const regExStr = string
        .replace(/[\\^$*+?.()|[\]{}]/g, '\\$&')
        .replace(/(\\\*)|(\\\?)|(\\\$\\\{\\\*\\\})|(\\\$\\\{\\\?\\\})|(\\\$\\\{\\\$\\\})/g, characterMap);
    return `^${regExStr}$`;
};

const STAR = 42; // *
const QUESTION = 63; // ?
const DOLLAR = 36; // $
const OPEN_BRACE = 123; // {
const CLOSE_BRACE = 125; // }

// Tokens of a compiled pattern: a wildcard or the code of a character
const TOKEN_STAR = -1;
const TOKEN_ANY = -2;

/** A wildcard pattern read once, to be matched many times */
export type CompiledWildcard = Int32Array;

// The characters a regular expression '.' does not match. Wildcards keep that
// rule so that the results are the same as with handleWildcards.
function isLineTerminator(code: number): boolean {
    return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

// No 'g' flag, so test() keeps no state
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;

/**
 * Tell whether a string holds one of the characters that '*' and '?' never
 * match: \n, \r, U+2028 and U+2029.
 * @param value - string to look at
 * @return true if it holds one
 */
export function hasLineTerminator(value: string): boolean {
    return LINE_TERMINATOR_RE.test(value);
}

function canonicalize(code: number): number {
    const upper = String.fromCharCode(code).toUpperCase();
    if (upper.length !== 1) {
        return code;
    }
    const upperCode = upper.charCodeAt(0);
    if (code >= 128 && upperCode < 128) {
        return code;
    }
    return upperCode;
}

// Same character comparison as a regular expression with the 'i' flag and
// without the 'u' flag.
function sameCharIgnoreCase(first: number, second: number): boolean {
    return first === second || canonicalize(first) === canonicalize(second);
}

/**
 * Put a string in the form in which two strings are equal exactly when a
 * regular expression with the 'i' flag (and without the 'u' flag) treats
 * them as equal. It is not the same as toLowerCase: the Kelvin sign
 * U+212A is not a 'k' here, as it is not for the policy evaluator.
 * @param value - any string
 * @return the string with every character in its canonical case
 */
export function canonicalizeCase(value: string): string {
    let ascii = true;
    for (let i = 0; i < value.length; i++) {
        if (value.charCodeAt(i) >= 128) {
            ascii = false;
            break;
        }
    }
    if (ascii) {
        return value.toUpperCase();
    }
    let out = '';
    for (let i = 0; i < value.length; i++) {
        out += String.fromCharCode(canonicalize(value.charCodeAt(i)));
    }
    return out;
}

/**
 * Read a wildcard pattern the way handleWildcards does: '*' and '?' are
 * wildcards, ${*}, ${?} and ${$} stand for the character between the braces.
 * @param pattern - pattern from a policy
 * @return the pattern in a form that matchesCompiledWildcard uses
 */
export function compileWildcard(pattern: string): CompiledWildcard {
    const tokens = new Int32Array(pattern.length);
    let count = 0;
    for (let pos = 0; pos < pattern.length;) {
        const code = pattern.charCodeAt(pos);
        if (code === STAR) {
            tokens[count++] = TOKEN_STAR;
            pos++;
        } else if (code === QUESTION) {
            tokens[count++] = TOKEN_ANY;
            pos++;
        } else if (
            code === DOLLAR &&
            pattern.charCodeAt(pos + 1) === OPEN_BRACE &&
            pattern.charCodeAt(pos + 3) === CLOSE_BRACE &&
            [STAR, QUESTION, DOLLAR].includes(pattern.charCodeAt(pos + 2))
        ) {
            tokens[count++] = pattern.charCodeAt(pos + 2);
            pos += 4;
        } else {
            tokens[count++] = code;
            pos++;
        }
    }
    return tokens.subarray(0, count);
}

function tokenMatches(token: number, code: number, ignoreCase: boolean): boolean {
    return token === TOKEN_ANY || token === code || (ignoreCase && sameCharIgnoreCase(token, code));
}

// Exact but slower matching, used only when the value holds a line terminator,
// which a wildcard never matches: the greedy loop below is not exact then.
function matchWithTerminators(tokens: CompiledWildcard, value: string, ignoreCase: boolean): boolean {
    // reachable[tokenIndex]: the characters read so far match the first tokenIndex tokens
    let reachable = new Array<boolean>(tokens.length + 1).fill(false);
    reachable[0] = true;
    for (let tokenIndex = 0; tokenIndex < tokens.length && tokens[tokenIndex] === TOKEN_STAR; tokenIndex++) {
        reachable[tokenIndex + 1] = true;
    }
    for (let valueIndex = 0; valueIndex < value.length; valueIndex++) {
        const code = value.charCodeAt(valueIndex);
        const next = new Array<boolean>(tokens.length + 1).fill(false);
        for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex++) {
            if (tokens[tokenIndex] === TOKEN_STAR) {
                // the star matches nothing here, or takes this character
                next[tokenIndex + 1] = next[tokenIndex] || (reachable[tokenIndex + 1] && !isLineTerminator(code));
            } else if (reachable[tokenIndex]) {
                next[tokenIndex + 1] =
                    !(tokens[tokenIndex] === TOKEN_ANY && isLineTerminator(code)) &&
                    tokenMatches(tokens[tokenIndex], code, ignoreCase);
            }
        }
        reachable = next;
    }
    return reachable[tokens.length];
}

/**
 * Tell whether a value matches a compiled wildcard pattern. See
 * matchesWildcard.
 * @param tokens - pattern from compileWildcard
 * @param value - string to test
 * @param ignoreCase - compare letters without regard to case
 * @return true if the whole value matches the pattern
 */
export function matchesCompiledWildcard(tokens: CompiledWildcard, value: string, ignoreCase = false): boolean {
    // a value that is not a string is matched as its text, as a regular
    // expression test does (undefined is "undefined")
    if (typeof value !== 'string') {
        value = String(value);
    }
    if (hasLineTerminator(value)) {
        return matchWithTerminators(tokens, value, ignoreCase);
    }
    const tokenCount = tokens.length;
    const valueLength = value.length;
    let tokenIndex = 0;
    let valueIndex = 0;
    // where the last '*' of the pattern ends and how much of the value it has taken
    let afterStar = -1;
    let starEnd = 0;
    while (valueIndex < valueLength) {
        if (tokenIndex < tokenCount) {
            const token = tokens[tokenIndex];
            if (token === TOKEN_STAR) {
                tokenIndex++;
                afterStar = tokenIndex;
                starEnd = valueIndex;
                continue;
            }
            if (tokenMatches(token, value.charCodeAt(valueIndex), ignoreCase)) {
                tokenIndex++;
                valueIndex++;
                continue;
            }
        }
        if (afterStar === -1) {
            return false;
        }
        // let the last '*' take one more character and try again
        starEnd++;
        valueIndex = starEnd;
        tokenIndex = afterStar;
    }
    while (tokenIndex < tokenCount && tokens[tokenIndex] === TOKEN_STAR) {
        tokenIndex++;
    }
    return tokenIndex === tokenCount;
}

/**
 * Tell whether a value matches a policy wildcard pattern: '*' matches any
 * sequence of characters, '?' any single character, and ${*}, ${?} and ${$}
 * stand for a plain '*', '?' and '$'. The result is the same as testing
 * new RegExp(handleWildcards(pattern), ignoreCase ? 'i' : '') on the value, but
 * no regular expression is built and nothing backtracks over earlier
 * wildcards: the time is bounded by the length of the pattern times the length
 * of the value, whatever the pattern holds. A value that is not a string is
 * matched as its text, and a pattern that is not a string matches nothing.
 * @param pattern - pattern from a policy
 * @param value - string to test
 * @param ignoreCase - compare letters without regard to case
 * @return true if the whole value matches the pattern
 */
export function matchesWildcard(pattern: string, value: string, ignoreCase = false): boolean {
    // a pattern that is not a string never matches
    if (typeof pattern !== 'string') {
        return false;
    }
    return matchesCompiledWildcard(compileWildcard(pattern), value, ignoreCase);
}
