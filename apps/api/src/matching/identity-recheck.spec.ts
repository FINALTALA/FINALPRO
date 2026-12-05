import {
  escalationStatus,
  recheckBackoffSeconds,
} from './identity-recheck.service';

describe('shopper report - escalation status from the job as it actually is', () => {
  const done = (outcome: string) => ({ status: 'DONE' as const, outcome });

  it('DONE is a success only when the evidence was actually recorded', () => {
    expect(escalationStatus(done('RECORDED 6f1c'))).toBe('RECORDED');
    expect(escalationStatus(done('ALREADY_RECORDED'))).toBe('RECORDED');
    expect(escalationStatus(done('STALE_LINK'))).toBe('STALE_LINK');
    expect(escalationStatus(done('NOT_LINKED'))).toBe('NOT_LINKED');
    // an outcome the mapping does not know is never shown as a success
    expect(escalationStatus(done('SOMETHING_ELSE'))).toBe('FAILED');
    expect(escalationStatus({ status: 'DONE', outcome: null })).toBe('FAILED');
  });

  it('waiting, retrying and given up are told apart - DEAD is never "queued"', () => {
    expect(escalationStatus({ status: 'PENDING', outcome: null })).toBe(
      'QUEUED',
    );
    expect(escalationStatus({ status: 'PROCESSING', outcome: null })).toBe(
      'QUEUED',
    );
    expect(escalationStatus({ status: 'FAILED', outcome: null })).toBe(
      'RETRYING',
    );
    expect(escalationStatus({ status: 'DEAD', outcome: null })).toBe('FAILED');
    expect(escalationStatus(null)).toBe('FAILED');
  });

  it('retries back off 30 s, 60 s, 120 s ... up to one hour', () => {
    expect([1, 2, 3, 4].map(recheckBackoffSeconds)).toEqual([30, 60, 120, 240]);
    expect(recheckBackoffSeconds(20)).toBe(3600);
  });
});
