import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TaintKeyProvenanceTracker,
  stripProvenanceBlock,
} from './provenance.js';

function makeToolCall(id: string, name: string, args: Record<string, unknown> = {}) {
  return { id, name, arguments: args };
}

function wrapProvenance(claims: unknown[], body = 'Response text'): string {
  return `${body}\n<provenance>${JSON.stringify(claims)}</provenance>`;
}

describe('TaintKeyProvenanceTracker — epistemic stratification & DAG certification', () => {
  it('certifies a valid observed claim with matching excerpt and taint key', () => {
    const tracker = new TaintKeyProvenanceTracker();
    const { key } = tracker.addEvidence(
      makeToolCall('tc1', 'medik__get-everything', { entity: 'TMPRSS2' }),
      '{"source":"UMLS:C0002844","target":"NCBIGene:7113","label":"stimulates","pmid":"PMID:11322890"}'
    );
    assert.ok(key);

    const text = wrapProvenance([
      {
        id: 'C1',
        kind: 'observed',
        claim: 'Androgens stimulate TMPRSS2',
        evidenceKey: key,
        excerpt: 'UMLS:C0002844 → stimulates → NCBIGene:7113 (PMID:11322890)',
        sourceIds: ['PMID:11322890'],
      },
    ]);

    const report = tracker.verifyStructuredClaims(text);
    assert.equal(report.claims.length, 1);
    assert.equal(report.claims[0].id, 'C1');
    assert.equal(report.claims[0].kind, 'observed');
    assert.equal(report.claims[0].status, 'certified');
    assert.equal(report.claims[0].keyValid, true);
    assert.equal(report.claims[0].excerptVerified, true);
    assert.equal(report.uncitedKeys.length, 0);
    assert.equal(report.summary?.byKind.observed, 1);
    assert.equal(report.summary?.byStatus.certified, 1);
    assert.equal(report.summary?.hasFailures, false);
  });

  it('rejects fabricated taint keys and marks empty tool outputs unciteable', () => {
    const tracker = new TaintKeyProvenanceTracker();
    const empty = tracker.addEvidence(
      makeToolCall('tc-empty', 'medik__get-everything'),
      '[]'
    );
    assert.equal(empty.key, null);
    assert.match(empty.annotatedResult, /\[NO DATA\]/);

    const text = wrapProvenance([
      {
        id: 'C1',
        kind: 'observed',
        claim: 'Fabricated interaction',
        evidenceKey: 'ev-deadbe',
        excerpt: 'CHEBI:16330 stimulates NCBIGene:7113',
      },
    ]);

    const report = tracker.verifyStructuredClaims(text);
    assert.equal(report.claims[0].status, 'rejected');
    assert.equal(report.claims[0].keyValid, false);
    assert.equal(report.summary?.hasFailures, true);
    assert.equal(report.summary?.byStatus.rejected, 1);
  });

  it('marks valid key with fabricated excerpt as unverified', () => {
    const tracker = new TaintKeyProvenanceTracker();
    const { key } = tracker.addEvidence(
      makeToolCall('tc1', 'medik__get-everything'),
      '{"source":"CHEBI:16330","target":"NCBIGene:7113","label":"increases expression"}'
    );

    const text = wrapProvenance([
      {
        id: 'C1',
        kind: 'observed',
        claim: 'Dexamethasone upregulates TMPRSS2',
        evidenceKey: key,
        excerpt: 'CHEBI:41879 → increases expression → NCBIGene:7113',
      },
    ]);

    const report = tracker.verifyStructuredClaims(text);
    assert.equal(report.claims[0].keyValid, true);
    assert.equal(report.claims[0].excerptVerified, false);
    assert.equal(report.claims[0].status, 'unverified');
    assert.equal(report.summary?.hasFailures, true);
  });

  it('prevents grade laundering: compute tool output claimed as observed is reclassified as derived', () => {
    const tracker = new TaintKeyProvenanceTracker();
    const { key } = tracker.addEvidence(
      makeToolCall('tc-py', 'python__execute_python', { code: 'print(42.5)' }),
      'Mean reduction: 42.5% across n=12 samples'
    );

    const text = wrapProvenance([
      {
        id: 'C1',
        kind: 'observed',
        claim: 'Mean reduction is 42.5%',
        evidenceKey: key,
        excerpt: 'Mean reduction: 42.5% across n=12 samples',
      },
    ]);

    const report = tracker.verifyStructuredClaims(text);
    assert.equal(report.claims[0].kind, 'derived');
    assert.equal(report.claims[0].claimedKind, 'observed');
    assert.equal(report.claims[0].status, 'certified');
    assert.ok(
      report.claims[0].issues?.some(i => i.includes('reclassified as derived')),
      'expected downgrade issue note'
    );
  });

  it('flags declared claim missing sourceIds locator while certifying excerpt', () => {
    const tracker = new TaintKeyProvenanceTracker();
    const { key } = tracker.addEvidence(
      makeToolCall('tc-pub', 'pubmed__search_articles'),
      'Abstract: p.Leu44Pro reduces binding sites to below 4% of wild-type.'
    );

    const withLocator = tracker.verifyStructuredClaims(
      wrapProvenance([
        {
          id: 'C1',
          kind: 'declared',
          claim: 'Assay authors report p.Leu44Pro yields <4% binding sites',
          evidenceKey: key,
          excerpt: 'p.Leu44Pro reduces binding sites to below 4% of wild-type',
          sourceIds: ['PMID:99887766'],
        },
      ])
    );
    assert.equal(withLocator.claims[0].status, 'certified');
    assert.equal(withLocator.claims[0].issues, undefined);

    const withoutLocator = tracker.verifyStructuredClaims(
      wrapProvenance([
        {
          id: 'C1',
          kind: 'declared',
          claim: 'Assay reports reduced binding',
          evidenceKey: key,
          excerpt: 'p.Leu44Pro reduces binding sites to below 4% of wild-type',
        },
      ])
    );
    assert.equal(withoutLocator.claims[0].status, 'certified');
    assert.ok(
      withoutLocator.claims[0].issues?.some(i => i.includes('no source locator')),
      'expected missing source locator warning'
    );
  });

  it('propagates failures transitively across the premise DAG (Rule 5)', () => {
    const tracker = new TaintKeyProvenanceTracker();
    const { key: dbKey } = tracker.addEvidence(
      makeToolCall('tc1', 'variant-domain__lookup'),
      'Proband carries NM_000010.7:c.131T>C (p.Leu44Pro), hemizygous.'
    );
    const { key: pyKey } = tracker.addEvidence(
      makeToolCall('tc2', 'python__execute_python'),
      'Predicted residual activity: 3.2% (below 4% threshold)'
    );

    // Negative control: C1 has a fabricated excerpt (c.130C>T / p.Leu44Phe is NOT in tool output!)
    const text = wrapProvenance([
      {
        id: 'C1',
        kind: 'observed',
        claim: 'Proband carries c.130C>T (p.Leu44Phe)',
        evidenceKey: dbKey,
        excerpt: 'NM_000010.7:c.130C>T (p.Leu44Phe)',
      },
      {
        id: 'C2',
        kind: 'derived',
        claim: 'Predicted residual activity is 3.2%',
        evidenceKey: pyKey,
        excerpt: 'Predicted residual activity: 3.2% (below 4% threshold)',
        premises: ['C1'],
      },
      {
        id: 'C3',
        kind: 'marked',
        claim: 'First-line agent is unlikely to work at any dose',
        premises: ['C2'],
        reasoning: 'Follows from sub-4% residual binding threshold.',
      },
    ]);

    const report = tracker.verifyStructuredClaims(text);
    const [c1, c2, c3] = report.claims;

    assert.equal(c1.status, 'unverified');
    assert.equal(c2.status, 'premise-failed');
    assert.deepEqual(c2.failedPremises, ['C1']);
    assert.equal(c3.status, 'premise-failed');
    assert.ok(c3.failedPremises?.includes('C2'));
    assert.ok(c3.failedPremises?.includes('C1'));
    assert.equal(report.summary?.byStatus['premise-failed'], 2);
    assert.equal(report.summary?.hasFailures, true);
  });

  it('enforces epistemic ceiling: derived claim resting on an inferred premise cannot reach certified', () => {
    const tracker = new TaintKeyProvenanceTracker();
    const { key: dbKey } = tracker.addEvidence(
      makeToolCall('tc1', 'variant-domain__lookup'),
      'Proband carries NM_000010.7:c.131T>C (p.Leu44Pro).'
    );
    const { key: pyKey } = tracker.addEvidence(
      makeToolCall('tc2', 'python__execute_python'),
      'Estimated dose scaling factor: 2.5x'
    );

    const text = wrapProvenance([
      {
        id: 'C1',
        kind: 'observed',
        claim: 'Proband carries c.131T>C (p.Leu44Pro)',
        evidenceKey: dbKey,
        excerpt: 'NM_000010.7:c.131T>C (p.Leu44Pro)',
      },
      {
        id: 'C2',
        kind: 'marked',
        claim: 'Assume chaperone rescue translates from cells to humans',
        premises: ['C1'],
        reasoning: 'Hypothesis extrapolated from in vitro cell model.',
      },
      {
        id: 'C3',
        kind: 'derived',
        claim: 'Estimated dose scaling factor is 2.5x',
        evidenceKey: pyKey,
        excerpt: 'Estimated dose scaling factor: 2.5x',
        premises: ['C2'],
      },
    ]);

    const report = tracker.verifyStructuredClaims(text);
    assert.equal(report.claims[0].status, 'certified');
    assert.equal(report.claims[1].status, 'inferred');
    assert.equal(report.claims[2].status, 'inferred');
    assert.ok(
      report.claims[2].issues?.some(i => i.includes('capped at inferred')),
      'expected epistemic ceiling issue on derived claim resting on inferred premise'
    );
  });

  it('caps premise-only derived claims (without compute tool output) at inferred', () => {
    const tracker = new TaintKeyProvenanceTracker();
    const { key } = tracker.addEvidence(
      makeToolCall('tc1', 'clinical-trials__search'),
      'NCT01234567 enrolled 20 responders out of 40 patients.'
    );

    const text = wrapProvenance([
      {
        id: 'C1',
        kind: 'observed',
        claim: 'NCT01234567 enrolled 20 responders out of 40 patients',
        evidenceKey: key,
        excerpt: 'NCT01234567 enrolled 20 responders out of 40 patients',
      },
      {
        id: 'C2',
        kind: 'derived',
        claim: 'Response rate is 50%',
        premises: ['C1'],
        reasoning: '20 / 40 = 50%',
      },
    ]);

    const report = tracker.verifyStructuredClaims(text);
    assert.equal(report.claims[0].status, 'certified');
    assert.equal(report.claims[1].status, 'inferred');
    assert.ok(
      report.claims[1].issues?.some(i => i.includes('No computation tool output'))
    );
  });

  it('rejects marked claims with missing, unknown, or cyclic premises', () => {
    const tracker = new TaintKeyProvenanceTracker();

    const report = tracker.verifyStructuredClaims(
      wrapProvenance([
        {
          id: 'C1',
          kind: 'marked',
          claim: 'Ungrounded bare assertion',
          premises: [],
        },
        {
          id: 'C2',
          kind: 'marked',
          claim: 'Points to nonexistent premise',
          premises: ['C99'],
        },
        {
          id: 'C3',
          kind: 'marked',
          claim: 'Cycle A',
          premises: ['C4'],
        },
        {
          id: 'C4',
          kind: 'marked',
          claim: 'Cycle B',
          premises: ['C3'],
        },
      ])
    );

    assert.equal(report.claims[0].status, 'rejected');
    assert.equal(report.claims[1].status, 'rejected');
    assert.ok(report.claims[1].issues?.some(i => i.includes('Unknown premise ID')));
    assert.equal(report.claims[2].status, 'rejected');
    assert.equal(report.claims[3].status, 'rejected');
    assert.ok(report.claims[2].issues?.some(i => i.includes('Cyclic premise')));
    assert.equal(report.summary?.byStatus.rejected, 4);
  });

  it('remains backwards-compatible with legacy <provenance> blocks omitting id and kind', () => {
    const tracker = new TaintKeyProvenanceTracker();
    const { key } = tracker.addEvidence(
      makeToolCall('tc1', 'medik__get-everything'),
      'CHEBI:16330 increases expression of NCBIGene:7113 PMID:20601956'
    );

    const legacyText = wrapProvenance([
      {
        claim: 'DHT increases expression of TMPRSS2',
        evidenceKey: key,
        excerpt: 'CHEBI:16330 → increases expression of → NCBIGene:7113',
        sourceIds: ['PMID:20601956'],
      },
    ]);

    const report = tracker.verifyStructuredClaims(legacyText);
    assert.equal(report.claims[0].id, 'C1');
    assert.equal(report.claims[0].kind, 'observed');
    assert.equal(report.claims[0].status, 'certified');
    assert.equal(stripProvenanceBlock(legacyText), 'Response text');
  });
});
