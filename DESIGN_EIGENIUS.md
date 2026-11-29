# Epistemic Reasoning & Premise DAG

## Problem

[Taint-key provenance](DESIGN_TAINT.md) solves source attribution: an LLM cannot forge a random `[ev-XXXXXX]` key or fabricate an excerpt absent from a tool result.

It does **not** separate *what a tool observed* from *what the LLM inferred*, nor does it track what happens when an inference rests on a broken premise:

1. **Conflated authority** — A database lookup, a paper abstract, a Python calculation, and an LLM clinical extrapolation all look identical if they share a single citation badge.
2. **Grade laundering** — Running a Python script over an unverified assumption, or claiming a script's output as a raw observation, makes an inference look like ground truth.
3. **Silent cascade failure** — If claim `C1` fails excerpt matching, downstream claims `C2` and `C3` that depend on `C1` still appear valid unless dependency propagation is mechanical.

## Approach & Terminology

CharmChat adopts a **Matt-aligned** epistemic vocabulary (from the claim-certification workflow) paired with mechanical server-side enforcement:

- **Kinds** (*what kind of warrant backs the claim*): `observed`, `declared`, `derived`, `marked`
- **Statuses** (*outcome of the mechanical check*, strictly disjoint from kinds): `certified`, `inferred`, `unverified`, `premise-failed`, `rejected`

We intentionally avoid using `verified` as a status here so it never collides with formal proof checking (e.g. Lean 4 `Verified` in Eigenius), and we keep `marked` strictly as a **kind** while using `inferred` as the **status** for a `marked` claim whose premises hold.

```
Tool results tagged with [ev-XXXXXX]
  → LLM emits inline [C1], [C2], [C3] citations + <provenance> JSON with kind & premises
  → Backend Pass 1: check taint keys, excerpts, tool-class anti-laundering
  → Backend Pass 2: validate premise IDs, reject self-loops and cycles
  → Backend Pass 3: fixpoint propagation (failures cascade; inferred premises cap derived claims)
  → SSE: provenance + done (stripped)
  → Frontend: status-colored superscripts + ProvenancePanel (warrant ratio + Dependency chain view)
```

## Epistemic Model

### Four Claim Kinds

| Kind | Meaning | Grounding requirement | Max mechanical status |
|---|---|---|---|
| `observed` | Read directly from a database/API tool (MediKanren, ClinVar, ChEMBL, HPA, ClinicalTrials, etc.) | Valid non-empty `evidenceKey` + matched `excerpt` from a non-compute tool | `certified` |
| `declared` | Reported by a named external source (PubMed paper, abstract, guideline) | Valid non-empty `evidenceKey` + matched `excerpt` + source locator (`sourceIds` / PMID / DOI / NCT) | `certified` (warns if locator missing) |
| `derived` | Computed from inputs via Python or a workflow tool, or arithmetic over premise claims | Compute `evidenceKey` + matched `excerpt` (and optional `premises`), or `premises` alone | `certified` only if tool-computed over non-`inferred` premises; capped at `inferred` otherwise |
| `marked` | Explicit LLM inference, synthesis, estimate, hypothesis, or recommendation | Non-empty `premises` referencing earlier claim IDs + `reasoning` | `inferred` (never promoted to `certified`) |

### Five Computed Statuses

| Status | Meaning | Badge color |
|---|---|---|
| `certified` | Tool-backed (`observed`, `declared`, or compute-backed `derived`) with valid key, matched excerpt, and all premises certified | Emerald |
| `inferred` | Explicit `marked` inference (or `derived` claim capped by an `inferred` premise / missing compute tool) whose premises are all grounded (`certified` or `inferred`) | Sky |
| `unverified` | Valid taint key, but the quoted excerpt could not be matched in the tool output | Amber |
| `premise-failed` | Claim's own evidence may be fine, but at least one direct or transitive premise failed (`rejected`, `unverified`, or `premise-failed`) | Red |
| `rejected` | Missing/fabricated required taint key, missing premises on `marked`/`derived`, unknown premise ID, self-reference, or cyclic premises | Red |

## Verification Pipeline (`backend/src/services/provenance.ts`)

`TaintKeyProvenanceTracker.verifyStructuredClaims(fullText)` runs three deterministic passes:

### Pass 1 — Local Grounding & Anti-Laundering

- Assigns/normalizes sequential claim IDs (`C1`, `C2`, …). Duplicate IDs are reassigned with an explicit issue recorded.
- Infers `kind` when omitted so legacy `<provenance>` payloads and saved conversations continue to work (`python__`/`workflow__` → `derived`, `pubmed__` → `declared`, other tool key → `observed`, premise-only → `marked`).
- **Excerpt matching** checks token overlap (≥80% match) across biomedical and clinical identifiers — CURIEs (`CHEBI`, `UMLS`, `NCBIGene`, `MONDO`, `HP`, `DOID`, `DrugBank`, `UniProt`, `HGNC`, `ENSEMBL`, `OMIM`, `ClinVar`), `PMID`, `DOI`, `NCT`, `rsID`, RefSeq (`NM_`/`NP_`/`NC_`), HGVS (`c.…`, `p.…`), and quoted/arrow relationship labels — with a direct substring fallback (≥6 chars).
- **Compute anti-laundering**: If a claim cites a compute tool (`python__*`, `workflow__*`, `execute_python`, `run_workflow`) and claims `kind: "observed"`, the server reclassifies it to `kind: "derived"`, preserves `claimedKind: "observed"`, and records the downgrade in `issues`.
- **No self-certified mental math**: A `derived` claim with `premises` but no computation `evidenceKey` is capped at `inferred` until executed in a compute tool.
- **Locator check**: A `declared` claim with matched tool output but no `sourceIds` (and no PMID/DOI/NCT/URL/`et al.` in text) records a warning issue.

### Pass 2 — Structural DAG Integrity

- Any premise ID that does not exist in the claim list or points to the claim itself marks the claim `rejected`.
- Three-color DFS (`findCyclicClaimIds`) detects directed cycles in the premise graph and marks every claim in a cycle `rejected`.

### Pass 3 — Fixpoint Propagation (Rule 5 + Epistemic Ceiling)

Iterates to a fixpoint over the claim graph:

1. **Failure propagation (Rule 5 — asymmetric)**: If any premise has status `rejected`, `unverified`, or `premise-failed`, the dependent flips to `premise-failed` and collects all failing direct and transitive ancestor IDs in `failedPremises`. Certifications do not propagate automatically; rejections and failures do.
2. **Epistemic ceiling**: If a `derived` claim reached `certified` locally (valid Python output) but any premise has status `inferred`, its status is downgraded to `inferred` with an explicit issue. An inference cannot be laundered into a `certified` fact by feeding it through a script.

Finally, `computeSummary()` tallies `byKind`, `byStatus`, `totalClaims`, and `hasFailures` directly from the computed claims array.

## Worked Example (PMI Variant Analysis)

Consider a precision-medicine case where a tool reports a patient carries `NM_000010.7:c.131T>C (p.Leu44Pro)`, while a literature survey studied a different allele (`p.Leu44Phe`):

```json
[
  {
    "id": "C1",
    "kind": "observed",
    "claim": "Proband carries NM_000010.7:c.131T>C (p.Leu44Pro)",
    "evidenceKey": "ev-a1b2c3",
    "excerpt": "Proband carries NM_000010.7:c.131T>C (p.Leu44Pro), hemizygous"
  },
  {
    "id": "C2",
    "kind": "declared",
    "claim": "Assay authors report p.Leu44Pro yields <4% of wild-type binding sites",
    "evidenceKey": "ev-d4e5f6",
    "excerpt": "p.Leu44Pro reduces binding sites to below 4% of wild-type",
    "sourceIds": ["PMID:99887766"]
  },
  {
    "id": "C3",
    "kind": "marked",
    "claim": "First-line agonist is unlikely to reduce urine output at standard doses",
    "premises": ["C1", "C2"],
    "reasoning": "Combines proband's p.Leu44Pro allele with <4% residual binding sites; clinical non-response is inferred."
  }
]
```

- **Healthy case**: `C1` (`observed · certified`), `C2` (`declared · certified`), `C3` (`marked · inferred`). The UI keeps the clinical conclusion visually distinct (`sky`) from certified tool evidence (`emerald`).
- **Negative control (fabricated/swapped variant)**: If `C1` mistakenly quotes `c.130C>T (p.Leu44Phe)` against tool output containing `c.131T>C (p.Leu44Pro)`, `C1` fails excerpt matching (`unverified`), and `C3` (plus any intermediate `derived` calculation `C2'`) automatically flips to `premise-failed` citing `C1`.

## Data Structures

```typescript
export type ClaimKind = 'observed' | 'declared' | 'derived' | 'marked';

export type ClaimStatus =
  | 'certified'
  | 'inferred'
  | 'unverified'
  | 'premise-failed'
  | 'rejected';

export interface ClaimEvidence {
  id: string;
  kind: ClaimKind;
  claimedKind?: ClaimKind;
  claim: string;
  evidenceKey?: string;
  excerpt?: string;
  sourceIds?: string[];
  premises?: string[];
  reasoning?: string;
  keyValid: boolean;
  excerptVerified: boolean;
  status: ClaimStatus;
  failedPremises?: string[];
  issues?: string[];
}

export interface ProvenanceSummary {
  byKind: Record<ClaimKind, number>;
  byStatus: Record<ClaimStatus, number>;
  totalClaims: number;
  hasFailures: boolean;
}
```

### Backwards Compatibility

- Legacy saved conversations lacking `id`, `kind`, `status`, or `summary` (as well as any older `verified`/`marked` status strings) are normalized cleanly by `resolveClaimStatus()` and `resolveClaimId()` in `frontend/src/lib/citations.ts`.
- Both `keyValid` and `excerptVerified` remain populated on every claim so existing scripts (e.g. `scripts/run-curebench.ts`) continue to work unchanged.

## Frontend Presentation

- **Inline citations (`frontend/src/lib/citations.ts`)**: Rewrites `[C1]`, `[C1, C2]`, and legacy `[ev-XXXXXX]` in both assistant messages and text artifacts (`markdown`, `html`) into status-colored superscripts with `[KIND · STATUS]` hover tooltips (e.g. `[OBSERVED · CERTIFIED]`, `[MARKED · INFERRED]`), while leaving markdown links `[C1](...)` and unrelated tokens untouched.
- **Provenance panel (`frontend/src/components/chat/ProvenancePanel.tsx`)**:
  - Summary header displays live status counts (`certified · inferred · unverified · premise-failed · rejected · unused sources`).
  - Warrant-ratio bar displays claim counts by kind (`observed`, `declared`, `derived`, `marked`).
  - Each claim row displays its ID, kind pill, source tool, premise chips colored by each premise's status, excerpt quote, reasoning note, `sourceIds`, upstream `failedPremises`, and server-detected `issues`.
  - When premise edges exist, a **Dependency chain** toggle renders claims in topological layers (`Grounds (Leaves)` → `Layer 1` → …).

## Security & Epistemic Properties

**Mechanically guaranteed:**
- Tool evidence keys remain unforgeable (24-bit random server-side keys; empty results mint no key).
- Claim status is computed server-side from evidence + premise DAG; LLMs cannot self-nominate `certified`.
- Compute tool results cannot masquerade as raw `observed` facts.
- `marked` inferences and tool-less derivations cannot be promoted to `certified`, directly or through downstream `derived` claims.
- Cyclic, unknown, or failing premises are caught and propagated transitively to every dependent claim.

**Not prevented (deliberate scope boundary):**
- **Semantic faithfulness of readings or inferences** — A `marked` claim can rest on `certified` premises while still making a flawed domain leap; keeping it visibly `inferred` leaves that judgment explicit for the human analyst.
- **Unclaimed prose** — Sentences without inline `[C…]` or `[ev-…]` tags remain visually uncited rather than hard-blocked.
- **Formal type/proof checking** — Checking dependent-type well-formedness (e.g. protein vs. nucleotide allele sorts) or Lean 4 proof terms (`verified`) requires an external kernel.

## Testing

Unit tests with positive and negative controls live in:
- `backend/src/services/provenance.test.ts` (valid observed/declared/derived/marked claims, fabricated keys/excerpts, empty results, compute downgrade, missing locators, transitive failure propagation, epistemic ceiling, tool-less derived cap, missing/unknown/cyclic premises, legacy compatibility)
- `frontend/src/lib/citations.test.ts` (`[C1]` / `[C1, C2]` / `[ev-XXXXXX]` rendering, markdown link preservation, legacy fallback)

Run with:

```bash
cd charmchat
tsx --test backend/src/services/provenance.test.ts frontend/src/lib/citations.test.ts
```

## Future Evolution

If CharmChat later connects to a live Eigenius stack (Option 1), this representation maps cleanly onto it without rewriting CharmChat's UI:
- `observed` + `EvidenceEntry` → `prov:ObservationTrace`
- `declared` + `sourceIds` → `reference:Citation` + `prov:DeclarationTrace`
- `derived` + `premises` → `RunRuntimeScript` / `App(Declared(plan), Observed(input))`
- `marked` + `premises` → `justification:Conclusion` candidate checked fail-closed by the kernel (where Lean-backed proofs earn a distinct formal `verified` grade)
- Cross-turn persistence → promote per-message claim arrays into a conversation-level append-only claim register with supersession links.
