import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderCitationLinks, resolveClaimStatus } from './citations';
import type { ProvenanceReport } from '../types';

function makeReport(): ProvenanceReport {
  return {
    evidenceStore: {
      'ev-111111': {
        key: 'ev-111111',
        toolCallId: 'tc1',
        toolName: 'medik__get-everything',
        args: {},
        content: 'UMLS:C0002844 stimulates TMPRSS2',
        isEmpty: false,
        timestamp: '2026-11-28T00:00:00Z',
      },
    },
    claims: [
      {
        id: 'C1',
        kind: 'observed',
        claim: 'Androgens stimulate TMPRSS2',
        evidenceKey: 'ev-111111',
        excerpt: 'UMLS:C0002844 stimulates TMPRSS2',
        keyValid: true,
        excerptVerified: true,
        status: 'certified',
      },
      {
        id: 'C2',
        kind: 'marked',
        claim: 'AR blockade may lower TMPRSS2',
        premises: ['C1'],
        keyValid: false,
        excerptVerified: false,
        status: 'inferred',
      },
      {
        id: 'C3',
        kind: 'marked',
        claim: 'Unfounded extrapolation',
        premises: ['C4'],
        keyValid: false,
        excerptVerified: false,
        status: 'premise-failed',
        failedPremises: ['C4'],
      },
    ],
    uncitedKeys: [],
    hasEvidence: true,
  };
}

describe('renderCitationLinks', () => {
  it('renders [C1], [C2], [C1, C2] with status-specific colors and tooltips', () => {
    const report = makeReport();
    const out = renderCitationLinks(
      'Fact [C1], inference [C2], combined [C1, C2], broken [C3].',
      report
    );

    assert.match(out, /text-emerald-600[^>]*title="\[OBSERVED · CERTIFIED\] Androgens stimulate TMPRSS2">\[C1\]<\/sup>/);
    assert.match(out, /text-sky-600[^>]*title="\[MARKED · INFERRED\] AR blockade may lower TMPRSS2">\[C2\]<\/sup>/);
    assert.match(out, /text-red-600[^>]*title="\[MARKED · PREMISE-FAILED\] Unfounded extrapolation — failed premises: C4">\[C3\]<\/sup>/);
  });

  it('does not clobber markdown links or unknown [C99] tokens', () => {
    const report = makeReport();
    const input = 'See [C1](https://example.org) and complement [C99].';
    assert.equal(renderCitationLinks(input, report), input);
  });

  it('keeps legacy [ev-XXXXXX] citation rendering working', () => {
    const report = makeReport();
    const out = renderCitationLinks('Legacy citation [ev-111111].', report);
    assert.match(out, /text-emerald-600[^>]*>\[C1\]<\/sup>/);
  });

  it('falls back cleanly for legacy claims without status field', () => {
    assert.equal(
      resolveClaimStatus({
        claim: 'Legacy certified',
        evidenceKey: 'ev-111111',
        excerpt: 'x',
        keyValid: true,
        excerptVerified: true,
      }),
      'certified'
    );
    assert.equal(
      resolveClaimStatus({
        claim: 'Legacy unverified',
        evidenceKey: 'ev-111111',
        excerpt: 'x',
        keyValid: true,
        excerptVerified: false,
      }),
      'unverified'
    );
    assert.equal(
      resolveClaimStatus({
        claim: 'Legacy rejected',
        evidenceKey: 'ev-bad000',
        excerpt: 'x',
        keyValid: false,
        excerptVerified: false,
      }),
      'rejected'
    );
  });
});
