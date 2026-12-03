import crypto from 'crypto';
import type {
  ToolCall,
  EvidenceEntry,
  ClaimEvidence,
  ClaimKind,
  ClaimStatus,
  ProvenanceReport,
  ProvenanceSummary,
} from '../types/index.js';

export function generateTaintKey(): string {
  return 'ev-' + crypto.randomBytes(3).toString('hex');
}

function isEmptyResult(result: string): boolean {
  if (!result) return true;
  const trimmed = result.trim();
  if (trimmed === '') return true;
  if (trimmed === '{}' || trimmed === '[]' || trimmed === 'null' || trimmed === 'undefined') return true;
  if (trimmed === '{"content":[]}' || trimmed === '{"results":[]}') return true;
  if (
    trimmed.length < 200 &&
    /^no\s+(?:results|studies|matches|data|records|entries|interactions|papers|trials|variants|genes|drugs)\s+(?:were\s+)?(?:found|returned)\b/i.test(
      trimmed
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Compute tools (Python execution, workflows) produce derived outputs rather
 * than raw observations — a claim backed by them cannot self-nominate as
 * `observed`.
 */
export function isComputeTool(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  return (
    lower.startsWith('python__') ||
    lower.startsWith('workflow__') ||
    lower.includes('execute_python') ||
    lower.includes('run_workflow')
  );
}

/**
 * Literature tools return published claims reported by external authors.
 */
export function isLiteratureTool(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  return lower.startsWith('pubmed__') || lower.includes('pubmed');
}

function hasSourceLocator(sourceIds?: string[], excerpt?: string, claim?: string): boolean {
  if (sourceIds && sourceIds.some(id => id.trim().length > 0)) return true;
  const combined = `${excerpt || ''} ${claim || ''}`;
  return /(?:PMID|DOI|NCT\d{5,}|https?:\/\/|et al\.)/i.test(combined);
}

/**
 * Extract meaningful tokens from text for verification: CURIEs, PMIDs,
 * NCT IDs, HGVS notation, rsIDs, and relationship labels. These are checked
 * against the evidence content to verify the excerpt isn't fabricated.
 */
function extractVerificationTokens(text: string): string[] {
  const tokens: string[] = [];

  // Identifiers: PMIDs, CURIEs, DOIs, clinical trials, RefSeq, dbSNP, HGVS
  const idPattern =
    /(?:(?:PMID|CHEBI|UMLS|NCBIGene|PUBCHEM\.COMPOUND|DOI|MONDO|HP|DOID|DrugBank|UniProt|HGNC|ENSEMBL|OMIM|ClinVar)[:\s][\w./-]+|NCT\d{5,}|rs\d{3,}|(?:NM|NP|NC)_\d+(?:\.\d+)?|c\.\d+(?:[+-]\d+)?(?:[ACGT]+>[ACGT]+|del[ACGT]*|ins[ACGT]+|dup[ACGT]*)|p\.[A-Z][a-z]{2}\d+(?:[A-Z][a-z]{2}|Ter|\*|fs))/gi;
  let match;
  while ((match = idPattern.exec(text)) !== null) {
    tokens.push(match[0].toLowerCase().replace(/\s+/g, ':'));
  }

  // Relationship labels (multi-word phrases between arrows or quotes)
  const labelPattern = /(?:['"]([^'"]+)['"]|→\s*([^→,\n]+?)\s*→)/g;
  while ((match = labelPattern.exec(text)) !== null) {
    const label = (match[1] || match[2] || '').trim().toLowerCase().replace(/['"]/g, '');
    if (label.length > 3) tokens.push(label);
  }

  return tokens;
}

function verifyExcerptAgainstContent(excerpt: string, content: string): boolean {
  if (!excerpt || !content) return false;
  const contentLower = content.toLowerCase();

  const tokens = extractVerificationTokens(excerpt);
  if (tokens.length > 0) {
    const matched = tokens.filter(t => contentLower.includes(t));
    if (matched.length >= Math.ceil(tokens.length * 0.8)) {
      return true;
    }
  }

  // Direct substring match for plain-text or numeric excerpts
  const cleaned = excerpt.replace(/\.{2,}$/, '').trim();
  if (cleaned.length >= 6) {
    return contentLower.includes(cleaned.toLowerCase());
  }

  return false;
}

function isFailingStatus(status: ClaimStatus): boolean {
  return status === 'rejected' || status === 'unverified' || status === 'premise-failed';
}

const VALID_KINDS = new Set<ClaimKind>(['observed', 'declared', 'derived', 'marked']);

function normalizeKey(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^\[|\]$/g, '');
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizePremises(raw?: string[]): string[] | undefined {
  if (!raw || !Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().replace(/^\[|\]$/g, '');
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out.length > 0 ? out : [];
}

/**
 * Find all claim IDs that belong to at least one directed cycle in the premise
 * dependency graph.
 */
function findCyclicClaimIds(claims: ClaimEvidence[]): Set<string> {
  const claimMap = new Map<string, ClaimEvidence>();
  for (const c of claims) claimMap.set(c.id, c);

  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const stack: string[] = [];
  const cyclic = new Set<string>();

  function dfs(id: string) {
    state.set(id, 1);
    stack.push(id);
    const claim = claimMap.get(id);
    const premises = claim?.premises || [];
    for (const p of premises) {
      if (!claimMap.has(p)) continue;
      const pState = state.get(p) || 0;
      if (pState === 1) {
        const idx = stack.indexOf(p);
        for (let i = idx; i < stack.length; i++) {
          cyclic.add(stack[i]);
        }
      } else if (pState === 0) {
        dfs(p);
      }
    }
    stack.pop();
    state.set(id, 2);
  }

  for (const c of claims) {
    if ((state.get(c.id) || 0) === 0) {
      dfs(c.id);
    }
  }

  return cyclic;
}

function computeSummary(claims: ClaimEvidence[]): ProvenanceSummary {
  const byKind: Record<ClaimKind, number> = {
    observed: 0,
    declared: 0,
    derived: 0,
    marked: 0,
  };
  const byStatus: Record<ClaimStatus, number> = {
    certified: 0,
    inferred: 0,
    unverified: 0,
    'premise-failed': 0,
    rejected: 0,
  };

  for (const c of claims) {
    byKind[c.kind]++;
    byStatus[c.status]++;
  }

  const hasFailures =
    byStatus.rejected > 0 || byStatus.unverified > 0 || byStatus['premise-failed'] > 0;

  return {
    byKind,
    byStatus,
    totalClaims: claims.length,
    hasFailures,
  };
}

export class TaintKeyProvenanceTracker {
  private evidenceStore = new Map<string, EvidenceEntry>();

  addEvidence(
    tc: ToolCall,
    resultStr: string
  ): { key: string | null; annotatedResult: string } {
    const isEmpty = isEmptyResult(resultStr);

    if (isEmpty) {
      const toolLabel = tc.name.split('__').pop() || tc.name;
      const entry: EvidenceEntry = {
        key: '',
        toolCallId: tc.id,
        toolName: tc.name,
        args: tc.arguments,
        content: resultStr,
        isEmpty: true,
        timestamp: new Date().toISOString(),
      };
      this.evidenceStore.set(`empty-${tc.id}`, entry);

      return {
        key: null,
        annotatedResult:
          `[NO DATA] The tool "${toolLabel}" returned no results for the given query. ` +
          `Do not fabricate data. Tell the user no results were found.`,
      };
    }

    const key = generateTaintKey();
    const entry: EvidenceEntry = {
      key,
      toolCallId: tc.id,
      toolName: tc.name,
      args: tc.arguments,
      content: resultStr,
      isEmpty: false,
      timestamp: new Date().toISOString(),
    };
    this.evidenceStore.set(key, entry);

    return {
      key,
      annotatedResult: `[${key}] ${resultStr}`,
    };
  }

  /**
   * Parse a <provenance> JSON block from the LLM response, verify each claim's
   * evidence key, excerpt, and epistemic ground, then run fixpoint premise
   * propagation and anti-laundering checks across the claim DAG.
   */
  verifyStructuredClaims(fullText: string): ProvenanceReport {
    const rawClaims = parseProvenanceBlock(fullText);
    const citedKeys = new Set<string>();
    const usedIds = new Set<string>();
    let nextAutoId = 1;

    const allocId = (): string => {
      while (usedIds.has(`C${nextAutoId}`)) nextAutoId++;
      const id = `C${nextAutoId++}`;
      usedIds.add(id);
      return id;
    };

    // Pass 1: normalize claims and run local (single-claim) verification
    const claims: ClaimEvidence[] = rawClaims.map(raw => {
      const issues: string[] = [];

      let id = raw.id?.trim().replace(/^\[|\]$/g, '');
      if (!id) {
        id = allocId();
      } else if (usedIds.has(id)) {
        const originalId = id;
        id = allocId();
        issues.push(`Duplicate claim id "${originalId}" reassigned to "${id}"`);
      } else {
        usedIds.add(id);
      }

      const evidenceKey = normalizeKey(raw.evidenceKey);
      const excerpt = raw.excerpt?.trim() || undefined;
      const premises = normalizePremises(raw.premises);
      const reasoning = (raw.reasoning || raw.marker)?.trim() || undefined;
      const sourceIds =
        raw.sourceIds && raw.sourceIds.length > 0 ? raw.sourceIds : undefined;

      const entry = evidenceKey ? this.evidenceStore.get(evidenceKey) : undefined;
      const keyValid = !!entry && !entry.isEmpty;
      if (keyValid && evidenceKey) citedKeys.add(evidenceKey);

      const excerptVerified =
        keyValid && entry && excerpt
          ? verifyExcerptAgainstContent(excerpt, entry.content)
          : false;

      // Determine kind (or infer for backwards compatibility with legacy prompts)
      let kind: ClaimKind;
      let claimedKind: ClaimKind | undefined;
      const rawKindLower = raw.kind?.trim().toLowerCase() as ClaimKind | undefined;

      if (rawKindLower && VALID_KINDS.has(rawKindLower)) {
        kind = rawKindLower;
      } else if (!evidenceKey && premises && premises.length > 0) {
        kind = 'marked';
      } else if (entry && isComputeTool(entry.toolName)) {
        kind = 'derived';
      } else if (entry && isLiteratureTool(entry.toolName)) {
        kind = 'declared';
      } else {
        kind = 'observed';
      }

      // Anti-laundering: compute tool outputs cannot be claimed as raw `observed`
      if (kind === 'observed' && entry && isComputeTool(entry.toolName)) {
        claimedKind = 'observed';
        kind = 'derived';
        issues.push(
          'Compute tool output cannot be grounded as observed; reclassified as derived'
        );
      }

      // Compute local status before premise DAG propagation
      let status: ClaimStatus;

      if (kind === 'observed') {
        if (!keyValid) {
          status = 'rejected';
          issues.push(
            evidenceKey
              ? `Invalid or empty evidence key "${evidenceKey}"`
              : 'Observed claim requires a valid tool evidence key'
          );
        } else if (!excerptVerified) {
          status = 'unverified';
          issues.push('Excerpt not found in tool output');
        } else {
          status = 'certified';
        }
      } else if (kind === 'declared') {
        if (!keyValid) {
          status = 'rejected';
          issues.push(
            evidenceKey
              ? `Invalid or empty evidence key "${evidenceKey}"`
              : 'Declared claim requires a valid tool evidence key'
          );
        } else if (!excerptVerified) {
          status = 'unverified';
          issues.push('Excerpt not found in tool output');
        } else {
          status = 'certified';
          if (!hasSourceLocator(sourceIds, excerpt, raw.claim)) {
            issues.push('Declared claim has no source locator (PMID, DOI, NCT, etc.)');
          }
        }
      } else if (kind === 'derived') {
        const hasPremises = !!premises && premises.length > 0;
        if (!evidenceKey && !hasPremises) {
          status = 'rejected';
          issues.push('Derived claim must cite a computation evidence key or premise claims');
        } else if (evidenceKey) {
          if (!keyValid) {
            status = 'rejected';
            issues.push(`Invalid or empty evidence key "${evidenceKey}"`);
          } else if (!excerptVerified) {
            status = 'unverified';
            issues.push('Excerpt not found in computation output');
          } else {
            status = 'certified';
          }
        } else {
          // Premise-only derivation without a computation tool run cannot self-certify
          status = 'inferred';
          issues.push('No computation tool output; capped at inferred until computed');
        }
      } else {
        // kind === 'marked'
        const hasPremises = !!premises && premises.length > 0;
        if (!hasPremises) {
          status = 'rejected';
          issues.push('Marked inference must list at least one premise claim ID');
        } else if (evidenceKey && !keyValid) {
          status = 'rejected';
          issues.push(`Invalid or empty evidence key "${evidenceKey}"`);
        } else {
          status = 'inferred';
        }
      }

      return {
        id,
        kind,
        ...(claimedKind ? { claimedKind } : {}),
        claim: raw.claim,
        ...(evidenceKey ? { evidenceKey } : {}),
        ...(excerpt ? { excerpt } : {}),
        ...(sourceIds ? { sourceIds } : {}),
        ...(premises && premises.length > 0 ? { premises } : {}),
        ...(reasoning ? { reasoning } : {}),
        keyValid,
        excerptVerified,
        status,
        ...(issues.length > 0 ? { issues } : {}),
      };
    });

    // Pass 2: structural DAG checks (unknown premises, self-loops, cycles)
    const claimById = new Map<string, ClaimEvidence>();
    for (const c of claims) claimById.set(c.id, c);

    for (const c of claims) {
      if (!c.premises || c.premises.length === 0) continue;
      for (const pId of c.premises) {
        if (pId === c.id) {
          c.status = 'rejected';
          c.issues = [...(c.issues || []), `Self-referential premise "${pId}"`];
        } else if (!claimById.has(pId)) {
          c.status = 'rejected';
          c.issues = [...(c.issues || []), `Unknown premise ID "${pId}"`];
        }
      }
    }

    const cyclicIds = findCyclicClaimIds(claims);
    for (const c of claims) {
      if (cyclicIds.has(c.id)) {
        c.status = 'rejected';
        c.issues = [...(c.issues || []), 'Cyclic premise dependency'];
      }
    }

    // Pass 3: fixpoint propagation — Rule 5 (failures propagate transitively)
    // and epistemic ceiling (derived claim resting on an inferred premise caps at inferred)
    let changed = true;
    let guard = 0;
    const maxRounds = claims.length + 2;

    while (changed && guard++ < maxRounds) {
      changed = false;

      for (const c of claims) {
        if (!c.premises || c.premises.length === 0) continue;
        if (c.status === 'rejected' || c.status === 'unverified') continue;

        const failedSet = new Set<string>(c.failedPremises || []);
        const inferredPremises: string[] = [];

        for (const pId of c.premises) {
          const premise = claimById.get(pId);
          if (!premise) continue;
          if (isFailingStatus(premise.status)) {
            failedSet.add(pId);
            if (premise.failedPremises) {
              for (const upstream of premise.failedPremises) {
                failedSet.add(upstream);
              }
            }
          } else if (premise.status === 'inferred') {
            inferredPremises.push(pId);
          }
        }

        if (failedSet.size > 0) {
          const nextFailed = Array.from(failedSet);
          const prevLen = c.failedPremises?.length || 0;
          if (c.status !== 'premise-failed' || nextFailed.length !== prevLen) {
            c.status = 'premise-failed';
            c.failedPremises = nextFailed;
            changed = true;
          }
        } else if (c.status === 'certified' && inferredPremises.length > 0) {
          // Anti-laundering epistemic ceiling: a derived claim resting on an
          // inferred premise cannot be promoted to certified
          c.status = 'inferred';
          const note = `Depends on inferred premise (${inferredPremises.join(', ')}); status capped at inferred`;
          if (!c.issues?.includes(note)) {
            c.issues = [...(c.issues || []), note];
          }
          changed = true;
        }
      }
    }

    const uncitedKeys: string[] = [];
    for (const [key, entry] of this.evidenceStore) {
      if (!entry.isEmpty && !citedKeys.has(key)) {
        uncitedKeys.push(key);
      }
    }

    const hasEvidence = Array.from(this.evidenceStore.values()).some(e => !e.isEmpty);
    const summary = computeSummary(claims);

    return {
      evidenceStore: Object.fromEntries(this.evidenceStore),
      claims,
      uncitedKeys,
      hasEvidence,
      summary,
    };
  }

  getEvidenceStore(): Record<string, EvidenceEntry> {
    return Object.fromEntries(this.evidenceStore);
  }
}

interface RawClaim {
  id?: string;
  kind?: string;
  claim: string;
  evidenceKey?: string;
  excerpt?: string;
  sourceIds?: string[];
  premises?: string[];
  reasoning?: string;
  marker?: string;
}

/**
 * Extract and parse the <provenance> JSON block from the LLM response.
 * Returns empty array if no block found or parsing fails.
 */
function parseProvenanceBlock(text: string): RawClaim[] {
  const match = /<provenance>([\s\S]*?)<\/provenance>/i.exec(text);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[1]);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (c: unknown): c is RawClaim =>
        typeof c === 'object' &&
        c !== null &&
        typeof (c as RawClaim).claim === 'string' &&
        (c as RawClaim).claim.trim().length > 0
    );
  } catch {
    return [];
  }
}

/**
 * Strip the <provenance> block from the response text so it doesn't render.
 */
export function stripProvenanceBlock(text: string): string {
  return text.replace(/<provenance>[\s\S]*?<\/provenance>/gi, '').trim();
}

export const TAINT_KEY_SYSTEM_PROMPT = `

PROVENANCE & EPISTEMIC RULES (MANDATORY):
- Each tool result is prefixed with an evidence key like [ev-a7f3b2].
- If a tool returned [NO DATA], do NOT fabricate results. Tell the user no data was found.
- Classify every substantive claim in your response into one of four epistemic kinds:
  - "observed": directly returned by a database/API tool (requires evidenceKey + exact excerpt).
  - "declared": a finding reported by a cited literature source or paper (requires evidenceKey + exact excerpt + sourceIds like PMID/DOI/NCT).
  - "derived": computed by a Python/workflow tool from earlier data (requires evidenceKey + exact excerpt, plus premises of input claim IDs when applicable).
  - "marked": your own inference, synthesis, estimate, hypothesis, or recommendation (requires premises listing the claim IDs it rests on + reasoning; never label an inference as observed/declared/derived).
- Assign each claim a sequential ID ("C1", "C2", ...).
- In your response text (and inside <artifact> blocks), place [C1] (or [ev-XXXXXX]) inline after each factual claim or inference. These render as color-coded citation badges distinguishing certified tool evidence from marked inferences.
- After your response, you MUST append a <provenance> block containing a JSON array of claims:
<provenance>
[
  {
    "id": "C1",
    "kind": "observed",
    "claim": "Androgens stimulate TMPRSS2 in MediKanren",
    "evidenceKey": "ev-a7f3b2",
    "excerpt": "UMLS:C0002844 (Androgens) → stimulates → TMPRSS2 gene",
    "sourceIds": ["PMID:11322890"]
  },
  {
    "id": "C2",
    "kind": "declared",
    "claim": "Lucas et al. report androgen receptor binding increases TMPRSS2 transcription",
    "evidenceKey": "ev-91c20e",
    "excerpt": "androgen receptor binding at the TMPRSS2 enhancer increases transcription",
    "sourceIds": ["PMID:24195515"]
  },
  {
    "id": "C3",
    "kind": "marked",
    "claim": "Androgen-axis inhibition is a plausible lever to lower TMPRSS2 expression",
    "premises": ["C1", "C2"],
    "reasoning": "Combines KG stimulation edge with reported AR-driven transcription; clinical efficacy is inferred, not directly measured here."
  }
]
</provenance>

Rules for the provenance block:
- "id": Sequential claim ID ("C1", "C2", ...).
- "kind": One of "observed", "declared", "derived", or "marked".
- "claim": A specific factual claim or inference from your response.
- "evidenceKey": The [ev-XXXXXX] key from the tool result (required for observed/declared and tool-computed derived claims; omit for marked inferences).
- "excerpt": The EXACT relevant fragment copied from the tool result (not a paraphrase).
- "sourceIds": PMIDs, DOIs, NCT IDs, or CURIEs found near the excerpt (required for declared claims; omit if none).
- "premises": Array of earlier claim IDs (e.g. ["C1", "C2"]) that a "marked" or "derived" claim rests on. Required for "marked". Never create cycles.
- "reasoning": Concise rationale or qualifier for "marked" and "derived" claims.
- NEVER invent evidence keys, excerpts, or source IDs. Only cite what actually appeared in tool results.`;
