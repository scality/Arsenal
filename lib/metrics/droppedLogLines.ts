import promClient from 'prom-client';
import { getDroppedLines } from 'werelogs';

import { droppedLogLinesMetricName } from '../constants';

/**
 * Create a counter of the log lines werelogs dropped in this process because
 * the log output stream buffer was full.
 *
 * The metric name is shared by all S3 components: they are told apart by their
 * labels (e.g. `job`, `instance`), including the default labels of the
 * registries and the optional extra labels.
 *
 * @param [registers] - registries to register the counter with (default: the
 * global prom-client registry)
 * @param [labels] - extra labels to attach to the counter, with their values
 * (e.g. `{ session_id: 1 }`)
 * @return the counter, updated at collection time
 */
export function createDroppedLogLinesCounter(
    registers?: promClient.Registry[],
    labels: Record<string, string | number> = {},
): promClient.Counter<string> {
    return new promClient.Counter({
        name: droppedLogLinesMetricName,
        help: 'Number of log lines dropped because the log output stream buffer was full',
        labelNames: Object.keys(labels),
        registers,
        collect() {
            // werelogs maintains the running total: replace the value
            // instead of adding to the one from the previous collection
            this.reset();
            this.inc(labels, getDroppedLines());
        },
    });
}
