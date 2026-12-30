import promClient from 'prom-client';
import sinon from 'sinon';
import werelogs from 'werelogs';

import { droppedLogLinesMetricName } from '../../../lib/constants';
import { createDroppedLogLinesCounter } from '../../../lib/metrics';

async function getSamples(registry: promClient.Registry) {
    const text = await registry.getSingleMetricAsString(droppedLogLinesMetricName);
    return text.split('\n').filter(line => line && !line.startsWith('#'));
}

describe('createDroppedLogLinesCounter', () => {
    let droppedLines: sinon.SinonStub;
    let registry: promClient.Registry;

    beforeEach(() => {
        droppedLines = sinon.stub(werelogs, 'getDroppedLines').returns(0);
        registry = new promClient.Registry();
    });

    afterEach(() => {
        sinon.restore();
        promClient.register.removeSingleMetric(droppedLogLinesMetricName);
    });

    it('should export 0 when no line was dropped', async () => {
        createDroppedLogLinesCounter([registry]);
        expect(await getSamples(registry)).toEqual(['s3_dropped_log_lines_total 0']);
    });

    it('should export the current werelogs total at each collection', async () => {
        createDroppedLogLinesCounter([registry]);
        droppedLines.returns(3);
        expect(await getSamples(registry)).toEqual(['s3_dropped_log_lines_total 3']);
        expect(await getSamples(registry)).toEqual(['s3_dropped_log_lines_total 3']);
        droppedLines.returns(5);
        expect(await getSamples(registry)).toEqual(['s3_dropped_log_lines_total 5']);
    });

    it('should use the global registry by default', () => {
        const counter = createDroppedLogLinesCounter();
        expect(promClient.register.getSingleMetric(droppedLogLinesMetricName)).toBe(counter);
    });

    it('should register with the provided registries only', () => {
        const otherRegistry = new promClient.Registry();
        const counter = createDroppedLogLinesCounter([registry, otherRegistry]);
        expect(registry.getSingleMetric(droppedLogLinesMetricName)).toBe(counter);
        expect(otherRegistry.getSingleMetric(droppedLogLinesMetricName)).toBe(counter);
        expect(promClient.register.getSingleMetric(droppedLogLinesMetricName)).toBeUndefined();
    });

    it('should export extra labels along with the registry default labels', async () => {
        registry.setDefaultLabels({ job: 'repd' });
        createDroppedLogLinesCounter([registry], { session_id: 1 });
        droppedLines.returns(4);
        expect(await getSamples(registry)).toEqual(['s3_dropped_log_lines_total{session_id="1",job="repd"} 4']);
    });
});
