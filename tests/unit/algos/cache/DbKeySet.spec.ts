import DbKeySet from '../../../../lib/algos/cache/DbKeySet';
const { orderMismatchKeys } = require('../list/listV1');

describe('DbKeySet', () => {
    it('should sort keys in database order', () => {
        const { dbFirst, dbSecond } = orderMismatchKeys;
        const keySet = new DbKeySet([dbSecond, 'b']);
        keySet.insert(dbFirst);
        keySet.insert('a');
        expect([...keySet]).toEqual(['a', 'b', dbFirst, dbSecond]);
    });
});
