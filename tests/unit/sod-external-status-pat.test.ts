import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SODLifecycleService } from '../../src/services/service-order/sod.lifecycle.service';

test('portal PAT results are completions, never INPROGRESS or RETURN', () => {
    for (const s of ['PAT_REJECTED', 'PAT_OPMC_REJECTED', 'OPMC_PAT_SKIP', 'PAT_OPMC_PASSED', 'PAT_CORRECTED', 'HO_REJECTED']) {
        assert.equal(SODLifecycleService.mapExternalStatusToSltsStatus(s), 'COMPLETED', s);
    }
});

test('the other portal statuses keep their mapping', () => {
    assert.equal(SODLifecycleService.mapExternalStatusToSltsStatus('INSTALL_CLOSED'), 'INSTALL_CLOSED');
    assert.equal(SODLifecycleService.mapExternalStatusToSltsStatus('PROV_CLOSED'), 'PROV_CLOSED');
    assert.equal(SODLifecycleService.mapExternalStatusToSltsStatus('ASSIGNED'), 'ASSIGNED');
    assert.equal(SODLifecycleService.mapExternalStatusToSltsStatus('RETURN_PENDING'), 'RETURN');
    assert.equal(SODLifecycleService.mapExternalStatusToSltsStatus('INPROGRESS'), 'INPROGRESS');
});
