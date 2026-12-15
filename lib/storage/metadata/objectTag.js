// Tag of an object value as returned by the metadata backend: an opaque string that
// changes when the stored value changes, sent back in a `matches` write condition.
// It is kept as a non-enumerable property of the object metadata, so that it is never
// serialized, hence never written back into the metadata.

const TAG_PROPERTY = 'mdTag';

function setObjectTag(objMD, tag) {
    if (objMD && typeof objMD === 'object' && typeof tag === 'string') {
        Object.defineProperty(objMD, TAG_PROPERTY, { value: tag, configurable: true });
    }
    return objMD;
}

function getObjectTag(objMD) {
    return objMD ? objMD[TAG_PROPERTY] : undefined;
}

module.exports = { setObjectTag, getObjectTag };
