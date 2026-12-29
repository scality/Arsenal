import { OrderedSet } from '@js-sdsl/ordered-set';
const { compareDbKeys } = require('../list/tools');

/**
 * Set of database keys, sorted in the order of the database
 */
export default class DbKeySet extends OrderedSet<string> {
    constructor(keys: string[] | OrderedSet<string> = []) {
        super(keys, compareDbKeys);
    }
}
